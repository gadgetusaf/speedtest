package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The finder's own small server, for tests between a phone and this computer. It answers
// only the home: see homeListener and `stranger`. The test routes do what the site's do;
// server/handler.go says why. They are written again here, as that is another program.

const (
	homeLife      = 90 * time.Second // of a test, as on the site
	homeIdle      = 5 * time.Second  // without a request, a test is over
	homeQuiet     = 25 * time.Second // with open transfers in which nothing moves
	homeTransfers = 11               // in a test
	homePiece     = 64 << 20         // most in one upload; the page sends 16 MB
	homeAnswer    = 10 * time.Second // for everything but the transfers
	homeConns     = 60               // connections at once; a phone needs 6
	homeConnsEach = 20
	homeHourly    = 40 // tests of phones, as the finder can't watch the line well meanwhile
	lineHourly    = 4  // tests of the line, for everybody at home together
	lineKept      = 20 // of those, for phones that slept through the end
	homeFollow    = 15 * time.Second
	homeLate      = 5 * time.Minute // when time is up, what still runs gets this long at most
)

// homePolicy lets the page use its own files and nothing else.
const homePolicy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

var homePayload = sync.OnceValue(func() []byte {
	b := make([]byte, 1<<20)
	rand.Read(b)
	return b
})

// homeTest is one test between a phone and this computer.
type homeTest struct {
	id       string
	start    time.Time
	over     context.Context
	end      context.CancelFunc
	received atomic.Int64
	moved    atomic.Int64 // when data last moved: nanoseconds since start
	// Guarded by homeServer.mu.
	seen      time.Time
	transfers int
}

func (t *homeTest) gone(now time.Time) bool {
	switch {
	case t.over.Err() != nil, now.Sub(t.start) >= homeLife:
		return true
	case t.transfers == 0:
		return now.Sub(t.seen) >= homeIdle
	}
	return now.Sub(t.seen) >= homeQuiet && now.Sub(t.start)-time.Duration(t.moved.Load()) >= homeQuiet
}

// homeRefusal is why something can't be done now. The first two are as the site has them,
// since the same engine reads them. The page has its own words for most reasons.
type homeRefusal struct {
	Reason     string `json:"reason"`
	RetryAfter int    `json:"retryAfter"` // seconds
	Text       string `json:"text,omitempty"`
}

type homeServer struct {
	key    string // random; whoever has it may test
	port   uint16
	site   string // where the line is tested; "" if the owner didn't say
	t      *tester
	files  map[string][]byte
	nets   *homeNets
	how    func(own netip.Addr) connection
	pace   func() float64 // see loopSpeed
	vpn    func() bool
	begins sync.Once
	mux    *http.ServeMux
	pacing sync.Mutex // held while this computer's own pace is measured

	mu      sync.Mutex
	base    context.Context // of the time in which it is open
	cur     *homeTest
	line    *lineTest   // the latest
	lines   []*lineTest // that one and those before it, see lineKept
	before  homeUse
	closing bool
	last    time.Time // when a test last ended
	until   time.Time // zero if it stays open
	paced   time.Time
	mbps    float64
	jobs    sync.WaitGroup
}

// homeUse is whether the home was using its line just before a phone's test.
type homeUse struct {
	at   time.Time
	busy bool
}

func newHomeServer(key string, port uint16, site string, t *tester, files map[string][]byte) *homeServer {
	how := &connections{}
	return &homeServer{
		key: key, port: port, site: site, t: t, files: files, base: context.Background(),
		nets: &homeNets{look: ownNetworks}, how: how.through,
		pace: func() float64 { return loopSpeed(400 * time.Millisecond) },
		vpn:  func() bool { return realProber{}.network().vpn },
	}
}

// homeNets is this computer's addresses, each with the network around it. They can change.
type homeNets struct {
	look func() []netip.Prefix
	mu   sync.Mutex
	at   time.Time
	list []netip.Prefix
}

// ownNetworks leaves out VPNs, whose other ends aren't at home, and public addresses. Most
// VPNs say that they lead to one point only. Some look like a network cable; tunnel finds
// those that the system tells apart. What isn't known to be a VPN stays, as leaving out the
// home's own network would be worse: whoever comes over a VPN still needs the key.
func ownNetworks() (list []netip.Prefix) {
	all, _ := net.Interfaces()
	for _, i := range all {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagPointToPoint != 0 || tunnel(&i) {
			continue
		}
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			p, err := netip.ParsePrefix(a.String())
			if err == nil && p.Addr().Is4() && atHomeIP(p.Addr()) {
				list = append(list, p)
			}
		}
	}
	return list
}

func (n *homeNets) now() []netip.Prefix {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.at.IsZero() || time.Since(n.at) > 5*time.Second {
		n.list, n.at = n.look(), time.Now()
	}
	return n.list
}

// near says if the address is at home: one that can't be on the internet, in a network that
// this computer is in.
func (n *homeNets) near(a netip.Addr) bool {
	return a.Is4() && atHomeIP(a) && slices.ContainsFunc(n.now(), func(p netip.Prefix) bool { return p.Contains(a) })
}

// own says if it is one of this computer's.
func (n *homeNets) own(a netip.Addr) bool {
	return slices.ContainsFunc(n.now(), func(p netip.Prefix) bool { return p.Addr() == a })
}

func addressOf(s string) netip.Addr {
	a, _ := netip.ParseAddrPort(s)
	return a.Addr().Unmap()
}

// homeListener hangs up on everybody who isn't at home before reading a word, and on those
// who open too many connections.
type homeListener struct {
	net.Listener
	near func(netip.Addr) bool
	mu   sync.Mutex
	all  int
	each map[netip.Addr]int
}

func (l *homeListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		from := addressOf(c.RemoteAddr().String())
		if !l.near(from) || !l.take(from) {
			c.Close()
			continue
		}
		return &homeConn{Conn: c, free: sync.OnceFunc(func() { l.free(from) })}, nil
	}
}

func (l *homeListener) take(from netip.Addr) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.all >= homeConns || l.each[from] >= homeConnsEach {
		return false
	}
	if l.each == nil {
		l.each = map[netip.Addr]int{}
	}
	l.all++
	l.each[from]++
	return true
}

func (l *homeListener) free(from netip.Addr) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.all--
	if l.each[from]--; l.each[from] <= 0 {
		delete(l.each, from)
	}
}

type homeConn struct {
	net.Conn
	free func()
}

func (c *homeConn) Close() error {
	defer c.free()
	return c.Conn.Close()
}

// stranger says if a request may come from outside the home or from another website.
func (h *homeServer) stranger(r *http.Request) bool {
	// A website can point its own name at this computer, and a visitor's browser then takes
	// the two for one. The browser still says which name it used.
	host, err := netip.ParseAddrPort(r.Host)
	if err != nil || host.Port() != h.port || !h.nets.own(host.Addr()) {
		return true
	}
	if !h.nets.near(addressOf(r.RemoteAddr)) {
		return true
	}
	// Whatever passes requests on may do so for anybody.
	for _, name := range []string{"Forwarded", "Via", "X-Forwarded-For", "X-Forwarded-Host", "X-Real-Ip"} {
		if r.Header.Get(name) != "" {
			return true
		}
	}
	only := func(name string, fine ...string) bool {
		v := r.Header.Values(name)
		return len(v) == 0 || len(v) == 1 && slices.Contains(fine, v[0])
	}
	// Browsers leave the second one out unless a page has HTTPS or is on the same computer.
	return !only("Origin", "http://"+r.Host) || !only("Sec-Fetch-Site", "same-origin", "none")
}

func (h *homeServer) routes() {
	h.mux = http.NewServeMux()
	h.mux.HandleFunc("GET /", h.file)
	known := func(do http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if subtle.ConstantTimeCompare([]byte(r.PathValue("key")), []byte(h.key)) != 1 {
				http.Error(w, "this link isn't valid any more", http.StatusForbidden)
				return
			}
			do(w, r)
		}
	}
	for pattern, do := range map[string]http.HandlerFunc{
		"GET /{key}/api/home":               h.about,
		"POST /{key}/api/test":              h.create,
		"GET /{key}/api/test/{id}":          h.sample,
		"DELETE /{key}/api/test/{id}":       h.done,
		"POST /{key}/api/test/{id}/result":  h.done, // the phone keeps its result; this only ends the test
		"GET /{key}/api/test/{id}/download": h.download,
		"POST /{key}/api/test/{id}/upload":  h.upload,
		"POST /{key}/api/line":              h.askLine,
		"GET /{key}/api/line/{id}":          h.seeLine,
		"DELETE /{key}/api/line/{id}":       h.stopLine,
	} {
		h.mux.HandleFunc(pattern, known(do))
	}
}

func (h *homeServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.begins.Do(h.routes)
	defer func() {
		if e := recover(); e != nil {
			panic(http.ErrAbortHandler) // Go's own message would hold an address
		}
	}()
	head := w.Header()
	head.Set("Cache-Control", "no-store, no-transform")
	head.Set("Content-Security-Policy", homePolicy)
	head.Set("X-Content-Type-Options", "nosniff")
	head.Set("X-Frame-Options", "DENY")
	head.Set("Referrer-Policy", "no-referrer")
	head.Set("Cross-Origin-Resource-Policy", "same-origin")
	homeDeadline(w, time.Now().Add(homeAnswer))
	switch {
	case h.stranger(r):
		http.Error(w, "this only works at home, with the link that the finder shows", http.StatusForbidden)
	case r.Method == http.MethodHead: // Go would treat it as GET, which starts things
		http.Error(w, "not offered", http.StatusMethodNotAllowed)
	default:
		h.mux.ServeHTTP(w, r)
	}
}

func homeDeadline(w http.ResponseWriter, t time.Time) {
	c := http.NewResponseController(w)
	c.SetReadDeadline(t)
	c.SetWriteDeadline(t)
}

func homeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func homeNo(w http.ResponseWriter, no *homeRefusal) {
	no.RetryAfter = max(1, no.RetryAfter)
	w.Header().Set("Retry-After", strconv.Itoa(no.RetryAfter))
	homeJSON(w, http.StatusTooManyRequests, no)
}

func (h *homeServer) file(w http.ResponseWriter, r *http.Request) {
	b, ok := h.files[r.URL.Path]
	if !ok {
		http.NotFound(w, r)
		return
	}
	kind := homeKinds[path.Ext(r.URL.Path)]
	if kind == "" {
		kind = homeKinds[".html"]
	}
	w.Header().Set("Content-Type", kind)
	w.Header().Set("Content-Length", strconv.Itoa(len(b)))
	w.Write(b)
}

// homeAbout is what the page needs to know before a test.
type homeAbout struct {
	Site string `json:"site"` // "" if there is none
	connection
	// Pace is what this computer can send to itself in Mbps; 0 if unknown.
	Pace float64 `json:"pace"`
	VPN  bool    `json:"vpn"`
	// Same means that the page is open on the finder's own computer.
	Same bool `json:"same"`
	Left int  `json:"left"` // seconds; 0 if it stays open
}

func (h *homeServer) about(w http.ResponseWriter, r *http.Request) {
	host, _ := netip.ParseAddrPort(r.Host)
	a := homeAbout{Site: h.site, connection: h.how(host.Addr()), Pace: h.speed(), VPN: h.vpn(), Same: h.nets.own(addressOf(r.RemoteAddr))}
	h.mu.Lock()
	if !h.until.IsZero() {
		a.Left = max(1, int(time.Until(h.until).Seconds()))
	}
	h.mu.Unlock()
	homeJSON(w, http.StatusOK, a)
}

// speed is how much this computer can send, looked up once an hour while nothing else is tested.
func (h *homeServer) speed() float64 {
	h.pacing.Lock()
	defer h.pacing.Unlock()
	h.mu.Lock()
	known, fresh := h.mbps, !h.paced.IsZero() && time.Since(h.paced) < time.Hour
	h.mu.Unlock()
	if fresh || !h.t.b.turn.TryLock() {
		return known
	}
	defer h.t.b.turn.Unlock()
	found := h.pace()
	h.mu.Lock()
	defer h.mu.Unlock()
	h.mbps, h.paced = found, time.Now()
	return found
}

// wait says how long until another may begin, if there were too many in the last hour.
func wait(begun []time.Time, most int, now time.Time) (left []time.Time, no *homeRefusal) {
	begun = slices.DeleteFunc(begun, func(t time.Time) bool { return now.Sub(t) >= time.Hour })
	if len(begun) < most {
		return begun, nil
	}
	return begun, &homeRefusal{Reason: "hourly", RetryAfter: int(time.Hour.Seconds()-now.Sub(begun[len(begun)-most]).Seconds()) + 1}
}

// busy says if a phone's test or one of the line is under way. h.mu must be held.
func (h *homeServer) busy(now time.Time) *homeRefusal {
	if h.cur != nil && h.cur.gone(now) {
		h.finish(h.cur)
	}
	if h.cur != nil || h.line != nil && h.line.running() {
		return &homeRefusal{Reason: "busy", RetryAfter: 15}
	}
	return nil
}

// ownTest is for when the finder itself is testing, as it does at random moments.
var ownTest = homeRefusal{Reason: "testing", RetryAfter: 30}

func (h *homeServer) create(w http.ResponseWriter, _ *http.Request) {
	h.pacing.Lock() // it takes less than a second, which is no reason to say no
	h.pacing.Unlock()
	id, no := h.begin(time.Now())
	if no != nil {
		homeNo(w, no)
		return
	}
	homeJSON(w, http.StatusCreated, map[string]string{"id": id})
}

func (h *homeServer) begin(now time.Time) (id string, no *homeRefusal) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closing {
		return "", &homeRefusal{Reason: "closed", RetryAfter: 60}
	}
	if no := h.busy(now); no != nil {
		return "", no
	}
	if !h.t.b.turn.TryLock() {
		no := ownTest
		return "", &no
	}
	if h.t.phones, no = wait(h.t.phones, homeHourly, now); no != nil {
		h.t.b.turn.Unlock()
		return "", no
	}
	h.t.phones = append(h.t.phones, now)
	// For the test of the line that follows. By then it isn't known any more, as what the
	// router counts during this test doesn't tell.
	if share, known := h.t.b.meter.inUse(clock()); known {
		h.before = homeUse{clock(), share > quietShare}
	}
	t := &homeTest{id: rand.Text(), start: now, seen: now}
	t.over, t.end = context.WithCancel(h.base)
	h.cur = t
	// The watcher mustn't take the lag for trouble.
	h.t.b.ours.begin(clock(), t.end)
	return t.id, nil
}

// finish ends a phone's test. h.mu must be held.
func (h *homeServer) finish(t *homeTest) {
	if h.cur != t || t == nil {
		return
	}
	t.end()
	h.cur, h.last = nil, time.Now()
	h.t.b.ours.end(clock())
	h.t.b.turn.Unlock()
}

// find returns the running test in the address, or answers the request itself.
func (h *homeServer) find(w http.ResponseWriter, r *http.Request) *homeTest {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	t := h.cur
	if t != nil && t.gone(now) {
		h.finish(t)
		t = nil
	}
	if t == nil || t.id != r.PathValue("id") {
		http.Error(w, "unknown or expired test", http.StatusNotFound)
		return nil
	}
	t.seen = now
	return t
}

func (h *homeServer) sample(w http.ResponseWriter, r *http.Request) {
	if t := h.find(w, r); t != nil {
		homeJSON(w, http.StatusOK, map[string]float64{"t": float64(time.Since(t.start).Microseconds()) / 1000, "bytes": float64(t.received.Load())})
	}
}

func (h *homeServer) done(w http.ResponseWriter, r *http.Request) {
	if t := h.find(w, r); t != nil {
		h.mu.Lock()
		h.finish(t)
		h.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}
}

// transfer lets one run until its test is over, and no longer.
func (h *homeServer) transfer(w http.ResponseWriter, r *http.Request) (*homeTest, func()) {
	t := h.find(w, r)
	if t == nil {
		return nil, nil
	}
	h.mu.Lock()
	full := t.transfers >= homeTransfers
	if !full {
		t.transfers++
	}
	h.mu.Unlock()
	if full {
		http.Error(w, "too many transfers in this test", http.StatusTooManyRequests)
		return nil, nil
	}
	homeDeadline(w, t.start.Add(homeLife))
	cut := make(chan struct{})
	stop := context.AfterFunc(t.over, func() {
		homeDeadline(w, time.Now())
		close(cut)
	})
	return t, func() {
		if !stop() {
			<-cut // or it might hit the connection's next request
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		t.transfers--
		t.seen = time.Now()
	}
}

func (h *homeServer) download(w http.ResponseWriter, r *http.Request) {
	n, err := strconv.ParseInt(r.URL.Query().Get("bytes"), 10, 64)
	if err != nil || n < 1 || n > piece {
		http.Error(w, "bytes is missing or too much", http.StatusBadRequest)
		return
	}
	t, release := h.transfer(w, r)
	if t == nil {
		return
	}
	defer release()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(n, 10))
	for payload := homePayload(); n > 0; {
		sent, err := w.Write(payload[:min(n, int64(len(payload)))])
		t.moving(sent)
		if err != nil {
			return // the phone hung up, which is how a timed test ends
		}
		n -= int64(sent)
	}
}

func (t *homeTest) moving(n int) {
	if n > 0 {
		t.moved.Store(int64(time.Since(t.start)))
	}
}

func (h *homeServer) upload(w http.ResponseWriter, r *http.Request) {
	t, release := h.transfer(w, r)
	if t == nil {
		return
	}
	defer release()
	body := http.MaxBytesReader(w, r.Body, homePiece)
	buf := make([]byte, 256<<10)
	for {
		n, err := body.Read(buf)
		t.received.Add(int64(n))
		t.moving(n)
		switch {
		case err == io.EOF:
			w.WriteHeader(http.StatusNoContent)
			return
		case errors.As(err, new(*http.MaxBytesError)):
			http.Error(w, "that is too much at once", http.StatusRequestEntityTooLarge)
			return
		case err != nil:
			return
		}
	}
}

// serve answers until ctx is over or, if `until` isn't zero, until then. A test that runs
// by then may finish, and so may the test of the line that belongs to it.
func (h *homeServer) serve(ctx context.Context, ln net.Listener, until time.Time) {
	base, stop := context.WithCancel(ctx)
	defer stop()
	h.mu.Lock()
	h.base, h.until = base, until
	h.mu.Unlock()
	only1 := new(http.Protocols)
	only1.SetHTTP1(true) // so that each transfer has its own connection
	s := &http.Server{
		Handler: h, Protocols: only1, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 20 * time.Second, MaxHeaderBytes: 16 << 10,
		ErrorLog: log.New(io.Discard, "", 0), // it would hold addresses
	}
	broken := make(chan struct{})
	go func() {
		defer close(broken)
		s.Serve(&homeListener{Listener: ln, near: h.nets.near})
	}()
	tick := time.NewTicker(500 * time.Millisecond)
	defer tick.Stop()
	for open := true; open; {
		select {
		case <-ctx.Done():
			open = false
		case <-broken:
			open = false
		case <-tick.C:
			open = h.sweep(time.Now())
		}
	}
	stop()
	h.mu.Lock()
	h.closing = true
	h.finish(h.cur)
	h.mu.Unlock()
	s.Close()
	<-broken
	h.jobs.Wait()
}

// sweep ends a test whose phone is gone, and says if the server should stay open.
func (h *homeServer) sweep(now time.Time) (open bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	busy := h.busy(now) != nil
	if h.until.IsZero() {
		return true
	}
	// Both clocks: Go's own stands still while some computers sleep, and the other may be set.
	late := max(now.Sub(h.until), now.Round(0).Sub(h.until.Round(0)))
	if late < 0 {
		return true
	}
	h.closing = true
	return late < homeLate && (busy || now.Sub(h.last) < homeFollow)
}

// loopSpeed is how much this computer can send to itself over HTTP in Mbps, or 0. On a slow
// computer, that is what holds a test back, and not the Wi-Fi.
func loopSpeed(long time.Duration) float64 {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return 0
	}
	s := &http.Server{ErrorLog: log.New(io.Discard, "", 0), Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		for {
			if _, err := w.Write(homePayload()); err != nil {
				return
			}
		}
	})}
	go s.Serve(ln)
	defer s.Close()
	homePayload() // making it isn't part of the time
	ctx, cancel := context.WithTimeout(context.Background(), long)
	defer cancel()
	client := newClient(nil)
	defer client.CloseIdleConnections()
	var got atomic.Int64
	var wg sync.WaitGroup
	begun := time.Now()
	for range streams {
		wg.Go(func() {
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+ln.Addr().String()+"/", nil)
			res, err := client.Do(req)
			if err != nil {
				return
			}
			defer res.Body.Close()
			buf := make([]byte, 256<<10)
			for err == nil {
				var n int
				n, err = res.Body.Read(buf)
				got.Add(int64(n))
			}
		})
	}
	wg.Wait()
	return tidy(float64(got.Load()) * 8 / time.Since(begun).Seconds() / 1e6)
}

// homeSite is the site's address without a path, or a name and password that may be in it:
// phones get to see this. It is in the form that browsers use, except for letters outside
// ASCII, which Go has nothing for and the pages put right themselves.
func homeSite(site string) string {
	u, err := url.Parse(site)
	if err != nil || u.Hostname() == "" || u.Scheme != "https" && u.Scheme != "http" {
		return ""
	}
	host := strings.ToLower(u.Host)
	if port := u.Port(); port == "" || port == map[string]string{"http": "80", "https": "443"}[u.Scheme] {
		host = strings.TrimSuffix(strings.TrimSuffix(host, port), ":")
	}
	return u.Scheme + "://" + host
}
