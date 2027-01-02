package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"
)

// What the second full look at the server's core found.

// realSite is the site as main serves it, with the door in front.
func realSite(t *testing.T, c Config) client {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	h, reg := newHandler(fstest.MapFS{}, c)
	srv, guarded := serving(ln, h, c)
	go srv.Serve(guarded)
	t.Cleanup(func() { srv.Close() })
	return client{t, "http://" + ln.Addr().String(), reg}
}

// raw opens a connection, and sends what is given.
func (c client) raw(text string) net.Conn {
	c.t.Helper()
	conn, err := net.Dial("tcp", strings.TrimPrefix(c.url, "http://"))
	if err != nil {
		c.t.Fatal(err)
	}
	c.t.Cleanup(func() { conn.Close() })
	io.WriteString(conn, text)
	return conn
}

// statusOf reads an answer, which has to come soon; 0 if it doesn't.
func statusOf(conn net.Conn) int {
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	res, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		return 0
	}
	return res.StatusCode
}

// lastStatusOf is statusOf where the connection has to end soon too.
func lastStatusOf(conn net.Conn) int {
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	all, err := io.ReadAll(conn)
	if ne, ok := err.(net.Error); ok && ne.Timeout() {
		return 0
	}
	res, err := http.ReadResponse(bufio.NewReader(bytes.NewReader(all)), nil)
	if err != nil {
		return 0
	}
	return res.StatusCode
}

// uploaded reads the answers to an upload that asked first, and nothing after them.
func uploaded(conn net.Conn) int {
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var all []byte
	for one := make([]byte, 1); strings.Count(string(all), "\r\n\r\n") < 2; all = append(all, one[0]) {
		if _, err := conn.Read(one); err != nil {
			return 0
		}
	}
	_, last, _ := strings.Cut(string(all), "\r\n\r\n")
	var status int
	fmt.Sscanf(last, "HTTP/1.1 %d", &status)
	return status
}

func TestOneVisitorBehindAProxyLeavesRoomForOthers(t *testing.T) {
	c := realSite(t, Config{TrustProxy: true})
	half := func(from string) net.Conn {
		return c.raw("POST /anything HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: " + from + "\r\nContent-Length: 1\r\n\r\n")
	}
	var held []net.Conn
	for range maxConnsEach {
		held = append(held, half("203.0.113.7"))
	}
	ask := func(from string) int {
		status, _, _ := c.do("GET", "/healthz", nil, "X-Forwarded-For", from)
		return status
	}
	eventually(t, "the visitor's share is used up", func() bool { return ask("203.0.113.7") == http.StatusTooManyRequests })
	if status := lastStatusOf(half("203.0.113.7")); status != http.StatusTooManyRequests {
		t.Errorf("one more without its body: %d, want to hear at once that it is too many", status)
	}
	if status := ask("203.0.113.8"); status != http.StatusOK {
		t.Errorf("another visitor: %d", status)
	}
	for _, conn := range held {
		conn.Close()
	}
	eventually(t, "the visitor is welcome again", func() bool { return ask("203.0.113.7") == http.StatusOK })
}

// Nor may Go wait for the rest of a longer body, as that wouldn't count.
func TestALongBodyIsntWaitedForTwice(t *testing.T) {
	c := realSite(t, Config{TrustProxy: true})
	conn := c.raw("POST /anything HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 203.0.113.7\r\nTransfer-Encoding: chunked\r\n\r\nfffff\r\n" + strings.Repeat("a", maxLeftBody+1))
	if status := lastStatusOf(conn); status != http.StatusMethodNotAllowed {
		t.Errorf("got %d", status)
	}
	// Of a body that is known to be long, nothing has to come first: on a slow line that takes long.
	conn = c.raw("POST /anything HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 203.0.113.7\r\nContent-Length: 400000\r\n\r\n")
	if status := lastStatusOf(conn); status != http.StatusMethodNotAllowed {
		t.Errorf("a long one: %d", status)
	}
	conn = c.raw("POST /anything HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 203.0.113.7\r\nContent-Length: 1\r\nExpect: 100-continue\r\n\r\n")
	if status := lastStatusOf(conn); status != http.StatusMethodNotAllowed {
		t.Errorf("one that asks before it sends the body: %d", status)
	}
	// Such an upload still works, and so does what comes after it.
	test := c.begin()
	for range 2 {
		if status, _, _ := c.do("POST", test+"/upload", strings.NewReader("data"), "Expect", "100-continue", "X-Forwarded-For", "203.0.113.7"); status != http.StatusNoContent {
			t.Errorf("uploading after asking: %d", status)
		}
	}
	// What comes next on the connection may be another visitor's, and isn't cut short. Waiting for a
	// device looks at whether its visitor is still there, unlike an upload.
	for i := range 40 {
		conn := c.raw(fmt.Sprintf("POST %s/upload HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 203.0.113.7\r\nContent-Length: 4\r\nExpect: 100-continue\r\n\r\ndata", test))
		if status := uploaded(conn); status != http.StatusNoContent {
			t.Fatalf("uploading after asking: %d", status)
		}
		time.Sleep(5 * time.Millisecond) // until the server looks at the connection again
		fmt.Fprintf(conn, "POST /api/move/%032x/wait HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 198.51.%d.1\r\nContent-Length: 0\r\n\r\n", i, i)
		conn.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
		if n, err := conn.Read(make([]byte, 1)); n > 0 || !errors.Is(err, os.ErrDeadlineExceeded) {
			t.Fatalf("the next visitor's wait ended at once (%d, %v)", n, err)
		}
		conn.Close()
	}
	// A body that did come leaves the connection as good as new.
	conn = c.raw("POST /anything HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 203.0.113.7\r\nContent-Length: 3\r\n\r\nabcGET /healthz HTTP/1.1\r\nHost: x\r\n\r\n")
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	r := bufio.NewReader(conn)
	for _, last := range []bool{false, true} {
		res, err := http.ReadResponse(r, nil)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, res.Body)
		if last && res.StatusCode != http.StatusOK {
			t.Errorf("the next request: %d", res.StatusCode)
		}
	}
}

// Only an address that is a visitor's own may have a share, or all visitors would share one.
func TestWhoseRequestsCountTogether(t *testing.T) {
	proxies, _ := readProxies("172.20.0.5, 198.51.100.9")
	for _, x := range []struct {
		trust              bool
		proxies            []netip.Prefix
		from, named, whose string
	}{
		{true, nil, "172.20.0.5", "203.0.113.7", "203.0.113.7"},
		{true, nil, "172.20.0.5", "2001:db8:1:2:3::4", "2001:db8:1:2::/64"},
		{true, nil, "172.20.0.5", "", ""},
		{true, nil, "198.51.100.9", "", ""}, // a proxy elsewhere that adds no header
		{true, nil, "172.20.0.5", "192.168.1.1", ""},
		{true, nil, "172.20.0.5", "unknown", ""},
		{true, proxies, "172.20.0.5", "203.0.113.7", "203.0.113.7"},
		{true, proxies, "172.20.0.5", "198.51.100.9", ""}, // one proxy behind another
		{true, proxies, "203.0.113.8", "203.0.113.7", "203.0.113.8"},
		{false, nil, "172.20.0.5", "203.0.113.7", ""},
		{false, nil, "127.0.0.1", "", ""},
		{false, nil, "203.0.113.8", "", "203.0.113.8"},
	} {
		a := &api{trustProxy: x.trust, proxies: x.proxies}
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = x.from + ":1"
		if x.named != "" {
			r.Header.Set("X-Forwarded-For", x.named)
		}
		if got := a.ownKey(r); got != x.whose {
			t.Errorf("%+v: %q", x, got)
		}
	}
}

// A WebSocket's connection is read by others, so what is left of its "body" must stay alone.
func TestASocketWithABodyIsLeftAlone(t *testing.T) {
	r := httptest.NewRequest("GET", "/", strings.NewReader("hello"))
	r.Header.Set("X-Forwarded-For", "203.0.113.7")
	here, there := net.Pipe()
	defer there.Close()
	go io.Copy(io.Discard, there)
	a := &api{trustProxy: true}
	a.fair(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { upgrade(w, r) })).ServeHTTP(taken{httptest.NewRecorder(), here}, r)
	if b, _ := io.ReadAll(r.Body); string(b) != "hello" {
		t.Errorf("only %q is left", b)
	}
}

// taken is a connection that a handler may take over.
type taken struct {
	*httptest.ResponseRecorder
	conn net.Conn
}

func (c taken) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return c.conn, bufio.NewReadWriter(bufio.NewReader(c.conn), bufio.NewWriter(c.conn)), nil
}

func TestARoomHasFewWaiting(t *testing.T) {
	c := serve(t, Config{}, nil)
	const room = "/api/move/0123456789abcdef0123456789abcdef"
	got := make(chan int, maxWaits)
	for range maxWaits {
		go func() { got <- c.status(room+"/wait", nil) }()
	}
	eventually(t, "all wait", func() bool {
		c.reg.moves.mu.Lock()
		defer c.reg.moves.mu.Unlock()
		m := c.reg.moves.rooms[strings.TrimPrefix(room, "/api/move/")]
		return m != nil && m.waiting == maxWaits
	})
	start := time.Now()
	// With a Retry-After, the page would give up.
	if status, h, _ := c.do("POST", room+"/wait", nil); status != http.StatusServiceUnavailable || h.Get("Retry-After") != "" || time.Since(start) > moveHold/2 {
		t.Errorf("one more: %d %v after %v", status, h, time.Since(start))
	}
	// The data still gets through.
	received := make(chan string, 1)
	go func() {
		_, _, body := c.do("POST", room+"/receive", nil)
		received <- body
	}()
	for range maxWaits {
		if status := <-got; status != http.StatusOK {
			t.Errorf("one that waited: %d", status)
		}
	}
	if status := c.status(room+"/send", []byte("data")); status != http.StatusNoContent {
		t.Errorf("sending: %d", status)
	}
	if body := <-received; body != "data" {
		t.Errorf("received %q", body)
	}
}

// listened returns what is logged until the test ends.
func listened(t *testing.T) *bytes.Buffer {
	var b bytes.Buffer
	old := log.Writer()
	log.SetOutput(&b)
	t.Cleanup(func() { log.SetOutput(old) })
	return &b
}

func TestAChangedHostThatStopsTestsIsTold(t *testing.T) {
	h, _ := newHandler(fstest.MapFS{}, Config{TrustProxy: true})
	logged := listened(t)
	t.Cleanup(func() { warnHost = sync.Once{} })
	for _, x := range []struct {
		name, host    string
		headers       []string
		status, times int
	}{
		{"a changed host", "speedtest:8080", []string{"X-Forwarded-For", "203.0.113.9"}, 403, 1},
		{"the right host", "speed.lan", []string{"X-Forwarded-For", "203.0.113.9"}, 201, 0},
		{"no proxy", "speedtest:8080", nil, 403, 0},
		{"another website", "speed.lan", []string{"X-Forwarded-For", "203.0.113.9", "Sec-Fetch-Site", "cross-site"}, 403, 0},
	} {
		warnHost = sync.Once{}
		logged.Reset()
		for range 2 {
			r := httptest.NewRequest("POST", "/api/test", nil)
			r.Host = x.host
			r.Header.Set("Origin", "http://speed.lan")
			for i := 0; i < len(x.headers); i += 2 {
				r.Header.Set(x.headers[i], x.headers[i+1])
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != x.status || w.Code == 403 && !strings.Contains(w.Body.String(), "cross-origin request detected") {
				t.Errorf("%s: %d %s", x.name, w.Code, w.Body)
			}
		}
		if n := strings.Count(logged.String(), "the speed test itself"); n != x.times {
			t.Errorf("%s: told %d times, want %d: %s", x.name, n, x.times, logged)
		}
	}
}

// needsModes skips where files can't be closed to this test.
func needsModes(t *testing.T) {
	if runtime.GOOS == "windows" || os.Getuid() == 0 {
		t.Skip("files can't be made unreadable here")
	}
}

func blockedIn(t *testing.T, dir string) {
	t.Helper()
	b, err := openBlocks(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.add("203.0.113.7", "", 9, time.Now()); err != nil {
		t.Fatal(err)
	}
}

func TestBlocksHoldWhenTheFolderCantBeWritten(t *testing.T) {
	needsModes(t)
	logged := listened(t)
	for _, password := range []string{"", testPassword} {
		dir := t.TempDir()
		blockedIn(t, dir)
		os.Chmod(dir, 0o500)
		t.Cleanup(func() { os.Chmod(dir, 0o700) })
		var c Config
		if err := c.openData(dir, 0, 500, "full", 0, ":9", password); err != nil {
			t.Fatal(err)
		}
		if c.Blocks.until(netip.MustParseAddr("203.0.113.7"), time.Now()).IsZero() {
			t.Error("the blocked address is back in")
		}
		// An ended one can't be deleted, which isn't news every minute.
		logged.Reset()
		for range 3 {
			c.sweepData(time.Now().AddDate(0, 0, 10))
		}
		if n := strings.Count(logged.String(), "couldn't be saved"); n != 1 {
			t.Errorf("said %d times: %s", n, logged)
		}
	}
	// Nobody was blocked, so that is no reason to keep the site down.
	dir := t.TempDir()
	os.Chmod(dir, 0o500)
	t.Cleanup(func() { os.Chmod(dir, 0o700) })
	var c Config
	if err := c.openData(dir, 0, 500, "full", 0, ":9", testPassword); err != nil || c.Blocks != nil || !strings.Contains(logged.String(), "no block list") {
		t.Errorf("%v, %v: %s", err, c.Blocks, logged)
	}
}

func TestBlocksThatCantBeReadStopTheStart(t *testing.T) {
	needsModes(t)
	for _, folder := range []os.FileMode{0o700, 0o500} {
		dir := t.TempDir()
		blockedIn(t, dir)
		os.Chmod(filepath.Join(dir, "blocks.json"), 0)
		os.Chmod(dir, folder)
		t.Cleanup(func() { os.Chmod(dir, 0o700) })
		var c Config
		if err := c.openData(dir, 0, 500, "full", 0, "", ""); err == nil || !strings.Contains(err.Error(), "must belong to the user") {
			t.Errorf("folder %v: %v", folder, err)
		}
	}
}

func TestADamagedBlockListGoesWithoutThePassword(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "blocks.json"), []byte(`{"203.0.113.7/32":`), 0o600)
	var c Config
	for _, password := range []string{testPassword, ""} {
		c = Config{}
		if err := c.openData(dir, 0, 500, "full", 0, ":9", password); err != nil {
			t.Fatal(err)
		}
	}
	damaged := func() int { x, _ := filepath.Glob(filepath.Join(dir, "*.damaged")); return len(x) }
	if c.sweepData(time.Now()); damaged() != 1 {
		t.Error("it went too soon")
	}
	if c.sweepData(time.Now().AddDate(1, 0, 1)); damaged() != 0 {
		t.Error("the addresses in it stay for good")
	}
}

func TestLinksEndInTimeAfterTheyAreTurnedOff(t *testing.T) {
	dir := t.TempDir()
	l, _ := openLinks(dir, 30)
	l.add(packed, time.Now().UTC().AddDate(0, 0, -25))
	l.add(packed, time.Now().UTC().AddDate(0, 0, -10))
	l.add(packed, time.Now().UTC().AddDate(0, 0, -29).Add(-23*time.Hour))
	var c Config
	if err := c.openData(dir, 0, 500, "full", 0, "", ""); err != nil {
		t.Fatal(err)
	}
	if c.Links != nil {
		t.Error("links are on")
	}
	policy := serve(t, c, fstest.MapFS{"privacy.html": {Data: []byte("{{if .OldLinks}}old links{{end}}{{.LinkDays}}")}})
	says := func() string { _, _, body := policy.do("GET", "/privacy", nil); return body }
	if says() != "old links" {
		t.Errorf("the policy says %q", says())
	}
	left := func() int {
		var kept map[string]link
		b, _ := os.ReadFile(filepath.Join(dir, linksFile))
		json.Unmarshal(b, &kept)
		return len(kept)
	}
	for _, x := range []struct{ days, left int }{{0, 3}, {1, 2}, {6, 1}, {19, 1}, {21, 0}} {
		if c.sweepData(time.Now().UTC().AddDate(0, 0, x.days)); left() != x.left {
			t.Errorf("after %d days: %d links, want %d", x.days, left(), x.left)
		}
	}
	if says() != "" {
		t.Errorf("with none left, the policy says %q", says())
	}
	if status, _, _ := policy.do("POST", "/api/links", strings.NewReader(packed)); status == http.StatusCreated {
		t.Error("new links can be made")
	}
	os.WriteFile(filepath.Join(dir, linksFile+".damaged"), []byte(packed), 0o600)
	c = Config{}
	c.openData(dir, 0, 500, "full", 0, "", "")
	c.sweepData(time.Now().UTC().AddDate(1, 0, 1))
	if _, err := os.Stat(filepath.Join(dir, linksFile+".damaged")); err == nil {
		t.Error("damaged links stay for good")
	}
}

// Turning links off mustn't keep the site down.
func TestOldLinksThatCantBeRead(t *testing.T) {
	needsModes(t)
	logged, dir := listened(t), t.TempDir()
	l, _ := openLinks(dir, 30)
	l.add(packed, time.Now())
	os.Chmod(filepath.Join(dir, linksFile), 0)
	var c Config
	if err := c.openData(dir, 0, 500, "full", 0, "", ""); err != nil || c.OldLinks != nil || !strings.Contains(logged.String(), "nothing deletes them") {
		t.Errorf("%v: %s", err, logged)
	}
	c.sweepData(time.Now())
}

// Only our proxy's word on the address counts, for everything that a block keeps out.
func TestNobodyTalksTheirWayPastABlock(t *testing.T) {
	proxies, _ := readProxies("172.20.0.5")
	b, _ := openBlocks(t.TempDir())
	b.add("198.51.100.7", "", 7, time.Now())
	l, _ := openLinks(t.TempDir(), 5)
	homes, err := openHomes(t.TempDir(), 5, "a@b.example", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	h, _ := newHandler(fstest.MapFS{}, Config{TrustProxy: true, Proxies: proxies, Blocks: b, Links: l, Homes: homes, MaxHomes: 5})
	for _, x := range []struct {
		name, from, named string
		blocked           bool
	}{
		{"past the proxy, with a made-up address", "198.51.100.7", "203.0.113.9", true},
		{"through the proxy", "172.20.0.5", "198.51.100.7", true},
		{"someone else", "172.20.0.5", "203.0.113.9", false},
		{"someone else who names a blocked address", "203.0.113.9", "198.51.100.7", false},
	} {
		for _, route := range []string{
			"POST /api/test", "GET /api/monitor", "POST /api/move/abc/wait", "POST /api/move/abc/send", "POST /api/move/abc/receive", "GET /api/help", "POST /api/links",
			"POST /api/home", "PUT /api/home/state", "PUT /api/home/name", "PUT /api/home/results", "GET /api/home", "GET /api/home/results", "GET /api/home/alive", "POST /api/home/push",
		} {
			method, path, _ := strings.Cut(route, " ")
			r := httptest.NewRequest(method, path, nil)
			r.RemoteAddr = x.from + ":1"
			r.Header.Set("X-Forwarded-For", x.named)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if got := w.Code == http.StatusForbidden && strings.Contains(w.Body.String(), `"reason":"blocked"`); got != x.blocked {
				t.Errorf("%s, %s: %d %s", x.name, route, w.Code, w.Body)
			}
		}
	}
}

// What each visitor may do counts for the address that they have, and not for one they name.
func TestLimitsCountForTheRealAddress(t *testing.T) {
	proxies, _ := readProxies("172.20.0.5")
	l, _ := openLinks(t.TempDir(), 5)
	h, g := newHandler(fstest.MapFS{}, Config{TrustProxy: true, Proxies: proxies, Links: l})
	ask := func(path, body string, n int) int {
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		r.RemoteAddr = "198.51.100.7:1"
		r.Header.Set("X-Forwarded-For", fmt.Sprintf("203.0.113.%d", n))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	for i := range linksPerHour + 1 {
		if status := ask("/api/links", packed, i); (status == http.StatusTooManyRequests) != (i == linksPerHour) {
			t.Errorf("link %d: %d", i+1, status)
		}
	}
	for i := range movesPerHour + 1 {
		if status := ask("/api/move/0123456789abcdef0123456789abcdef/receive", "", i); (status == http.StatusTooManyRequests) != (i == movesPerHour) {
			t.Errorf("code %d: %d", i+1, status)
		}
	}
	if _, ok := g.moves.buckets["198.51.100.7"]; !ok || len(g.moves.buckets) != 1 {
		t.Errorf("counted for %v", g.moves.buckets)
	}
}

// The option has to reach the site: this computer isn't in the list, so its word doesn't count.
func TestTrustedProxiesOption(t *testing.T) {
	addr := freeAddr(t)
	args, _ := json.Marshal([]string{"-addr=" + addr, "-trust-proxy", "-trusted-proxies=192.0.2.1"})
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestHostile_srvhandlerHostileMain$") // runs main
	cmd.Env = append(os.Environ(), "SRVHANDLER_HOSTILE_ARGS="+string(args), "GORACE=atexit_sleep_ms=0")
	var said bytes.Buffer
	cmd.Stderr = &said
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	eventually(t, "a test starts", func() bool {
		r, _ := http.NewRequest("POST", "http://"+addr+"/api/test", nil)
		r.Header.Set("X-Forwarded-For", "203.0.113.9")
		res, err := http.DefaultTransport.RoundTrip(r)
		if err != nil {
			return false
		}
		res.Body.Close()
		return res.StatusCode == http.StatusCreated
	})
	cmd.Process.Kill()
	cmd.Wait()
	if !strings.Contains(said.String(), "isn't in -trusted-proxies") {
		t.Errorf("the list had no effect: %s", &said)
	}
}

func TestARunningServerForgets(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		dir, soon := t.TempDir(), time.Now().Add(30*time.Minute)
		writeWhole(filepath.Join(dir, "blocks.json"), map[string]block{"203.0.113.7/32": {From: time.Now(), Until: soon}})
		writeWhole(filepath.Join(dir, linksFile), map[string]link{"abcdefgh": {Result: packed, Until: soon}})
		var c Config
		if err := c.openData(dir, 0, 500, "full", 5, "", ""); err != nil {
			t.Fatal(err)
		}
		g := newRegistry(Limits{PerHour: 30})
		if _, no := g.begin("203.0.113.8", time.Now()); no != nil {
			t.Fatal(no)
		}
		stop, over := make(chan struct{}), make(chan struct{})
		go func() { tidy(g, &c, stop); close(over) }()
		time.Sleep(time.Hour + testLife + time.Minute)
		synctest.Wait()
		g.mu.Lock()
		if len(g.tests) != 0 || len(g.buckets) != 0 {
			t.Errorf("the memory still has %d tests and %v", len(g.tests), g.buckets)
		}
		g.mu.Unlock()
		for _, name := range []string{"blocks.json", linksFile} {
			if b, _ := os.ReadFile(filepath.Join(dir, name)); strings.TrimSpace(string(b)) != "{}" {
				t.Errorf("%s still has %s", name, b)
			}
		}
		close(stop)
		<-over
	})
}

func TestARunningServerTellsOfASilentHome(t *testing.T) {
	s := newHomeSite(t, 2)
	f := s.paired()
	f.messages(aPhone, true)
	f.state()
	s.h.close()
	synctest.Test(t, func(t *testing.T) {
		h, err := openHomes(s.dir, 2, "ann@example.com", s.at)
		if err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		h.clock = func() time.Time { return s.at.Add(time.Since(start)) }
		h.push.client.Transport = s
		stop, over := make(chan struct{}), make(chan struct{})
		go func() { h.run(stop); close(over) }()
		time.Sleep(settling + 2*homeTick)
		synctest.Wait()
		s.mu.Lock()
		if len(s.pushed) != 1 {
			t.Errorf("messages: %v", s.pushed)
		}
		s.mu.Unlock()
		if b, _ := os.ReadFile(h.path(f.id)); !strings.Contains(string(b), `"told":true`) {
			t.Errorf("the disk doesn't know: %s", b)
		}
		close(stop)
		<-over
	})
}

func TestTheSiteIsServedBehindTheDoor(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	h, c := http.NotFoundHandler(), Config{TrustProxy: true}
	srv, guarded := serving(ln, h, c)
	if d, ok := guarded.(*door); !ok || d.Listener != ln || !d.c.TrustProxy {
		t.Errorf("no door: %T", guarded)
	}
	if srv.ReadHeaderTimeout <= 0 || srv.IdleTimeout <= 0 || srv.MaxHeaderBytes <= 0 || srv.Protocols == nil || !srv.Protocols.HTTP1() || srv.Protocols.HTTP2() || srv.Protocols.UnencryptedHTTP2() {
		t.Errorf("%+v", srv)
	}
}

// What only main starts, no other test would miss.
func TestMainStartsEverything(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"\tgo tidy(tests, &c, keeping)\n", "\t\tgo c.Homes.run(keeping)\n", "srv, guarded := serving(public, handler, c)\n", "srv.Serve(guarded)"} {
		if !strings.Contains(string(b), want) {
			t.Errorf("main.go lacks %q", want)
		}
	}
}

func TestANameThatCouldNeverShow(t *testing.T) {
	o := newOwner(t)
	none := ""
	o.l.older.Store(&none)
	name := func(address, name string) (int, string) {
		w := o.ask("POST", "/names", url.Values{"address": {address}, "name": {name}}.Encode())
		return w.Code, w.Body.String()
	}
	o.n.setName("203.0.113.9", "Old")
	for _, x := range []struct{ form, address, name, want string }{
		{"short", "203.0.113.7", "Office", "203.0.113.0/24"},
		{"short", " 2001:db8:1:2::3 ", "Office", "2001:db8:1::/48"},
		{"short", "203.0.113.0/24", "Office", ""},
		{"short", "203.0.0.0/16", "Town", ""},
		{"short", "nonsense", "Office", "an address or a range"},
		{"none", "203.0.114.0/24", "Office", "keeps no addresses"},
		{"short", "203.0.113.9", "", ""}, // deleting stays possible
		{"full", "203.0.113.7", "Office", ""},
	} {
		o.l.form = x.form
		code, body := name(x.address, x.name)
		if want := map[bool]int{true: http.StatusSeeOther, false: http.StatusBadRequest}[x.want == ""]; code != want || !strings.Contains(body, x.want) {
			t.Errorf("%+v: %d %s", x, code, body)
		}
	}
	// Older records may still have the whole address, and then the name shows with those.
	day := today(0)
	o.l.form = "short"
	o.l.older.Store(&day)
	if code, _ := name("203.0.113.8", "Ann"); code != http.StatusSeeOther {
		t.Errorf("with older records: %d", code)
	}
}

func TestDamagedNamesCanBeRescued(t *testing.T) {
	for _, x := range []struct{ old, days, kept int }{{40, 30, 7}, {40, 3, 7}, {0, 30, 30}, {28, 30, 7}} {
		logged, dir := listened(t), t.TempDir()
		path := filepath.Join(dir, namesFile)
		os.WriteFile(path, []byte(`{"address 203.0.113.7/32":{"text":"Off`), 0o600)
		written := time.Now().AddDate(0, 0, -x.old)
		os.Chtimes(path, written, written)
		var c Config
		for range 2 { // another start doesn't begin that anew
			c = Config{Operator: "Ann", Contact: "a@example.com"}
			if err := c.openData(dir, x.days, 500, "full", 0, "", ""); err != nil {
				t.Fatal(err)
			}
			defer c.Log.close(time.Second)
		}
		there := func(days int, d time.Duration) bool {
			c.sweepData(time.Now().UTC().AddDate(0, 0, days).Add(d))
			_, err := os.Stat(path + ".damaged")
			return err == nil
		}
		if !there(0, 0) || !there(x.kept, -time.Hour) {
			t.Errorf("%+v: gone too soon", x)
		}
		if there(x.kept, time.Hour) {
			t.Errorf("%+v: still there", x)
		}
		if day := time.Now().UTC().AddDate(0, 0, x.kept).Format(time.DateOnly); strings.Count(logged.String(), "It is deleted on "+day) != 1 {
			t.Errorf("%+v: the owner isn't told once of %s: %s", x, day, logged)
		}
	}
}

// used is what the limits and the page see of a test.
func (c client) used(test string) (all, data, sockets any) {
	c.reg.mu.Lock()
	defer c.reg.mu.Unlock()
	t := c.reg.tests[strings.TrimPrefix(test, "/api/test/")]
	return c.reg.today(time.Now()), t.received.Load(), t.sockets.Load()
}

func TestTinyFramesCountWithTheirHeads(t *testing.T) {
	c := serve(t, Config{Limits: Limits{VisitorBytes: 1e6}}, nil)
	test := c.begin()
	conn, r := c.dial(test + "/socket/upload")
	pair := append(masked(opBinary, []byte("a")), masked(opBinary, nil)...)
	const pairs = 20000
	sent := append(bytes.Repeat(pair, pairs), masked(opClose, nil)...)
	go conn.Write(sent)
	io.Copy(io.Discard, r)
	eventually(t, "all of it counts", func() bool { all, _, _ := c.used(test); return all == int64(len(sent)) })
	if all, data, sockets := c.used(test); all != int64(len(sent)) || data != int64(pairs) || sockets != true {
		t.Errorf("limits saw %v of %d bytes, the page %v of %d, sockets %v", all, len(sent), data, pairs, sockets)
	}
	// Alone, it has no company.
	if _, _, body := c.do("GET", test, nil); strings.Contains(body, "crowded") {
		t.Errorf("the page hears %s", body)
	}
	if used := c.reg.used["127.0.0.1"].Load(); used != int64(len(sent)) {
		t.Errorf("the visitor's share lost only %d", used)
	}
}

func TestTinyChunksCountWithTheirHeads(t *testing.T) {
	c := realSite(t, Config{Limits: Limits{VisitorBytes: 1e9}})
	test := c.begin()
	const chunks = 20000
	body := strings.Repeat("1;abcdefghijk\r\nx\r\n", chunks) + "0\r\n\r\n"
	conn := c.raw("POST " + test + "/upload HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n")
	go io.WriteString(conn, body)
	if status := statusOf(conn); status != http.StatusNoContent {
		t.Fatalf("got %d", status)
	}
	all, data, _ := c.used(test)
	if n := all.(int64); n < int64(len(body))-16<<10 || n > int64(len(body))+16<<10 || data != int64(chunks) {
		t.Errorf("limits saw %d of %d bytes, the page %v of %d", n, len(body), data, chunks)
	}
	// An ordinary upload has nothing around it.
	before := c.reg.extra.Load()
	if status := c.status(test+"/upload", make([]byte, 1<<20)); status != http.StatusNoContent || c.reg.extra.Load() != before {
		t.Errorf("%d, %d extra", status, c.reg.extra.Load()-before)
	}
}

// The page opens one without data to see if they work. If they don't, the rest goes without.
func TestATrialSocketIsNoTestOverSockets(t *testing.T) {
	c := serve(t, Config{}, nil)
	for _, x := range []struct {
		path  string
		sends []byte
		want  bool
	}{{"/socket/upload", nil, false}, {"/socket/upload", masked(opBinary, []byte("data")), true}, {"/socket/download", nil, true}} {
		test := c.begin()
		conn, r := c.dial(test + x.path)
		if x.path == "/socket/download" {
			r.ReadByte()
		}
		conn.Write(append(x.sends, masked(opClose, nil)...))
		io.Copy(io.Discard, r)
		c.status(test+"/upload", make([]byte, 1000))
		if _, _, sockets := c.used(test); sockets != x.want {
			t.Errorf("%s with %d bytes: over sockets is %v", x.path, len(x.sends), sockets)
		}
		c.do("DELETE", test, nil)
	}
}

// All that a visitor behind a proxy does on one connection or more must go on as before.
func TestAVisitorBehindAProxyCanDoEverything(t *testing.T) {
	c := realSite(t, Config{TrustProxy: true, Limits: Limits{MaxTests: 10, PerHour: 30}})
	from := []string{"X-Forwarded-For", "203.0.113.7"}
	_, _, body := c.do("POST", "/api/test", nil, from...)
	var made struct{ ID string }
	json.Unmarshal([]byte(body), &made)
	test := "/api/test/" + made.ID
	for range 3 {
		if status, _, got := c.do("GET", test+"/download?bytes=3000000", nil, from...); status != http.StatusOK || len(got) != 3e6 {
			t.Errorf("download: %d with %d bytes", status, len(got))
		}
		if status, _, _ := c.do("POST", test+"/upload", bytes.NewReader(make([]byte, 3e6)), from...); status != http.StatusNoContent {
			t.Errorf("upload: %d", status)
		}
	}
	socket := func(path string) (net.Conn, *bufio.Reader) {
		conn := c.raw("GET " + path + " HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 203.0.113.7\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n")
		conn.SetDeadline(time.Now().Add(5 * time.Second))
		r := bufio.NewReader(conn)
		if res, err := http.ReadResponse(r, nil); err != nil || res.StatusCode != http.StatusSwitchingProtocols {
			t.Fatalf("%s: %v %v", path, res, err)
		}
		return conn, r
	}
	conn, r := socket(test + "/socket/upload")
	conn.Write(append(masked(opBinary, make([]byte, 1e6)), masked(opClose, nil)...))
	if b, _ := io.ReadAll(r); !bytes.Equal(b, frameHeader(opClose, 0)) {
		t.Errorf("the upload's goodbye: %x", b)
	}
	if _, data, _ := c.used(test); data != int64(1e7) {
		t.Errorf("%v bytes arrived", data)
	}
	conn, r = socket(test + "/socket/download")
	if _, err := io.ReadFull(r, make([]byte, 1e6)); err != nil {
		t.Errorf("the download: %v", err)
	}
	conn.Close()
	conn, r = socket("/api/monitor")
	for range 5 {
		conn.Write(masked(opBinary, []byte{0}))
		got := make([]byte, 3)
		if _, err := io.ReadFull(r, got); err != nil || got[1] != 1 {
			t.Errorf("the drop monitor: %x %v", got, err)
		}
	}
	if status, _, _ := c.do("DELETE", test, nil, from...); status != http.StatusNoContent {
		t.Errorf("ending the test: %d", status)
	}
}
