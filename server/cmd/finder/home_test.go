package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

const testKey = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"

var testPage = map[string][]byte{"/": []byte("<title>home</title>"), "/home.js": []byte("1")}

// atHome is a server for a home of 192.168.1.0/24, whose line test is made up.
func atHomeServer(t *testing.T) *homeServer {
	tt := &tester{dir: t.TempDir(), b: &beside{}, most: 20e9, say: t.Logf, save: func(speedTest) {}, how: func() connection { return connection{byCable, 1000} }, test: func(context.Context, int64) (speedTest, int64, int64, error) {
		return speedTest{Down: 100, Up: 20, Data: 3e6}, 2e6, 1e6, nil
	}}
	h := newHomeServer(testKey, 7575, "https://speed.example", tt, testPage)
	h.nets = &homeNets{look: func() []netip.Prefix {
		return []netip.Prefix{netip.MustParsePrefix("192.168.1.5/24"), netip.MustParsePrefix("127.0.0.1/8")}
	}}
	h.how = func(netip.Addr) connection { return connection{byCable, 1000} }
	h.pace = func() float64 { return 5000 }
	h.vpn = func() bool { return false }
	return h
}

func ask4(h *homeServer, method, path string, change ...func(*http.Request)) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://192.168.1.5:7575"+path, nil)
	r.RemoteAddr = "192.168.1.20:40000"
	for _, c := range change {
		c(r)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func header(name, value string) func(*http.Request) {
	return func(r *http.Request) { r.Header.Add(name, value) }
}

func TestOnlyTheHomeIsAnswered(t *testing.T) {
	h := atHomeServer(t)
	host := func(s string) func(*http.Request) { return func(r *http.Request) { r.Host = s } }
	from := func(s string) func(*http.Request) { return func(r *http.Request) { r.RemoteAddr = s } }
	for name, x := range map[string]struct {
		change func(*http.Request)
		ok     bool
	}{
		"a phone":       {func(*http.Request) {}, true},
		"this computer": {func(r *http.Request) { r.Host, r.RemoteAddr = "127.0.0.1:7575", "127.0.0.1:5" }, true},
		"the page itself": {func(r *http.Request) {
			r.Header.Set("Origin", "http://192.168.1.5:7575")
			r.Header.Set("Sec-Fetch-Site", "same-origin")
		}, true},
		"typed in":                       {header("Sec-Fetch-Site", "none"), true},
		"the internet":                   {from("203.0.113.9:1"), false},
		"another private network":        {from("192.168.2.20:1"), false},
		"another kind of private":        {from("10.0.0.7:1"), false},
		"IPv6":                           {from("[fe80::1]:1"), false},
		"IPv6 at home":                   {from("[fd00::1]:1"), false},
		"nonsense":                       {from("somewhere"), false},
		"a website's name":               {host("evil.example:7575"), false},
		"a name for this computer":       {host("localhost:7575"), false},
		"another port":                   {host("192.168.1.5:80"), false},
		"no port":                        {host("192.168.1.5"), false},
		"another computer's address":     {host("192.168.1.6:7575"), false},
		"no address of its own":          {host("0.0.0.0:7575"), false},
		"IPv4 in IPv6":                   {host("[::ffff:192.168.1.5]:7575"), false},
		"no host":                        {host(""), false},
		"another website":                {header("Origin", "https://evil.example"), false},
		"a hidden website":               {header("Origin", "null"), false},
		"this address with another port": {header("Origin", "http://192.168.1.5:80"), false},
		"two origins": {func(r *http.Request) {
			r.Header["Origin"] = []string{"http://192.168.1.5:7575", "https://evil.example"}
		}, false},
		"a request across sites": {header("Sec-Fetch-Site", "cross-site"), false},
		"a neighbor site":        {header("Sec-Fetch-Site", "same-site"), false},
		"through a proxy":        {header("X-Forwarded-For", "192.168.1.20"), false},
		"through another proxy":  {header("Via", "1.1 x"), false},
	} {
		for _, path := range []string{"/", "/" + testKey + "/api/home"} {
			w := ask4(h, "GET", path, x.change)
			if (w.Code == 200) != x.ok || !x.ok && w.Code != 403 {
				t.Errorf("%s, %.5s: %d %s", name, path, w.Code, w.Body)
			}
			head := w.Header()
			if head.Get("Access-Control-Allow-Origin") != "" || !strings.Contains(head.Get("Content-Security-Policy"), "frame-ancestors 'none'") ||
				head.Get("Referrer-Policy") != "no-referrer" || head.Get("Cross-Origin-Resource-Policy") != "same-origin" || head.Get("X-Content-Type-Options") != "nosniff" {
				t.Errorf("%s: %v", name, head)
			}
		}
		if w := ask4(h, "POST", "/"+testKey+"/api/test", x.change); (w.Code == 201) != x.ok {
			t.Errorf("%s: %d for a test", name, w.Code)
		} else if x.ok {
			h.mu.Lock()
			h.finish(h.cur)
			h.mu.Unlock()
		}
	}
}

func TestTheKeyIsNeeded(t *testing.T) {
	h := atHomeServer(t)
	for _, key := range []string{"x", testKey[:25], testKey + "A", strings.ToLower(testKey), "%20", strings.Repeat("A", 5000)} {
		for _, x := range []string{"GET home", "POST test", "GET test/1", "DELETE test/1", "GET test/1/download?bytes=9", "POST test/1/upload", "POST test/1/result", "POST line", "GET line/1", "DELETE line/1"} {
			method, path, _ := strings.Cut(x, " ")
			if w := ask4(h, method, "/"+key+"/api/"+path); w.Code != 403 {
				t.Errorf("%s with %.30s: %d", x, key, w.Code)
			}
		}
	}
	for _, path := range []string{"/api/test", "//api/test", "/home/index.html", "/index.html", "/.gitkeep", "/../main.go", "/" + testKey, "/" + testKey + "/", "/" + testKey + "/api/other"} {
		if w := ask4(h, "GET", path); w.Code == 200 || strings.Contains(w.Body.String(), "package") {
			t.Errorf("%s: %d", path, w.Code)
		}
	}
	if w := ask4(h, "HEAD", "/"+testKey+"/api/home"); w.Code != 405 {
		t.Error(w.Code)
	}
	if w := ask4(h, "GET", "/home.js"); w.Code != 200 || w.Header().Get("Content-Type") != "text/javascript; charset=utf-8" {
		t.Error(w.Code, w.Header())
	}
	if h.cur != nil || h.line != nil {
		t.Error("something began")
	}
}

func TestWhatThePageIsTold(t *testing.T) {
	h := atHomeServer(t)
	var a homeAbout
	json.Unmarshal(ask4(h, "GET", "/"+testKey+"/api/home").Body.Bytes(), &a)
	if want := (homeAbout{Site: "https://speed.example", connection: connection{byCable, 1000}, Pace: 5000}); a != want {
		t.Errorf("%+v", a)
	}
	json.Unmarshal(ask4(h, "GET", "/"+testKey+"/api/home", func(r *http.Request) { r.RemoteAddr = "192.168.1.5:9" }).Body.Bytes(), &a)
	if !a.Same {
		t.Error("it is this computer itself")
	}
	for in, want := range map[string]string{"https://me:secret@speed.example:8443/healthz?x=1": "https://speed.example:8443", "": "", "ftp://x": "", "http://[::1]:80/": "http://[::1]",
		"https://Speed.Example.com": "https://speed.example.com", "https://x:443": "https://x", "http://192.168.1.9:80/a": "http://192.168.1.9", "https://x:80": "https://x:80", "https://x:": "https://x",
		"http://x:443": "http://x:443", "http://[FD00::1]:8080": "http://[fd00::1]:8080", "https://bücher.example": "https://bücher.example"} {
		if got := homeSite(in); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
}

func refusalOf(w *httptest.ResponseRecorder) homeRefusal {
	var no homeRefusal
	json.Unmarshal(w.Body.Bytes(), &no)
	return no
}

func TestOneTestAtATime(t *testing.T) {
	h := atHomeServer(t)
	now := time.Now()
	id, no := h.begin(now)
	if no != nil || id == "" {
		t.Fatal(no)
	}
	if !h.t.b.ours.during(clock(), clock()) {
		t.Error("the watcher doesn't know")
	}
	for range 3 {
		if w := ask4(h, "POST", "/"+testKey+"/api/test"); w.Code != 429 || refusalOf(w).Reason != "busy" || w.Header().Get("Retry-After") == "" {
			t.Error(w.Code, w.Body)
		}
	}
	if _, no := h.beginLine(now); no == nil || no.Reason != "busy" {
		t.Error("the line at the same time", no)
	}
	h.t.tick(t.Context(), clock())
	if h.t.begun {
		t.Error("the finder's own test didn't wait")
	}
	if w := ask4(h, "GET", "/"+testKey+"/api/test/other"); w.Code != 404 {
		t.Error(w.Code)
	}
	if w := ask4(h, "POST", "/"+testKey+"/api/test/"+id+"/result"); w.Code != 204 {
		t.Error(w.Code)
	}
	if w := ask4(h, "GET", "/"+testKey+"/api/test/"+id); w.Code != 404 {
		t.Error("it goes on", w.Code)
	}
	if h.t.b.ours.during(clock().Add(4*time.Second), clock().Add(5*time.Second)) {
		t.Error("the watcher thinks it goes on")
	}
	// While the finder tests by itself, a phone waits.
	h.t.b.turn.Lock()
	if w := ask4(h, "POST", "/"+testKey+"/api/test"); refusalOf(w).Reason != "testing" {
		t.Error(w.Body)
	}
	if w := ask4(h, "POST", "/"+testKey+"/api/line"); refusalOf(w).Reason != "testing" {
		t.Error(w.Body)
	}
	h.t.b.turn.Unlock()
}

func TestATestThatIsLeftEnds(t *testing.T) {
	h := atHomeServer(t)
	now := time.Now()
	h.begin(now)
	h.sweep(now.Add(homeIdle - time.Second))
	if h.cur == nil {
		t.Fatal("too early")
	}
	if h.sweep(now.Add(homeIdle)); h.cur != nil || !h.t.b.turn.TryLock() {
		t.Fatal("a phone that is gone holds the place")
	}
	h.t.b.turn.Unlock()
	// One with open transfers in which nothing moves, and one that goes on for ever.
	for _, moving := range []bool{false, true} {
		h.begin(now)
		c := h.cur
		c.transfers = 1
		h.sweep(now.Add(homeQuiet - time.Second))
		if h.cur == nil {
			t.Fatal("too early")
		}
		if moving {
			c.moved.Store(int64(homeLife - time.Second))
			if h.sweep(now.Add(homeLife - time.Second)); h.cur == nil {
				t.Fatal("too early")
			}
			h.sweep(now.Add(homeLife))
		} else {
			h.sweep(now.Add(homeQuiet + time.Second))
		}
		if h.cur != nil || c.over.Err() == nil {
			t.Errorf("moving %v: it goes on", moving)
		}
	}
	// The watcher stops one if the internet seems to be gone.
	h.begin(now)
	h.t.b.ours.halt()
	if h.sweep(now); h.cur != nil {
		t.Error("it goes on")
	}
}

func TestTestsAnHour(t *testing.T) {
	h := atHomeServer(t)
	now := time.Now()
	for i := range homeHourly {
		if _, no := h.begin(now.Add(time.Duration(i) * time.Minute)); no != nil {
			t.Fatal(i, no)
		}
	}
	later := now.Add(homeHourly * time.Minute)
	if _, no := h.begin(later); no == nil || no.Reason != "hourly" || no.RetryAfter < 20*60-2 || no.RetryAfter > 20*60+2 {
		t.Errorf("%+v", no)
	}
	if _, no := h.begin(now.Add(time.Hour)); no != nil {
		t.Errorf("%+v", no)
	}
}

func (h *homeServer) lineNow(t *testing.T, now time.Time) lineState {
	t.Helper()
	id, no := h.beginLine(now)
	if no != nil {
		t.Fatalf("%+v", no)
	}
	h.jobs.Wait()
	var s lineState
	json.Unmarshal(ask4(h, "GET", "/"+testKey+"/api/line/"+id).Body.Bytes(), &s)
	return s
}

func TestTheLine(t *testing.T) {
	h := atHomeServer(t)
	now := time.Now()
	for range lineHourly {
		if s := h.lineNow(t, now); s != (lineState{State: "done", Down: 100, Up: 20}) {
			t.Fatalf("%+v", s)
		}
	}
	if _, no := h.beginLine(now); no == nil || no.Reason != "hourly" || no.RetryAfter < 3590 {
		t.Errorf("%+v", no)
	}
	// It counts for the month, also after a restart.
	again := &tester{dir: h.t.dir, b: &beside{}}
	again.load()
	if got := again.used(clock()); got != lineHourly*3e6 {
		t.Errorf("counted %d", got)
	}
	if !h.t.b.ours.during(clock(), clock()) {
		t.Error("the watcher and the router's counter don't know about it")
	}
	if w := ask4(h, "GET", "/"+testKey+"/api/line/x"); w.Code != 404 {
		t.Error(w.Code)
	}
}

func TestTheHourGoesOnInANewFinder(t *testing.T) {
	now := time.Now()
	ago := func(d time.Duration, asked bool) speedTest { return speedTest{At: at(now.Add(-d)), Asked: asked} }
	got := lately([]speedTest{ago(2*time.Hour, true), ago(50*time.Minute, true), ago(40*time.Minute, false), ago(time.Minute, true), ago(-time.Hour, true)}, now)
	if len(got) != 2 {
		t.Errorf("%v", got)
	}
}

// Each "finder home" opens a page with a server of its own.
func TestTheLimitsLastOverSeveralOpenings(t *testing.T) {
	first, now := atHomeServer(t), time.Now()
	k := &homeKeeper{port: 7575, site: "https://speed.example", t: first.t}
	for range lineHourly {
		first.lineNow(t, now)
	}
	second := k.server(testKey, testPage)
	if _, no := second.beginLine(now); no == nil || no.Reason != "hourly" {
		t.Errorf("the line: %+v", no)
	}
	if !second.t.b.turn.TryLock() {
		t.Fatal("it holds the place")
	}
	second.t.b.turn.Unlock()
	if _, no := second.beginLine(now.Add(time.Hour)); no != nil {
		t.Errorf("an hour later: %+v", no)
	}
	second.jobs.Wait()

	for range homeHourly {
		second.t.phones = append(second.t.phones, now)
	}
	third := k.server(testKey, testPage)
	if _, no := third.begin(now); no == nil || no.Reason != "hourly" {
		t.Errorf("phones: %+v", no)
	}
	if !third.t.b.turn.TryLock() {
		t.Error("it holds the place")
	}
}

// What the router counts during the phone's test doesn't tell what the home does, so what was
// known just before is what the line's test goes by.
func TestTheHomeWasBusyBeforeThePhone(t *testing.T) {
	for _, c := range []struct {
		name          string
		mbps          float64       // in use before the phone's test, of 200
		wait          time.Duration // from its end to the line's
		after         float64       // in use in that time; the counter is silent if negative
		busy, unknown bool
	}{
		{name: "busy", mbps: 100, after: -1, busy: true},
		{name: "quiet", mbps: 1, after: -1},
		{name: "busy a while ago", mbps: 100, wait: 2 * time.Minute, after: -1},
		{name: "not known before", mbps: 100, after: -1, unknown: true},
		{name: "busy, then quiet", mbps: 100, wait: 45 * time.Second, after: 1},
		{name: "quiet, then busy", mbps: 1, wait: 45 * time.Second, after: 100, busy: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h := atHomeServer(t)
				h.t.b.past.add(speedTest{At: at(clock()), Down: 200, Up: 200, Counter: "ok"})
				m := &meter{b: h.t.b}
				h.t.b.meter = m
				n := uint64(1)
				pass := func(long time.Duration, mbps float64) {
					for range long / pollEvery {
						time.Sleep(pollEvery)
						if n += uint64(max(mbps, 0) * 125_000 * pollEvery.Seconds()); mbps >= 0 {
							m.take(reading{at: clock(), down: n, up: n, wide: true})
						}
					}
				}
				if !c.unknown {
					pass(time.Minute, c.mbps)
				}
				id, no := h.begin(time.Now())
				if no != nil {
					t.Fatal(no)
				}
				for range 7 { // 28 seconds
					time.Sleep(4 * time.Second)
					ask4(h, "GET", "/"+testKey+"/api/test/"+id)
				}
				if w := ask4(h, "DELETE", "/"+testKey+"/api/test/"+id); w.Code != 204 {
					t.Fatal(w.Code)
				}
				if c.after < 0 {
					time.Sleep(c.wait)
				} else {
					pass(c.wait, c.after)
				}
				if s := h.lineNow(t, time.Now()); s.State != "done" || s.Busy != c.busy {
					t.Errorf("%+v, want busy %t", s, c.busy)
				}
			})
		})
	}
}

func TestTheLineIsRefused(t *testing.T) {
	now := time.Now()
	h := atHomeServer(t)
	h.t.most = 3e6 // enough for one
	if s := h.lineNow(t, now); s.State != "done" {
		t.Fatalf("%+v", s)
	}
	if _, no := h.beginLine(now); no == nil || no.Reason != "monthly" || no.Text != "3 MB of 3 MB" {
		t.Errorf("%+v", no)
	}
	if !h.t.b.turn.TryLock() {
		t.Error("it holds the place")
	}

	h = atHomeServer(t)
	h.site = ""
	if _, no := h.beginLine(now); no == nil || no.Reason != "nosite" {
		t.Errorf("%+v", no)
	}

	h = atHomeServer(t)
	h.t.test = func(context.Context, int64) (speedTest, int64, int64, error) {
		return speedTest{}, 0, 0, refusedTest{"busy", time.Minute}
	}
	if s := h.lineNow(t, now); s.State != "failed" || s.Text != "the site is busy with other tests" {
		t.Errorf("%+v", s)
	}

	// Without a place to keep the count there is no test, as the limit wouldn't hold.
	h = atHomeServer(t)
	h.t.dir = filepath.Join(h.t.dir, "none")
	h.t.test = func(context.Context, int64) (speedTest, int64, int64, error) {
		t.Error("it tested")
		return speedTest{}, 0, 0, nil
	}
	if s := h.lineNow(t, now); s.State != "failed" || s.Text != errNoCount.Error() {
		t.Errorf("%+v", s)
	}
}

func TestTheLineIsStopped(t *testing.T) {
	h := atHomeServer(t)
	h.t.test = func(ctx context.Context, _ int64) (speedTest, int64, int64, error) {
		<-ctx.Done()
		return speedTest{}, 5e6, 0, errStopped
	}
	stop := map[string]func(id string){
		errStopped.Error():                    func(id string) { ask4(h, "DELETE", "/"+testKey+"/api/line/"+id) },
		"the internet didn't answer any more": func(string) { h.t.b.ours.halt() },
	}
	for want, end := range stop {
		id, no := h.beginLine(time.Now())
		if no != nil {
			t.Fatal(no)
		}
		runs := func() bool { // `during` also covers the last one
			o := &h.t.b.ours
			o.mu.Lock()
			defer o.mu.Unlock()
			return o.stop != nil
		}
		for !runs() {
			time.Sleep(time.Millisecond)
		}
		end(id)
		h.jobs.Wait()
		if h.line.State != "failed" || h.line.Text != want {
			t.Errorf("%+v, want %s", h.line.lineState, want)
		}
	}
	if got := h.t.used(clock()); got != 10e6 {
		t.Errorf("counted %d", got)
	}
}

func TestTimeIsUp(t *testing.T) {
	h := atHomeServer(t)
	now := time.Now()
	h.until = now.Add(homeOpen)
	if _, no := h.begin(h.until.Add(-time.Second)); no != nil {
		t.Fatal(no)
	}
	end := h.until.Add(time.Second)
	h.cur.seen = end
	if !h.sweep(end) || h.cur == nil {
		t.Fatal("it cut off a test")
	}
	if _, no := h.begin(end); no == nil || no.Reason != "closed" {
		t.Errorf("%+v", no)
	}
	h.mu.Lock()
	h.finish(h.cur)
	h.last = end
	h.mu.Unlock()
	// The line belongs to the test that just ended.
	if !h.sweep(end.Add(5 * time.Second)) {
		t.Fatal("closed before the line")
	}
	if s := h.lineNow(t, end.Add(5*time.Second)); s.State != "done" {
		t.Errorf("%+v", s)
	}
	h.last = end
	if h.sweep(end.Add(homeFollow)) {
		t.Error("it stays open")
	}
	if _, no := h.beginLine(end.Add(homeFollow)); no == nil || no.Reason != "closed" {
		t.Errorf("%+v", no)
	}
	if h.last = end.Add(homeLate); h.sweep(end.Add(homeLate)) {
		t.Error("it can be held open for ever")
	}
}

// reach opens a real server on loopback and gives its address with the key.
func reach(t *testing.T, h *homeServer, until time.Time) (base string, closed chan struct{}) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	h.port = uint16(ln.Addr().(*net.TCPAddr).Port)
	ctx, stop := context.WithCancel(t.Context())
	closed = make(chan struct{})
	go func() { defer close(closed); h.serve(ctx, ln, until) }()
	t.Cleanup(func() { stop(); <-closed })
	return "http://" + ln.Addr().String() + "/" + h.key, closed
}

// The finder's own client does what the page's engine does, so it can try the routes.
func TestARealTest(t *testing.T) {
	h := atHomeServer(t)
	base, _ := reach(t, h, time.Time{})
	s := &siteTest{pings: newClient(nil), data: newClient(nil), block: make([]byte, 1<<20)}
	defer s.pings.CloseIdleConnections()
	defer s.data.CloseIdleConnections()
	var err error
	if s.url, err = s.begin(t.Context(), base); err != nil {
		t.Fatal(err)
	}
	short, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	wg.Go(func() { s.fetch(short, make([]byte, 64<<10)) })
	for s.down.Load() == 0 && short.Err() == nil {
		time.Sleep(time.Millisecond)
	}
	cancel()
	wg.Wait()
	if s.down.Load() == 0 {
		t.Error("nothing arrived")
	}
	if status, err := s.push(t.Context(), 4<<20); err != nil || status != 204 {
		t.Error(status, err)
	}
	if _, got, err := s.ask(t.Context(), stalled); err != nil || got.Bytes != 4<<20 || got.T <= 0 {
		t.Errorf("%+v %v", got, err)
	}
	if status, _ := s.push(t.Context(), homePiece+1); status == 204 {
		t.Error("it took a huge piece")
	}
	for _, n := range []string{"", "0", "-1", "x", "1073741825", "99999999999999999999"} {
		res, err := http.Get(s.url + "/download?bytes=" + n)
		if err != nil || res.StatusCode != 400 {
			t.Error(n, err)
			continue
		}
		res.Body.Close()
	}
	s.end("")
	if _, _, err := s.ask(t.Context(), stalled); !errors.As(err, new(statusError)) {
		t.Error("it goes on", err)
	}
}

func TestTransfersEndWithTheirTest(t *testing.T) {
	h := atHomeServer(t)
	base, _ := reach(t, h, time.Time{})
	id, _ := h.begin(time.Now())
	var open []io.Closer
	defer func() {
		for _, c := range open {
			c.Close()
		}
	}()
	client := newClient(nil)
	var last *http.Response
	for i := range homeTransfers + 1 {
		res, err := client.Get(fmt.Sprintf("%s/api/test/%s/download?bytes=%d", base, id, piece))
		if err != nil {
			t.Fatal(err)
		}
		open = append(open, res.Body)
		if want := 200; i == homeTransfers {
			want = 429
			if res.StatusCode != want {
				t.Errorf("%d transfers", i+1)
			}
		} else if last = res; res.StatusCode != want {
			t.Fatal(i, res.StatusCode)
		}
	}
	h.mu.Lock()
	h.finish(h.cur)
	h.mu.Unlock()
	done := make(chan error, 1)
	go func() { _, err := io.Copy(io.Discard, last.Body); done <- err }()
	select {
	case err := <-done:
		if err == nil {
			t.Error("it sent everything")
		}
	case <-time.After(5 * time.Second):
		t.Error("it goes on")
	}
}

func TestSlowAndHugeRequests(t *testing.T) {
	h := atHomeServer(t)
	base, _ := reach(t, h, time.Time{})
	where := strings.TrimPrefix(strings.TrimSuffix(base, "/"+testKey), "http://")
	open := func(text string) net.Conn {
		c, err := net.Dial("tcp4", where)
		if err != nil {
			t.Fatal(err)
		}
		io.WriteString(c, text)
		c.SetReadDeadline(time.Now().Add(8 * time.Second))
		return c
	}
	slow := open("GET / HTTP/1.1\r\nHost: " + where + "\r\nX-Slow: ")
	defer slow.Close()
	huge := open("GET / HTTP/1.1\r\nHost: " + where + "\r\nX-Huge: " + strings.Repeat("a", 64<<10) + "\r\n\r\n")
	defer huge.Close()
	if res, err := http.ReadResponse(bufio.NewReader(huge), nil); err == nil && res.StatusCode != 431 {
		t.Error(res.StatusCode)
	}
	proxy := open("GET http://example.com/ HTTP/1.1\r\nHost: " + where + "\r\n\r\n")
	defer proxy.Close()
	if res, err := http.ReadResponse(bufio.NewReader(proxy), nil); err != nil || res.StatusCode != 403 {
		t.Error("it may be used as a proxy", err)
	}
	tunnel := open("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
	defer tunnel.Close()
	if res, err := http.ReadResponse(bufio.NewReader(tunnel), nil); err != nil || res.StatusCode != 403 {
		t.Error("it may be used as a tunnel", err)
	}
	begun := time.Now()
	io.Copy(io.Discard, slow)
	if took := time.Since(begun); took > 7*time.Second {
		t.Errorf("a slow request may take %s", took)
	}
}

func TestConnections(t *testing.T) {
	// Nobody from outside gets a single byte.
	h := atHomeServer(t)
	h.nets.look = func() []netip.Prefix { return []netip.Prefix{netip.MustParsePrefix("192.168.1.5/24")} }
	base, _ := reach(t, h, time.Time{})
	where := strings.TrimPrefix(strings.TrimSuffix(base, "/"+testKey), "http://")
	c, err := net.Dial("tcp4", where)
	if err != nil {
		t.Fatal(err)
	}
	io.WriteString(c, "GET / HTTP/1.1\r\nHost: "+where+"\r\n\r\n")
	if b, _ := io.ReadAll(c); len(b) > 0 {
		t.Errorf("%q", b)
	}
	c.Close()

	l := &homeListener{}
	a, b := netip.MustParseAddr("192.168.1.7"), netip.MustParseAddr("192.168.1.8")
	for range homeConnsEach {
		if !l.take(a) {
			t.Fatal("too few")
		}
	}
	if l.take(a) || !l.take(b) {
		t.Error("one may take all, or keeps out others")
	}
	l.free(a)
	if !l.take(a) {
		t.Error("a place isn't given back")
	}
	for i := range 100 {
		l.take(netip.AddrFrom4([4]byte{192, 168, 1, byte(i + 100)}))
	}
	if l.all != homeConns {
		t.Error(l.all)
	}
}

func TestItClosesOnTime(t *testing.T) {
	h := atHomeServer(t)
	base, closed := reach(t, h, time.Now().Add(700*time.Millisecond))
	id, no := h.begin(time.Now())
	if no != nil {
		t.Fatal(no)
	}
	time.Sleep(1200 * time.Millisecond)
	if res, err := http.Get(base + "/api/test/" + id); err != nil || res.StatusCode != 200 {
		t.Error("a test was cut off", err)
	}
	res, err := http.Post(base+"/api/test", "", nil)
	if b, _ := io.ReadAll(res.Body); err != nil || !strings.Contains(string(b), `"closed"`) {
		t.Errorf("%s", b)
	}
	req, _ := http.NewRequest("DELETE", base+"/api/test/"+id, nil)
	http.DefaultClient.Do(req)
	h.mu.Lock()
	h.last = time.Now().Add(-homeFollow)
	h.mu.Unlock()
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("it stays open")
	}
	if _, err := net.DialTimeout("tcp4", base[7:strings.LastIndex(base, "/")], time.Second); err == nil {
		t.Error("the port is still open")
	}
}

func TestTheOwnPace(t *testing.T) {
	if v := loopSpeed(60 * time.Millisecond); v < 10 {
		t.Errorf("%.0f Mbps", v)
	}
	h := atHomeServer(t)
	var asked atomic.Int32
	h.pace = func() float64 { asked.Add(1); return 123 }
	h.t.b.turn.Lock()
	if h.speed() != 0 {
		t.Error("it measured during a test")
	}
	h.t.b.turn.Unlock()
	if h.speed() != 123 || h.speed() != 123 || asked.Load() != 1 {
		t.Error(asked.Load())
	}
}

func TestHomeAddress(t *testing.T) {
	list := []netip.Prefix{netip.MustParsePrefix("127.0.0.1/8"), netip.MustParsePrefix("169.254.3.4/16"), netip.MustParsePrefix("172.17.0.1/16"), netip.MustParsePrefix("192.168.1.5/24")}
	for router, want := range map[string]string{"192.168.1.1": "192.168.1.5/24", "10.0.0.1": "172.17.0.1/16"} {
		if p, ok := homeAddress(list, netip.MustParseAddr(router)); !ok || p.String() != want {
			t.Error(router, p)
		}
	}
	if _, ok := homeAddress(list[:2], netip.Addr{}); ok {
		t.Error("that is no address for a phone")
	}
	if s := homeWall("linux", list[3], 7575); !strings.HasSuffix(s, "sudo ufw allow from 192.168.1.0/24 to any port 7575 proto tcp") {
		t.Error(s)
	}
}

// livingFinder is one that runs all the time, with its folder and what it says.
type livingFinder struct {
	k    *homeKeeper
	mu   sync.Mutex
	said strings.Builder
	stop func()
}

func live(t *testing.T, dir string, port int, always bool) *livingFinder {
	t.Helper()
	unlock, err := lock(filepath.Join(dir, "lock"))
	if err != nil {
		t.Fatal(err)
	}
	f := &livingFinder{}
	f.k = &homeKeeper{
		dir: dir, always: always, port: port, site: "https://speed.example", t: &tester{dir: dir, b: &beside{}}, listen: listenHome,
		files: func() (map[string][]byte, error) { return testPage, nil },
		say: func(format string, a ...any) {
			f.mu.Lock()
			defer f.mu.Unlock()
			fmt.Fprintf(&f.said, format+"\n", a...)
		},
		adjust: func(h *homeServer) { h.pace, h.vpn = func() float64 { return 0 }, func() bool { return false } },
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); f.k.run(ctx) }()
	f.stop = sync.OnceFunc(func() { cancel(); <-done; unlock() })
	t.Cleanup(f.stop)
	return f
}

func freePort(t *testing.T) int {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

var shownLink = regexp.MustCompile(`http://127\.0\.0\.1:(\d+)/#([A-Z2-7]{26})`)

func command4(dir string, port int, out io.Writer) homeCommand {
	return homeCommand{
		dir: dir, port: port, out: out, open: homeOpen, files: func() (map[string][]byte, error) { return testPage, nil },
		address: func() (netip.Prefix, bool) { return netip.MustParsePrefix("127.0.0.1/8"), true },
	}
}

// link asks the finder that runs for its link, and says if it works.
func link(t *testing.T, dir string, port int) (key string, works func() bool) {
	t.Helper()
	var out bytes.Buffer
	if err := command4(dir, port, &out).run(t.Context()); err != nil {
		t.Fatal(err)
	}
	m := shownLink.FindStringSubmatch(out.String())
	if m == nil || !strings.Contains(out.String(), "█") {
		t.Fatal(out.String())
	}
	return m[2], func() bool {
		res, err := http.Get("http://127.0.0.1:" + m[1] + "/" + m[2] + "/api/home")
		if err != nil {
			return false
		}
		res.Body.Close()
		return res.StatusCode == 200
	}
}

func TestARunningFinderOpensIt(t *testing.T) {
	dir, port := t.TempDir(), freePort(t)
	f := live(t, dir, port, false)
	if _, err := os.Stat(filepath.Join(dir, homeName)); err == nil {
		t.Error("open without being asked")
	}
	first, works := link(t, dir, port)
	if !works() {
		t.Fatal("the link doesn't work")
	}
	second, works2 := link(t, dir, port)
	if first == second || works() || !works2() {
		t.Error("the second time needs a new key, and ends the first")
	}
	if info, err := os.Stat(filepath.Join(dir, homeName)); err != nil || info.Mode().Perm()&0o077 != 0 && os.PathSeparator == '/' {
		t.Error("others can read the key", err)
	}
	f.stop()
	if works2() || loadHome(dir).Key != "" {
		t.Error("open after the end")
	}
	if s := f.said.String(); strings.Contains(s, first) || strings.Contains(s, second) || !strings.Contains(s, "open for 15 minutes") {
		t.Error(s)
	}
}

func TestItStaysOpen(t *testing.T) {
	dir, port := t.TempDir(), freePort(t)
	f := live(t, dir, port, true)
	for loadHome(dir).Port == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	first, works := link(t, dir, port)
	if !works() {
		t.Fatal("the link doesn't work")
	}
	f.stop()
	if works() || loadHome(dir).Port != 0 {
		t.Error("open after the end")
	}
	if strings.Contains(f.said.String(), first) {
		t.Error("the key is in the log")
	}
	// The same link after a restart, and a new one after it was off for a while.
	f = live(t, dir, port, true)
	for loadHome(dir).Port == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	if again, _ := link(t, dir, port); again != first || !works() {
		t.Error("another link after a restart")
	}
	f.stop()
	live(t, dir, port, false).stop()
	if loadHome(dir).Key != "" {
		t.Error("the key is still there")
	}
}

func TestATakenPort(t *testing.T) {
	dir := t.TempDir()
	other, err := net.Listen("tcp4", ":0")
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	port := other.Addr().(*net.TCPAddr).Port
	want := fmt.Sprintf("port %d is taken", port)
	if err := command4(dir, port, io.Discard).run(t.Context()); err == nil || !strings.Contains(err.Error(), want) {
		t.Error(err)
	}
	for _, always := range []bool{false, true} {
		f := live(t, dir, port, always)
		for always && loadHome(dir).Error == "" {
			time.Sleep(5 * time.Millisecond)
		}
		if err := command4(dir, port, io.Discard).run(t.Context()); err == nil || !strings.Contains(err.Error(), want) {
			t.Error(always, err)
		}
		f.stop()
	}
}

func TestHomeAlone(t *testing.T) {
	dir, port := filepath.Join(t.TempDir(), "new"), freePort(t)
	var out bytes.Buffer
	c := command4(dir, port, &out)
	c.open = 300 * time.Millisecond
	if err := c.run(t.Context()); err != nil {
		t.Fatal(err)
	}
	if s := out.String(); !shownLink.MatchString(s) || !strings.Contains(s, "Without -site") || !strings.HasSuffix(s, "Closed. The link doesn't work any more.\n") {
		t.Error(s)
	}
	if running(dir) {
		t.Error("the folder is still locked")
	}
	c.files = func() (map[string][]byte, error) { return nil, errNoPage }
	if err := c.run(t.Context()); !errors.Is(err, errNoPage) {
		t.Error(err)
	}
	c.address = func() (netip.Prefix, bool) { return netip.Prefix{}, false }
	if err := c.run(t.Context()); err == nil {
		t.Error("without a home network")
	}
}

func TestDamagedHomeFiles(t *testing.T) {
	dir := t.TempDir()
	for _, text := range []string{"", "x", "[]", `{"key":"short","port":7575}`, `{"key":"ABCDEFGHIJKLMNOPQRSTUVWXY1","port":7575}`, `{"port":-1}`, `{"port":99999}`} {
		os.WriteFile(filepath.Join(dir, homeName), []byte(text), 0o600)
		if n := loadHome(dir); n != (homeNote{}) {
			t.Errorf("%s: %+v", text, n)
		}
	}
	k := &homeKeeper{dir: dir}
	old, _ := json.Marshal(homeWish{"x", at(clock().Add(-time.Hour))})
	os.WriteFile(filepath.Join(dir, homeAskName), old, 0o600)
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if got := k.wish(ctx); got != "" {
		t.Errorf("an old wish: %q", got)
	}
	if _, err := os.Stat(filepath.Join(dir, homeAskName)); err == nil {
		t.Error("it is still there")
	}
}

func TestHomeOptions(t *testing.T) {
	for _, args := range [][]string{{"home", "-port=80"}, {"home", "-port=70000"}, {"home", "-site=x"}, {"home", "x"}} {
		if err := start(args); err == nil {
			t.Errorf("%q", args)
		}
	}
}

func TestThisBuildsPage(t *testing.T) {
	files, err := homeFiles()
	if err != nil {
		if !errors.Is(err, errNoPage) || !strings.Contains(err.Error(), "This build has no page for this"[1:]) {
			t.Error(err)
		}
		t.Skip("built without the page")
	}
	page := string(files["/"])
	if files["/.gitkeep"] != nil || !strings.Contains(page, "<title>Test at home</title>") {
		t.Error("that isn't the page")
	}
	for _, m := range regexp.MustCompile(`(?:src|href)="([^"]*)"`).FindAllStringSubmatch(page, -1) {
		if files[m[1]] == nil {
			t.Errorf("%s isn't here", m[1])
		}
	}
	if regexp.MustCompile(`<script[^>]*>[^<]|<style|https?://`).MatchString(page) {
		t.Error("the policy forbids that")
	}
}

// A phone that is quick asks for a test while its first look at the finder isn't answered.
func TestAQuickPhone(t *testing.T) {
	h := atHomeServer(t)
	looking := make(chan struct{})
	h.pace = func() float64 { close(looking); time.Sleep(50 * time.Millisecond); return 9 }
	var wg sync.WaitGroup
	wg.Go(func() { ask4(h, "GET", "/"+testKey+"/api/home") })
	<-looking
	if w := ask4(h, "POST", "/"+testKey+"/api/test"); w.Code != 201 {
		t.Error(w.Body)
	}
	wg.Wait()
}

// What a phone asked for is kept with the finder's own tests, marked, and after the phone has
// its result: the router's counter takes a while to show a test.
func TestTheLinesResultIsKept(t *testing.T) {
	h := atHomeServer(t)
	saved := make(chan speedTest, 1)
	h.t.save = func(r speedTest) { saved <- r }
	h.t.b.meter = &meter{b: h.t.b}
	now := clock()
	count := func(at time.Time, n uint64) { h.t.b.meter.take(reading{at: at, down: n, up: n, wide: true}) }
	count(now.Add(-time.Second), 1000)
	id, no := h.beginLine(time.Now())
	if no != nil {
		t.Fatalf("%+v", no)
	}
	var s lineState
	// Two files are saved first, and a busy disk can take long for that.
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); {
		json.Unmarshal(ask4(h, "GET", "/"+testKey+"/api/line/"+id).Body.Bytes(), &s)
		if s.State == "done" {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if s.State != "done" || len(saved) != 0 {
		t.Fatalf("the phone waits: %+v", s)
	}
	if !h.t.b.turn.TryLock() {
		t.Error("the next test waits for the counter")
	} else {
		h.t.b.turn.Unlock()
	}
	ask4(h, "DELETE", "/"+testKey+"/api/line/"+id) // too late to stop anything
	count(clock().Add(3*time.Second), 3e6)
	h.jobs.Wait()
	r := <-saved
	if !r.Asked || r.Low || r.Down != 100 || r.Data != 3e6 || r.At < at(now) || r.Counter != "ok" || r.Port != 1000 {
		t.Errorf("%+v", r)
	}
	if down, up, counted := h.t.b.past.line(clock()); down != 100 || up != 20 || !counted {
		t.Errorf("the line: %v %v %v", down, up, counted)
	}
	// One that failed isn't a result.
	h.t.test = func(context.Context, int64) (speedTest, int64, int64, error) { return speedTest{}, 1, 1, errStalled }
	h.lineNow(t, time.Now())
	if len(saved) != 0 {
		t.Error("kept a failure")
	}
}

// "finder home" on its own keeps them too, for the finder that runs later.
func TestHomeAloneKeepsTests(t *testing.T) {
	dir := t.TempDir()
	for i := range 2 {
		addTest(dir, speedTest{At: at(clock()) + ms(i), Down: 100, Up: 20, Asked: true})
	}
	if r, err := load(dir, time.Now()); err != nil || len(r.Tests) != 2 || !r.Tests[0].Asked {
		t.Errorf("%+v, %v", r.Tests, err)
	}
	_, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	unlock()
	if r, _ := load(dir, time.Now()); r.ID == "" || len(r.Tests) != 2 || !r.Tests[0].Asked {
		t.Errorf("a finder that starts later: %+v", r)
	}
	theirs := filepath.Join(t.TempDir(), "theirs")
	os.WriteFile(theirs, []byte("x"), 0o600)
	dir = t.TempDir()
	if os.Symlink(theirs, filepath.Join(dir, logName)) != nil {
		return // Windows may not allow it
	}
	addTest(dir, speedTest{At: 1, Down: 1, Up: 1})
	if b, _ := os.ReadFile(theirs); string(b) != "x" {
		t.Error("wrote through a link")
	}
}
