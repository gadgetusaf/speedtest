package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/netip"
	"os"
	"runtime/debug"
	"strconv"
	"sync"
	"time"
)

const (
	maxDownloadBytes = 4 << 30
	pageTimeout      = 30 * time.Second // for everything but the transfers
)

// The page needs nothing from anywhere else, so the browser is told to refuse it.
const contentPolicy = "default-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

// payload is random so nothing between server and browser can compress it.
var payload = func() []byte {
	b := make([]byte, 1<<20)
	rand.Read(b)
	return b
}()

// Config is what the person running the server can choose.
type Config struct {
	Limits
	TrustProxy       bool
	Proxies          []netip.Prefix // the only ones to trust; empty for whoever connects
	HideBusyPing     bool           // for proxies that add delay of their own under load
	SiteName, Accent string         // see tidyBrand
	LongTest         bool           // the page offers a test of one minute; every limit holds for it
	// The most a visitor can get through this server, in Mbps; 0 if unknown.
	MaxDownload, MaxUpload float64
	// Shown in the privacy policy.
	Operator, Contact, Hosting string
	ProxyLogs                  string   // how long the proxy keeps visitors' addresses
	Log                        *testLog // nil if tests aren't logged
	Names                      *names   // with the log
	Blocks                     *blocks  // nil without a block list
	Links                      *links   // nil without short links
	OldLinks                   *links   // made before they were turned off, if any are left; only to delete them in time
	Homes                      *homes   // nil without homes
	MaxHomes                   int      // see openData
	OpenAdmin                  bool     // the owner's pages ask for no password, as a proxy does the signing in
	AdminHosts                 []string // names under which pages without a password may be asked for; see known
	// An iPhone shortcut that reads the Wi-Fi signal; "" if the owner has none.
	SignalShortcut string
	Zone           *time.Location // of the hours in Trends; nil for UTC
	clock          clockCheck     // set by openData
}

type api struct {
	*registry
	links      *links
	homes      *homes
	trustProxy bool
	proxies    []netip.Prefix
	warnProxy  sync.Once
}

func newHandler(static fs.FS, c Config) (http.Handler, *registry) {
	if c.SiteName == "" {
		c.SiteName = defaultName
	}
	a := &api{registry: newRegistry(c.Limits), trustProxy: c.TrustProxy, proxies: c.Proxies}
	a.log, a.blocks, a.links, a.homes = c.Log, c.Blocks, c.Links, c.Homes
	a.long = c.LongTest
	a.down.most, a.up.most = c.MaxDownload*1e6/8, c.MaxUpload*1e6/8
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/test", a.unlessBlocked(a.create))
	mux.HandleFunc("GET /api/test/{id}", a.sample)
	mux.HandleFunc("DELETE /api/test/{id}", a.done)
	if c.Log != nil {
		mux.HandleFunc("POST /api/test/{id}/result", a.result)
	}
	mux.HandleFunc("GET /api/test/{id}/download", a.download)
	mux.HandleFunc("POST /api/test/{id}/upload", a.upload)
	mux.HandleFunc("GET /api/test/{id}/socket/download", a.socketDownload)
	mux.HandleFunc("GET /api/test/{id}/socket/upload", a.socketUpload)
	mux.HandleFunc("GET /api/monitor", a.unlessBlocked(a.monitor))
	// All POST, so that other websites can't make a visitor's browser do it.
	mux.HandleFunc("POST /api/move/{room}/wait", a.unlessBlocked(a.moveWait))
	mux.HandleFunc("POST /api/move/{room}/send", a.unlessBlocked(a.moveSend))
	mux.HandleFunc("POST /api/move/{room}/receive", a.unlessBlocked(a.moveReceive))
	mux.HandleFunc("GET /api/help", a.unlessBlocked(a.help))
	if c.Links != nil {
		mux.HandleFunc("POST /api/links", a.unlessBlocked(a.makeLink))
		mux.HandleFunc("DELETE /api/links/{code}", a.deleteLink)
		mux.HandleFunc("GET /r/{code}", a.openLink)
	}
	if c.Homes != nil {
		a.homeRoutes(mux)
	}
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "ok\n") })
	mux.Handle("GET /privacy", privacyPage(static, c))
	mux.Handle("GET /privacy.html", http.RedirectHandler("/privacy", http.StatusMovedPermanently)) // the raw template
	mux.Handle("GET /", assets(static, c))

	// Stops other websites from using up a visitor's allowance.
	own := http.NewCrossOriginProtection()
	own.SetDenyHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		noteHost(r)
		http.Error(w, own.Check(r).Error(), http.StatusForbidden)
	}))
	site := a.fair(own.Handler(mux))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Go's own panic message includes the visitor's address; this doesn't.
		defer func() {
			if e := recover(); e != nil {
				log.Printf("panic: %v\n%s", e, debug.Stack())
				panic(http.ErrAbortHandler)
			}
		}()
		h := w.Header()
		h.Set("Cache-Control", "no-store, no-transform")
		h.Set("Content-Security-Policy", contentPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		// Browsers ignore this unless they came over HTTPS.
		h.Set("Strict-Transport-Security", "max-age=31536000")
		setDeadline(w, time.Now().Add(pageTimeout))
		site.ServeHTTP(w, r)
	}), a.registry
}

func setDeadline(w http.ResponseWriter, t time.Time) {
	c := http.NewResponseController(w)
	c.SetReadDeadline(t)
	c.SetWriteDeadline(t)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

// checkProxy tells the owner, once, if -trust-proxy doesn't fit how visitors come.
func (a *api) checkProxy(r *http.Request) {
	forwarded := r.Header.Get("X-Forwarded-For") != ""
	switch {
	case a.trustProxy && forwarded && !a.trusts(r):
		a.warnProxy.Do(func() {
			log.Print("warning: a request with X-Forwarded-For came from an address that isn't in -trusted-proxies, so that header was ignored. If it was your proxy, all visitors may share one limit: add its address. If not, someone is getting past the proxy")
		})
	case !a.trustProxy && forwarded && (a.limits.PerHour > 0 || a.limits.VisitorBytes > 0):
		a.warnProxy.Do(func() {
			log.Print("warning: requests come through a proxy but -trust-proxy is off, so all visitors may share one hourly limit")
		})
	case !a.trustProxy && forwarded && (a.blocks != nil || a.log != nil):
		a.warnProxy.Do(func() {
			log.Print("warning: requests come through a proxy but -trust-proxy is off, so the test log and the block list only see the proxy's address, and one block could keep everyone out")
		})
	// With a list of proxies, whoever comes past them can't fake anything.
	case a.trustProxy && a.trusts(r) && !forwarded && (a.limits.PerHour > 0 || a.limits.VisitorBytes > 0 || a.blocks != nil || a.log != nil):
		// Someone trying it out on the same computer is no reason to worry.
		if ip, _ := clientAddress(r, false); ip.IsValid() && !ip.IsLoopback() {
			a.warnProxy.Do(func() {
				if len(a.proxies) > 0 {
					log.Print("warning: an address in -trusted-proxies sent a request without X-Forwarded-For, so all its visitors may share one limit. If it is your proxy, it must add that header")
					return
				}
				log.Print("warning: a visitor came without X-Forwarded-For but -trust-proxy is on, so visitors may be able to fake their address. If there is no proxy, set -trust-proxy=false; if there is one, it must add that header")
			})
		}
	}
}

// create starts a test, or says why it can't. This is where limits apply.
func (a *api) create(w http.ResponseWriter, r *http.Request) {
	a.checkProxy(r)
	id, no := a.beginFor(a.visitor(r), time.Now())
	if no != nil {
		status := http.StatusTooManyRequests
		if no.Reason == "busy" || no.Reason == "daily" {
			status = http.StatusServiceUnavailable
		}
		w.Header().Set("Retry-After", strconv.Itoa(no.RetryAfter))
		writeJSON(w, status, no)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{"id": id})
}

// running returns the test in the URL, or answers the request itself.
func (a *api) running(w http.ResponseWriter, r *http.Request) *speedTest {
	t := a.find(r.PathValue("id"), time.Now())
	if t == nil {
		http.Error(w, "unknown or expired test", http.StatusNotFound)
	}
	return t
}

type uploadSample struct {
	T     float64 `json:"t"` // ms since the test began, on the server's clock
	Bytes int64   `json:"bytes"`
	// Crowded means other tests may have slowed this one. Never who, or how many.
	Crowded bool `json:"crowded,omitempty"`
	// Others means the same of any few seconds. Only where the long test is offered.
	Others bool `json:"others,omitempty"`
}

// sample is the ping for every phase. It also reports how many uploaded bytes
// have really arrived, which the browser can't know.
func (a *api) sample(w http.ResponseWriter, r *http.Request) {
	if t := a.running(w, r); t != nil {
		writeJSON(w, http.StatusOK, uploadSample{
			T:       float64(time.Since(t.start).Microseconds()) / 1000,
			Bytes:   t.received.Load(),
			Crowded: a.crowded(t),
			Others:  a.noticeOthers(t, time.Now()),
		})
	}
}

func (a *api) done(w http.ResponseWriter, r *http.Request) {
	how := ""
	if q := r.URL.Query(); q.Has("stopped") {
		how = endStopped
	} else if q.Has("failed") {
		how = endFailed
	} else if q.Has("compared") {
		how = endCompared
	} else if q.Has("long") {
		how = endLongTest
	}
	a.finishAs(r.PathValue("id"), how, nil)
	w.WriteHeader(http.StatusNoContent)
}

// result takes what the page measured, for the log, and ends the test. It answers with the
// number of the record, so that the visitor can say which one is theirs. The number opens
// nothing: only the owner's pages take it.
func (a *api) result(w http.ResponseWriter, r *http.Request) {
	if a.running(w, r) == nil {
		return
	}
	found, err := readResult(http.MaxBytesReader(w, r.Body, maxResult))
	if err != nil {
		http.Error(w, "that isn't a result", http.StatusBadRequest)
		return
	}
	number, ok := a.finishAs(r.PathValue("id"), "", found)
	if !ok {
		http.Error(w, "unknown or expired test", http.StatusNotFound)
		return
	}
	if number == "" { // the log had no room
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"record": number})
}

func (a *api) download(w http.ResponseWriter, r *http.Request) {
	n, err := strconv.ParseInt(r.URL.Query().Get("bytes"), 10, 64)
	if err != nil || n < 1 || n > maxDownloadBytes {
		http.Error(w, fmt.Sprintf("bytes must be between 1 and %d", int64(maxDownloadBytes)), http.StatusBadRequest)
		return
	}
	t, release := a.startTransfer(w, r)
	if t == nil {
		return
	}
	defer release()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(n, 10))
	if r.Method == http.MethodHead { // GET routes get HEAD too
		return
	}
	file := openPayload()
	if file != nil {
		defer file.Close()
	}
	for n > 0 {
		sent, err := sendPayload(w, file, int(min(n, int64(len(payload)))))
		a.countSent(t, sent)
		if err != nil {
			return // client hung up, which is how a timed test ends
		}
		n -= sent
	}
}

// sendPayload sends the first bytes of the payload: from the file if there is one, and else from memory.
func sendPayload(w io.Writer, file *os.File, size int) (int64, error) {
	if to, ok := w.(io.ReaderFrom); ok && file != nil {
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return 0, err
		}
		n, err := to.ReadFrom(&io.LimitedReader{R: file, N: int64(size)})
		if err == nil && n < int64(size) {
			err = io.ErrUnexpectedEOF
		}
		return n, err
	}
	n, err := w.Write(payload[:size])
	return int64(n), err
}

func (a *api) upload(w http.ResponseWriter, r *http.Request) {
	t, release := a.startTransfer(w, r)
	if t == nil {
		return
	}
	defer release()
	buf := make([]byte, batchBuffer)
	var body io.Reader = r.Body
	heads := func(int) {}
	// Without a length it comes in chunks, and each read ends with one, even if more is waiting.
	if r.ContentLength >= 0 {
		body = &batched{from: r.Body, left: r.ContentLength}
	} else if line, ok := r.Context().Value(guestKey{}).(*guest); ok {
		// Of tiny chunks, most is what comes around the data. This is right to a few KB, as Go
		// reads ahead.
		began, data, extra := line.came.Load(), int64(0), int64(0)
		heads = func(n int) {
			data += int64(n)
			if more := line.came.Load() - began - data - extra; more > 0 {
				extra += more
				a.countExtra(t, more)
			}
		}
	}
	for {
		n, err := body.Read(buf)
		heads(n)
		a.countReceived(t, int64(n))
		if err == io.EOF {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if err != nil {
			return
		}
	}
}

// startTransfer lets a transfer run until its test is over, and no longer.
func (a *api) startTransfer(w http.ResponseWriter, r *http.Request) (*speedTest, func()) {
	t := a.running(w, r)
	if t == nil {
		return nil, nil
	}
	release, ok := a.transfer(t)
	if !ok {
		http.Error(w, "too many transfers in this test", http.StatusTooManyRequests)
		return nil, nil
	}
	setDeadline(w, t.start.Add(testLife))
	cut := make(chan struct{})
	stop := context.AfterFunc(t.over, func() {
		setDeadline(w, time.Now())
		close(cut)
	})
	return t, func() {
		if !stop() {
			<-cut // or it might hit the connection's next request
		}
		release()
	}
}
