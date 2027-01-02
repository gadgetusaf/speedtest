package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"
)

const srvhandlerRulesEnv = "SRVHANDLER_RULES_MAIN"

// With the variable set, the test binary is the server itself, so that main's
// own rules can be tested from outside.
func init() {
	if os.Getenv(srvhandlerRulesEnv) != "" {
		main()
		os.Exit(0)
	}
}

// srvhandlerRulesWriter records what a handler does to the connection. A
// positive room makes writes fail once that many bytes have been sent.
type srvhandlerRulesWriter struct {
	*httptest.ResponseRecorder
	room        int
	read, write time.Time
}

func (w *srvhandlerRulesWriter) SetReadDeadline(t time.Time) error  { w.read = t; return nil }
func (w *srvhandlerRulesWriter) SetWriteDeadline(t time.Time) error { w.write = t; return nil }

func (w *srvhandlerRulesWriter) Write(b []byte) (int, error) {
	if w.room == 0 {
		return w.ResponseRecorder.Write(b)
	}
	left := w.room - w.Body.Len()
	if len(b) <= left {
		return w.ResponseRecorder.Write(b)
	}
	w.ResponseRecorder.Write(b[:left])
	return left, errors.New("client hung up")
}

type srvhandlerRulesServer struct {
	http.Handler
	reg *registry
}

func srvhandlerRulesNew(c Config) srvhandlerRulesServer {
	h, reg := newHandler(fstest.MapFS{"index.html": {Data: []byte(titleTag)}}, c)
	return srvhandlerRulesServer{h, reg}
}

func (s srvhandlerRulesServer) do(method, path string, body io.Reader, headers ...string) *srvhandlerRulesWriter {
	return s.limited(0, method, path, body, headers...)
}

func (s srvhandlerRulesServer) limited(room int, method, path string, body io.Reader, headers ...string) *srvhandlerRulesWriter {
	r := httptest.NewRequest(method, path, body)
	for i := 0; i < len(headers); i += 2 {
		r.Header.Add(headers[i], headers[i+1])
	}
	w := &srvhandlerRulesWriter{ResponseRecorder: httptest.NewRecorder(), room: room}
	s.ServeHTTP(w, r)
	return w
}

var srvhandlerRulesCreated = regexp.MustCompile(`^\{"id":"([0-9a-f]{32})"\}\n$`)

// begin starts a test and returns its path and state.
func (s srvhandlerRulesServer) begin(t *testing.T) (string, *speedTest) {
	t.Helper()
	w := s.do("POST", "/api/test", nil)
	m := srvhandlerRulesCreated.FindStringSubmatch(w.Body.String())
	if w.Code != 201 || m == nil {
		t.Fatalf("POST /api/test: got %d %q", w.Code, w.Body)
	}
	return "/api/test/" + m[1], s.reg.tests[m[1]]
}

func srvhandlerRulesAnswer(t *testing.T, what string, w *srvhandlerRulesWriter, status int, body string) {
	t.Helper()
	if w.Code != status || w.Body.String() != body {
		t.Errorf("%s: got %d %q, want %d %q", what, w.Code, w.Body, status, body)
	}
}

// srvhandlerRulesLog collects the log until the test ends.
func srvhandlerRulesLog(t *testing.T) *bytes.Buffer {
	var b bytes.Buffer
	old := log.Writer()
	log.SetOutput(&b)
	t.Cleanup(func() { log.SetOutput(old) })
	return &b
}

func TestRules_srvhandlerRulesCreate(t *testing.T) {
	s := srvhandlerRulesNew(Config{})
	w := s.do("POST", "/api/test", nil)
	if !srvhandlerRulesCreated.MatchString(w.Body.String()) || w.Code != 201 {
		t.Errorf("got %d %q, want 201 and a 128-bit id", w.Code, w.Body)
	}
	if got := w.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type %q", got)
	}
	if got, ok := w.Header()["Retry-After"]; ok {
		t.Errorf("a started test says to retry after %q", got)
	}
}

// The status, the header and the body must agree: 503 is about the server, 429
// about the visitor. The fake clock starts at midnight UTC.
func TestRules_srvhandlerRulesRefusals(t *testing.T) {
	for _, tc := range []struct {
		name    string
		limits  Limits
		started int
		moved   int64
		at      time.Duration
		status  int
		retry   string
		body    string
	}{
		{"one visitor's fourth at once", Limits{PerHour: 30}, 3, 0, 0, 429, "30", `{"reason":"client_busy","retryAfter":30}`},
		{"hourly allowance used", Limits{PerHour: 2}, 2, 0, 0, 429, "1800", `{"reason":"hourly","retryAfter":1800}`},
		{"daily data used", Limits{DailyBytes: 1000}, 0, 1000, 6 * time.Hour, 503, "64800", `{"reason":"daily","retryAfter":64800}`},
		{"half a second to midnight", Limits{DailyBytes: 1000}, 0, 1000, 24*time.Hour - time.Second/2, 503, "1", `{"reason":"daily","retryAfter":1}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := srvhandlerRulesNew(Config{Limits: tc.limits})
				for range tc.started {
					s.begin(t)
				}
				time.Sleep(tc.at)
				s.reg.sent.Add(tc.moved)
				w := s.do("POST", "/api/test", nil)
				srvhandlerRulesAnswer(t, tc.name, w, tc.status, tc.body+"\n")
				if got := w.Header().Get("Retry-After"); got != tc.retry {
					t.Errorf("Retry-After %q, want %q", got, tc.retry)
				}
				if got := w.Header().Get("Content-Type"); got != "application/json" {
					t.Errorf("Content-Type %q", got)
				}
			})
		})
	}
}

// Whether X-Forwarded-For separates visitors is the owner's choice.
func TestRules_srvhandlerRulesTrustProxy(t *testing.T) {
	srvhandlerRulesLog(t)
	for _, tc := range []struct {
		trust bool
		want  int
	}{{true, 201}, {false, 429}} {

		s := srvhandlerRulesNew(Config{Limits: Limits{PerHour: 1}, TrustProxy: tc.trust})
		s.do("POST", "/api/test", nil, "X-Forwarded-For", "198.51.100.1")
		if w := s.do("POST", "/api/test", nil, "X-Forwarded-For", "198.51.100.2"); w.Code != tc.want {
			t.Errorf("trust=%v: a second address got %d, want %d", tc.trust, w.Code, tc.want)
		}
	}
}

func TestRules_srvhandlerRulesProxyWarning(t *testing.T) {
	const warning = "warning: requests come through a proxy but -trust-proxy is off, so all visitors may share one hourly limit"
	for _, tc := range []struct {
		name      string
		c         Config
		forwarded string
		want      int
	}{
		{"once, however many visitors", Config{Limits: Limits{PerHour: 30}}, "198.51.100.77", 1},
		{"not when the proxy is trusted", Config{Limits: Limits{PerHour: 30}, TrustProxy: true}, "198.51.100.77", 0},
		{"not without an hourly limit", Config{}, "198.51.100.77", 0},
		{"not without a proxy", Config{Limits: Limits{PerHour: 30}}, "", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logged := srvhandlerRulesLog(t)
			s := srvhandlerRulesNew(tc.c)
			for range 3 {
				s.do("POST", "/api/test", nil, "X-Forwarded-For", tc.forwarded)
			}
			if got := strings.Count(logged.String(), warning); got != tc.want {
				t.Errorf("warned %d times, want %d: %q", got, tc.want, logged)
			}
			if strings.Contains(logged.String(), "198.51.100.77") {
				t.Errorf("the log has a visitor's address: %q", logged)
			}
		})
	}
}

func TestRules_srvhandlerRulesSample(t *testing.T) {
	t.Run("time and bytes of a test alone", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			s := srvhandlerRulesNew(Config{})
			path, _ := s.begin(t)
			time.Sleep(1234567 * time.Microsecond)
			s.do("POST", path+"/upload", strings.NewReader("hello"))
			w := s.do("GET", path, nil)
			srvhandlerRulesAnswer(t, "sample", w, 200, `{"t":1234.567,"bytes":5}`+"\n")
		})
	})
	t.Run("crowded without saying by whom", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			s := srvhandlerRulesNew(Config{})
			path, _ := s.begin(t)
			for range 2 {
				other, _ := s.begin(t)
				s.do("GET", other+"/download?bytes=1000", nil)
			}
			srvhandlerRulesAnswer(t, "sample", s.do("GET", path, nil), 200, `{"t":0,"bytes":0,"crowded":true}`+"\n")
		})
	})
	t.Run("until 90 s and no longer", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			s := srvhandlerRulesNew(Config{})
			path, _ := s.begin(t)
			time.Sleep(90*time.Second - time.Millisecond)
			srvhandlerRulesAnswer(t, "at 89.999 s", s.do("GET", path, nil), 200, `{"t":89999,"bytes":0}`+"\n")
			time.Sleep(time.Millisecond)
			srvhandlerRulesAnswer(t, "at 90 s", s.do("GET", path, nil), 404, "unknown or expired test\n")
		})
	})
}

// Pages get 30 s. Transfers get what is left of their test's 90 s, not 90 s more.
func TestRules_srvhandlerRulesDeadlines(t *testing.T) {
	for _, tc := range []struct {
		name, method, path string
		want               time.Duration // after the test began; the request comes at 10 s
	}{
		{"page", "GET", "/", 40 * time.Second},
		{"download", "GET", "{test}/download?bytes=1", 90 * time.Second},
		{"upload", "POST", "{test}/upload", 90 * time.Second},
		{"download without a test", "GET", "/api/test/none/download?bytes=1", 40 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := srvhandlerRulesNew(Config{})
				path, test := s.begin(t)
				time.Sleep(10 * time.Second)
				w := s.do(tc.method, strings.Replace(tc.path, "{test}", path, 1), nil)
				if r, wr := w.read.Sub(test.start), w.write.Sub(test.start); r != tc.want || wr != tc.want {
					t.Errorf("may read until %v and write until %v, want %v", r, wr, tc.want)
				}
			})
		})
	}
}

func TestRules_srvhandlerRulesDownload(t *testing.T) {
	t.Run("exact sizes", func(t *testing.T) {
		for _, n := range []int{1, 1 << 20, 1<<20 + 1} { // around the size of the random data
			s := srvhandlerRulesNew(Config{})
			path, test := s.begin(t)
			w := s.do("GET", fmt.Sprintf("%s/download?bytes=%d", path, n), nil)
			if w.Code != 200 || w.Body.Len() != n || w.Header().Get("Content-Length") != fmt.Sprint(n) || test.sent.Load() != int64(n) {
				t.Errorf("got %d with %d bytes, Content-Length %s, counted %d; want %d", w.Code, w.Body.Len(), w.Header().Get("Content-Length"), test.sent.Load(), n)
			}
			if got := w.Header().Get("Content-Type"); got != "application/octet-stream" {
				t.Errorf("Content-Type %q", got)
			}
		}
	})
	t.Run("4 GiB and not a byte more", func(t *testing.T) {
		s := srvhandlerRulesNew(Config{})
		path, _ := s.begin(t)
		w := s.limited(1, "GET", path+"/download?bytes=4294967296", nil)
		if got := w.Header().Get("Content-Length"); w.Code != 200 || got != "4294967296" {
			t.Errorf("got %d, Content-Length %q", w.Code, got)
		}
		path, test := s.begin(t)
		w = s.limited(1000, "GET", path+"/download?bytes=4294967297", nil)
		srvhandlerRulesAnswer(t, "bytes=4294967297", w, 400, "bytes must be between 1 and 4294967296\n")
		if test.sent.Load() != 0 {
			t.Errorf("counted %d bytes", test.sent.Load())
		}
	})
	t.Run("cannot be compressed", func(t *testing.T) {
		s := srvhandlerRulesNew(Config{})
		path, _ := s.begin(t)
		data := s.do("GET", path+"/download?bytes=1048576", nil).Body.Bytes()
		var b bytes.Buffer
		z := gzip.NewWriter(&b)
		z.Write(data)
		z.Close()
		if b.Len() < len(data) {
			t.Errorf("%d bytes shrink to %d", len(data), b.Len())
		}
	})
	t.Run("a hang-up counts only what was sent", func(t *testing.T) {
		s := srvhandlerRulesNew(Config{})
		path, test := s.begin(t)
		s.limited(1<<20+500, "GET", path+"/download?bytes=9000000", nil)
		if own, all := test.sent.Load(), s.reg.sent.Load(); own != 1<<20+500 || all != own {
			t.Errorf("counted %d for the test and %d for the server, want %d", own, all, 1<<20+500)
		}
	})
	t.Run("HEAD moves no data", func(t *testing.T) {
		c := serve(t, Config{Limits: Limits{DailyBytes: 1e9}}, nil)
		c.do("HEAD", c.begin()+"/download?bytes=4294967296", nil)
		if got := c.reg.sent.Load(); got != 0 {
			t.Errorf("counted %d bytes", got)
		}
		if status, _, body := c.do("POST", "/api/test", nil); status != 201 {
			t.Errorf("the next visitor got %d %s", status, body)
		}
	})
}

type srvhandlerRulesBroken struct{ data io.Reader }

func (r srvhandlerRulesBroken) Read(b []byte) (int, error) {
	n, err := r.data.Read(b)
	if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}

func TestRules_srvhandlerRulesUploadCutOff(t *testing.T) {
	s := srvhandlerRulesNew(Config{})
	path, test := s.begin(t)
	s.do("POST", path+"/upload", srvhandlerRulesBroken{bytes.NewReader(make([]byte, 300<<10))})
	if own, all := test.received.Load(), s.reg.received.Load(); own != 300<<10 || all != own {
		t.Errorf("counted %d for the test and %d for the server, want %d", own, all, 300<<10)
	}
	if test.transfers != 0 {
		t.Errorf("%d transfers still held", test.transfers)
	}
}

func TestRules_srvhandlerRulesTransferPlaces(t *testing.T) {
	s := srvhandlerRulesNew(Config{})
	path, test := s.begin(t)
	for range maxTransfers - 1 {
		s.reg.transfer(test)
	}
	// Each of these must give the last place back, however it ends.
	for _, end := range []struct {
		name string
		room int
	}{{"finished", 0}, {"hung up", 3}} {
		for i := range 2 {
			if w := s.limited(end.room, "GET", path+"/download?bytes=10", nil); w.Code != 200 {
				t.Fatalf("%s download %d: got %d %q", end.name, i+1, w.Code, w.Body)
			}
		}
	}
	s.reg.transfer(test)
	srvhandlerRulesAnswer(t, "one download more", s.do("GET", path+"/download?bytes=10", nil), 429, "too many transfers in this test\n")
	srvhandlerRulesAnswer(t, "one upload more", s.do("POST", path+"/upload", strings.NewReader("x")), 429, "too many transfers in this test\n")
	if got := test.received.Load(); got != 0 {
		t.Errorf("a refused upload counted %d bytes", got)
	}
	if w := s.do("GET", path, nil); w.Code != 200 { // ping runs beside the transfers
		t.Errorf("ping during six transfers: got %d %q", w.Code, w.Body)
	}
}

func TestRules_srvhandlerRulesDone(t *testing.T) {
	s := srvhandlerRulesNew(Config{})
	path, _ := s.begin(t)
	kept, _ := s.begin(t)
	srvhandlerRulesAnswer(t, "unknown test", s.do("DELETE", "/api/test/none", nil), 204, "")
	srvhandlerRulesAnswer(t, "running test", s.do("DELETE", path, nil), 204, "")
	srvhandlerRulesAnswer(t, "ping after the end", s.do("GET", path, nil), 404, "unknown or expired test\n")
	if w := s.do("GET", kept, nil); w.Code != 200 {
		t.Errorf("another test ended too: %d", w.Code)
	}
}

func TestRules_srvhandlerRulesOtherSites(t *testing.T) {
	for _, tc := range []struct {
		name, method, path string
		headers            []string
		want               int
	}{
		{"own page", "POST", "/api/test", []string{"Sec-Fetch-Site", "same-origin"}, 201},
		{"neighboring subdomain", "POST", "/api/test", []string{"Sec-Fetch-Site", "same-site"}, 403},
		{"older browser, own page", "POST", "/api/test", []string{"Origin", "https://example.com"}, 201},
		{"older browser, other site", "POST", "/api/test", []string{"Origin", "https://evil.example"}, 403},
		{"ending a test", "DELETE", "{test}", []string{"Sec-Fetch-Site", "cross-site"}, 403},
		{"uploading", "POST", "{test}/upload", []string{"Sec-Fetch-Site", "cross-site"}, 403},
		{"moving history", "POST", "/api/move/room/send", []string{"Sec-Fetch-Site", "cross-site"}, 403},
		{"a link to the page", "GET", "/", []string{"Sec-Fetch-Site", "cross-site"}, 200},
	} {

		s := srvhandlerRulesNew(Config{})
		path, test := s.begin(t)
		w := s.do(tc.method, strings.Replace(tc.path, "{test}", path, 1), strings.NewReader("data"), tc.headers...)
		if w.Code != tc.want {
			t.Errorf("%s: %s %s with %v: got %d %q, want %d", tc.name, tc.method, tc.path, tc.headers, w.Code, w.Body, tc.want)
		}
		if len(s.reg.tests) == 0 || test.received.Load() != 0 {
			t.Errorf("%s %s with %v changed the visitor's test", tc.method, tc.path, tc.headers)
		}
	}
}

// Things that change something must not work by following a link.
func TestRules_srvhandlerRulesMethods(t *testing.T) {
	s := srvhandlerRulesNew(Config{})
	path, _ := s.begin(t)
	for _, p := range []string{"/api/test", path + "/upload", "/api/move/room/wait", "/api/move/room/send", "/api/move/room/receive"} {
		if w := s.do("GET", p, nil); w.Code != 404 {
			t.Errorf("GET %s: got %d, want 404", p, w.Code)
		}
	}
	if got := s.reg.started.Load(); got != 1 {
		t.Errorf("%d tests started, want 1", got)
	}
}

func TestRules_srvhandlerRulesHeaders(t *testing.T) {
	s := srvhandlerRulesNew(Config{})
	path, _ := s.begin(t)
	for _, tc := range []struct{ name, method, path, cache string }{
		{"page", "GET", "/", "no-cache"},
		{"ping", "GET", path, "no-store, no-transform"},
		{"download", "GET", path + "/download?bytes=1", "no-store, no-transform"},
		{"error", "GET", "/api/test/none", "no-store, no-transform"},
	} {

		h := s.do(tc.method, tc.path, nil).Header()
		for name, want := range map[string]string{
			"Cache-Control":             tc.cache,
			"Content-Security-Policy":   "default-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
			"X-Content-Type-Options":    "nosniff",
			"Referrer-Policy":           "no-referrer",
			"Strict-Transport-Security": "max-age=31536000",
		} {
			if got := h.Get(name); got != want {
				t.Errorf("%s: %s is %q, want %q", tc.name, name, got, want)
			}
		}
	}
}

func TestRules_srvhandlerRulesHealthz(t *testing.T) {
	s := srvhandlerRulesNew(Config{Limits: Limits{MaxTests: 1}})
	s.begin(t) // a full server is still healthy
	srvhandlerRulesAnswer(t, "/healthz", s.do("GET", "/healthz", nil), 200, "ok\n")
}

func TestRules_srvhandlerRulesDefaultName(t *testing.T) {
	s := srvhandlerRulesNew(Config{})
	srvhandlerRulesAnswer(t, "page without a name set", s.do("GET", "/", nil), 200, "<title>Speed test</title>")
}

// Go's own message would put the visitor's address in the log.
func TestRules_srvhandlerRulesPanic(t *testing.T) {
	logged := srvhandlerRulesLog(t)
	s := srvhandlerRulesNew(Config{})
	s.reg.tests = nil // makes starting a test panic
	func() {
		defer func() {
			if e := recover(); e != http.ErrAbortHandler {
				t.Errorf("passed on %v, want http.ErrAbortHandler", e)
			}
		}()
		s.do("POST", "/api/test", nil, "X-Forwarded-For", "198.51.100.77")
	}()
	if got := logged.String(); !strings.Contains(got, "panic: assignment to entry in nil map\n") || !strings.Contains(got, "limits.go:") {
		t.Errorf("the log doesn't say what failed and where: %q", got)
	}
	for _, address := range []string{"192.0.2.1", "198.51.100.77"} { // httptest's, and the proxy's
		if strings.Contains(logged.String(), address) {
			t.Errorf("the log has the address %s: %q", address, logged)
		}
	}
}

// srvhandlerRulesCommand is the server's program with these options.
func srvhandlerRulesCommand(t *testing.T, args ...string) *exec.Cmd {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, os.Args[0], args...)
	cmd.Env = append(os.Environ(), srvhandlerRulesEnv+"=1", "GORACE=atexit_sleep_ms=0")
	return cmd
}

// Each of these ends before the server listens.
func TestRules_srvhandlerRulesOptions(t *testing.T) {
	t.Parallel()
	healthy := httptest.NewServer(srvhandlerRulesNew(Config{}))
	defer healthy.Close()
	for _, tc := range []struct {
		name string
		args []string
		exit int
		want string // the end of the log
	}{
		{"negative tests at once", []string{"-max-tests=-1"}, 1, "limits can't be negative\n"},
		{"negative tests per hour", []string{"-tests-per-hour=-1"}, 1, "limits can't be negative\n"},
		{"negative daily data", []string{"-daily-gb=-0.5"}, 1, "limits can't be negative\n"},
		{"switch with a space", []string{"-trust-proxy", "false"}, 1, "unexpected argument \"false\"\n"},
		{"bad accent", []string{"-accent=green"}, 1, "-accent must be a hex color such as #0a7d4f\n"},
		{"healthy", []string{"-health=" + healthy.URL + "/healthz"}, 0, ""},
		{"unhealthy", []string{"-health=" + healthy.URL + "/nope"}, 1, healthy.URL + "/nope answered 404 Not Found\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := srvhandlerRulesCommand(t, tc.args...)
			out, _ := cmd.CombinedOutput()
			if got := cmd.ProcessState.ExitCode(); got != tc.exit || !strings.HasSuffix(string(out), tc.want) || tc.want == "" && len(out) > 0 {
				t.Errorf("%v: exit %d with %q, want %d with %q", tc.args, got, out, tc.exit, tc.want)
			}
		})
	}
}

// A server that can't listen says so and ends. Its owner has filled in the
// policy, so it has no reminder to.
func TestRules_srvhandlerRulesAddressInUse(t *testing.T) {
	t.Parallel()
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	cmd := srvhandlerRulesCommand(t, "-addr="+busy.Addr().String(), "-operator=Example Co", "-contact=hello@example.com")
	out, _ := cmd.CombinedOutput()
	if got := cmd.ProcessState.ExitCode(); got != 1 || !strings.HasSuffix(string(out), "address already in use\n") {
		t.Errorf("exit %d with %q", got, out)
	}
	if strings.Contains(string(out), "privacy policy") {
		t.Errorf("reminds an owner who gave both details: %q", out)
	}
}

// The defaults in the README's table.
func TestRules_srvhandlerRulesDefaults(t *testing.T) {
	out, err := srvhandlerRulesCommand(t, "-help").CombinedOutput()
	if err != nil {
		t.Fatalf("-help: %v %s", err, out)
	}
	for name, want := range map[string]string{
		"addr": `(default "127.0.0.1:8080")`, "max-tests": "(default 10)", "tests-per-hour": "(default 30)", "trust-proxy": "(default true)",
		"daily-gb": "", "hide-busy-ping": "", "site-name": `(default "Speed test")`, "accent": "", "metrics-addr": "(default off)",
		"operator": "", "contact": "", "hosting": "", "proxy-logs": "",
	} {
		m := regexp.MustCompile(`(?m)^  -` + name + `\b.*\n(.*)$`).FindSubmatch(out)
		if m == nil {
			t.Errorf("there is no -%s", name)
		} else if got := string(m[1]); !strings.HasSuffix(got, want) || want == "" && strings.Contains(got, "(default") {
			t.Errorf("-%s: %q, want default %q", name, got, want)
		}
	}
}

// srvhandlerRulesOutput is a log that can be read while the server writes it.
type srvhandlerRulesOutput struct {
	mu    sync.Mutex
	b     bytes.Buffer
	ready chan struct{}
	once  sync.Once
}

func (o *srvhandlerRulesOutput) Write(p []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.b.Write(p)
	if bytes.Contains(o.b.Bytes(), []byte("listening on ")) {
		o.once.Do(func() { close(o.ready) })
	}
	return len(p), nil
}

// srvhandlerRulesRun starts the server on free ports. stop ends it as Docker
// would, and returns its log.
func srvhandlerRulesRun(t *testing.T, args ...string) (public, private string, stop func() string) {
	t.Helper()
	var at [2]string
	var held [2]net.Listener
	for i := range at {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		at[i], held[i] = l.Addr().String(), l
	}
	held[0].Close() // only now, so that the two ports differ
	held[1].Close()
	out := &srvhandlerRulesOutput{ready: make(chan struct{})}
	cmd := srvhandlerRulesCommand(t, append([]string{"-addr=" + at[0], "-metrics-addr=" + at[1]}, args...)...)
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	ended := make(chan error, 1)
	go func() { ended <- cmd.Wait() }()
	t.Cleanup(func() { cmd.Process.Kill() })
	select {
	case <-out.ready:
	case err := <-ended:
		t.Fatalf("%v: ended with %v: %s", args, err, &out.b)
	}
	for _, a := range at { // it says so just before it does
		for range 500 {
			c, err := net.Dial("tcp", a)
			if err == nil {
				c.Close()
				break
			}
			time.Sleep(2 * time.Millisecond)
		}
	}
	return "http://" + at[0], "http://" + at[1], func() string {
		t.Helper()
		cmd.Process.Signal(syscall.SIGTERM)
		if err := <-ended; err != nil {
			t.Errorf("%v: after SIGTERM: %v", args, err)
		}
		return out.b.String()
	}
}

func srvhandlerRulesFetch(t *testing.T, client *http.Client, method, url string, headers ...string) (int, string) {
	t.Helper()
	r, _ := http.NewRequest(method, url, nil)
	for i := 0; i < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	res, err := client.Do(r)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

func TestRules_srvhandlerRulesRunning(t *testing.T) {
	t.Parallel()
	client := &http.Client{Transport: &http.Transport{}, Timeout: 10 * time.Second}
	defer client.CloseIdleConnections()

	// The options that compose.yaml passes for this .env. One detail for the policy isn't enough.
	public, private, stop := srvhandlerRulesRun(t, "-daily-gb=1.5", "-max-tests=10", "-tests-per-hour=30", "-trust-proxy=false", "-hide-busy-ping=false", "-site-name=", "-accent=", "-operator=Example Co", "-contact=", "-hosting=", "-proxy-logs=")
	t.Run("status page only on its own address", func(t *testing.T) {
		if status, _ := srvhandlerRulesFetch(t, client, "GET", public+"/metrics"); status != 404 {
			t.Errorf("/metrics on the public address: %d", status)
		}
		if _, body := srvhandlerRulesFetch(t, client, "GET", private+"/metrics"); !strings.Contains(body, "\nspeedtest_bytes_daily_limit 1500000000\n") {
			t.Errorf("-daily-gb=1.5 isn't 1.5 billion bytes in %s", body)
		}
	})
	t.Run("bench page is off", func(t *testing.T) {
		if status, _ := srvhandlerRulesFetch(t, client, "GET", public+"/bench"); status != 404 {
			t.Errorf("/bench: %d", status)
		}
	})
	t.Run("no HTTP/2", func(t *testing.T) {
		p := new(http.Protocols)
		p.SetUnencryptedHTTP2(true)
		h2 := &http.Client{Transport: &http.Transport{Protocols: p}, Timeout: 10 * time.Second}
		defer h2.CloseIdleConnections()
		if res, err := h2.Get(public + "/healthz"); err == nil {
			res.Body.Close()
			t.Errorf("answered over %s", res.Proto)
		}
	})
	t.Run("log", func(t *testing.T) {
		if status, body := srvhandlerRulesFetch(t, client, "POST", public+"/api/test", "X-Forwarded-For", "198.51.100.77"); status != 201 {
			t.Errorf("starting a test: %d %s", status, body)
		}
		client.CloseIdleConnections()
		got := stop()
		for _, want := range []string{
			"limits: 10 tests at once, 30 per visitor per hour, 1.5 GB per day, 0.375 GB of it per visitor (0 = no limit)\n",
			"the privacy policy doesn't say who runs this site: set -operator and -contact before going public\n",
			"listening on " + public + "\n",
			"metrics on " + private + "/metrics\n",
		} {
			if !strings.Contains(got, want) {
				t.Errorf("lacks %q: %s", want, got)
			}
		}
		if !strings.HasSuffix(got, " stopping\n") {
			t.Errorf("an idle server doesn't stop cleanly: %s", got)
		}
		if strings.Contains(got, "198.51.100.77") {
			t.Errorf("has a visitor's address: %s", got)
		}
	})
}
