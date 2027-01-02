package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"math/big"
	"math/rand"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"
)

const srvhandlerHostileBadSize = "bytes must be between 1 and 4294967296\n"

// srvhandlerHostileWriter is a connection that can break after some bytes, and
// remembers the deadlines it was given.
type srvhandlerHostileWriter struct {
	h           http.Header
	status      int
	room        int // bytes it takes before it breaks; negative for no end
	got         int
	text        []byte // the first part of what it got
	read, write time.Time
}

func (w *srvhandlerHostileWriter) Header() http.Header { return w.h }
func (w *srvhandlerHostileWriter) WriteHeader(s int) {
	if w.status == 0 {
		w.status = s
	}
}
func (w *srvhandlerHostileWriter) Write(b []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	n := len(b)
	if w.room >= 0 {
		n = min(n, w.room-w.got)
	}
	w.got += n
	if len(w.text) < 1000 {
		w.text = append(w.text, b[:min(n, 1000)]...)
	}
	if n < len(b) {
		return n, errors.New("the visitor hung up")
	}
	return n, nil
}
func (w *srvhandlerHostileWriter) SetReadDeadline(t time.Time) error  { w.read = t; return nil }
func (w *srvhandlerHostileWriter) SetWriteDeadline(t time.Time) error { w.write = t; return nil }

type srvhandlerHostileSite struct {
	t   *testing.T
	h   http.Handler
	reg *registry
}

func srvhandlerHostileNew(t *testing.T, c Config) srvhandlerHostileSite {
	h, reg := newHandler(fstest.MapFS{}, c)
	return srvhandlerHostileSite{t, h, reg}
}

// ask makes a request without a network. room is what the visitor's side takes.
func (s srvhandlerHostileSite) ask(room int, method, target string, body io.Reader, headers ...string) *srvhandlerHostileWriter {
	r := httptest.NewRequest(method, target, body)
	for i := 0; i < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	w := &srvhandlerHostileWriter{h: http.Header{}, room: room}
	s.h.ServeHTTP(w, r)
	return w
}

// begin starts a test and returns it with its path.
func (s srvhandlerHostileSite) begin() (string, *speedTest) {
	s.t.Helper()
	id, no := s.reg.begin("192.0.2.1", time.Now())
	if no != nil {
		s.t.Fatalf("can't start a test: %+v", *no)
	}
	return "/api/test/" + id, s.reg.tests[id]
}

func (s srvhandlerHostileSite) want(what string, w *srvhandlerHostileWriter, status int, body string) {
	s.t.Helper()
	if w.status != status || string(w.text) != body {
		s.t.Errorf("%.200s: got %d %q, want %d %q", what, w.status, w.text, status, body)
	}
}

// counted checks the test's and the server's totals, and that nothing is still running.
func (s srvhandlerHostileSite) counted(what string, test *speedTest, sent, received int64) {
	s.t.Helper()
	if a, b := test.sent.Load(), s.reg.sent.Load(); a != sent || b != sent {
		s.t.Errorf("%s: sent counted as %d (test) and %d (server), want %d", what, a, b, sent)
	}
	if a, b := test.received.Load(), s.reg.received.Load(); a != received || b != received {
		s.t.Errorf("%s: received counted as %d (test) and %d (server), want %d", what, a, b, received)
	}
	if test.transfers != 0 {
		s.t.Errorf("%s: %d transfers never ended", what, test.transfers)
	}
}

type srvhandlerHostileBody func([]byte) (int, error)

func (f srvhandlerHostileBody) Read(b []byte) (int, error) { return f(b) }

// srvhandlerHostileLog collects the log during a test.
func srvhandlerHostileLog(t *testing.T) *bytes.Buffer {
	var b bytes.Buffer
	old := log.Writer()
	log.SetOutput(&b)
	t.Cleanup(func() { log.SetOutput(old) })
	return &b
}

func TestHostile_srvhandlerHostileDownloadSize(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ name, query string }{
		{"one more than the most", "bytes=4294967297"},
		{"wraps to 1 in 64 bits", "bytes=18446744073709551617"},
		{"hex", "bytes=0x10"},
		{"exponent", "bytes=1e3"},
		{"number then junk", "bytes=10abc"},
		{"digits of another script", "bytes=%D9%A1%D9%A0"},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := srvhandlerHostileNew(t, Config{})
			path, test := s.begin()
			w := s.ask(-1, "GET", path+"/download?"+c.query, nil)
			s.want(c.query, w, http.StatusBadRequest, srvhandlerHostileBadSize)
			if k := w.h.Get("Content-Type"); k != "text/plain; charset=utf-8" {
				t.Errorf("%s: answered as %q", c.query, k)
			}
			s.counted(c.query, test, 0, 0)
		})
	}

	t.Run("the most there is", func(t *testing.T) {
		s := srvhandlerHostileNew(t, Config{})
		path, test := s.begin()
		w := s.ask(5, "GET", path+"/download?bytes=4294967296", nil)
		if w.status != http.StatusOK || w.h.Get("Content-Length") != "4294967296" {
			t.Errorf("got %d, Content-Length %q", w.status, w.h.Get("Content-Length"))
		}
		s.counted("4 GiB, hung up after 5 bytes", test, 5, 0)
	})

	// Whatever is asked for, it is either a whole number in range, and exactly
	// that is promised, or it is refused.
	t.Run("random sizes", func(t *testing.T) {
		s := srvhandlerHostileNew(t, Config{})
		path, _ := s.begin()
		rnd := rand.New(rand.NewSource(1))
		number := regexp.MustCompile(`^-?[0-9]+$`)
		accepted := 0
		for range 1500 {
			b := make([]byte, 1+rnd.Intn(12))
			letters := "0123456789"
			if rnd.Intn(3) == 0 {
				letters = "0123456789-.exX_ "
			}
			for i := range b {
				b[i] = letters[rnd.Intn(len(letters))]
			}
			in := string(b)
			n, ok := new(big.Int).SetString(in, 10)
			ok = ok && number.MatchString(in) && n.Sign() > 0 && n.Cmp(big.NewInt(4294967296)) <= 0
			w := s.ask(0, "GET", path+"/download?bytes="+strings.ReplaceAll(in, " ", "%20"), nil)
			if !ok {
				if w.status != http.StatusBadRequest {
					t.Fatalf("%q: got %d, want 400", in, w.status)
				}
				continue
			}
			accepted++
			if w.status != http.StatusOK || w.h.Get("Content-Length") != n.String() {
				t.Fatalf("%q: got %d, Content-Length %q", in, w.status, w.h.Get("Content-Length"))
			}
		}
		if accepted < 100 {
			t.Errorf("only %d sizes were good, too few to tell", accepted)
		}
	})
}

func TestHostile_srvhandlerHostileBrokenDownload(t *testing.T) {
	s := srvhandlerHostileNew(t, Config{})
	path, test := s.begin()
	s.ask(1<<20+3, "GET", path+"/download?bytes=3000000", nil)
	s.counted("hung up after 1 MiB and 3 bytes", test, 1<<20+3, 0)
}

func TestHostile_srvhandlerHostileTestID(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		name string
		id   func(real string) string
	}{
		{"in capitals", strings.ToUpper},
		{"cut short", func(id string) string { return id[:31] }},
		{"with a zero byte", func(id string) string { return id + "%00" }},
		{"with spaces", func(id string) string { return "%20" + id + "%20" }},
		{"climbing out", func(id string) string { return "x%2F..%2F" + id }},
		{"very long", func(id string) string { return strings.Repeat(id, 500) }},
		{"markup", func(string) string { return "%3Cimg%20src=x%20onerror=alert(1)%3E" }},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := srvhandlerHostileNew(t, Config{})
			path, test := s.begin()
			id := c.id(strings.TrimPrefix(path, "/api/test/"))
			w := s.ask(-1, "GET", "/api/test/"+id, nil)
			s.want(id, w, http.StatusNotFound, "unknown or expired test\n")
			s.want("upload to "+id, s.ask(-1, "POST", "/api/test/"+id+"/upload", strings.NewReader("data")), http.StatusNotFound, "unknown or expired test\n")
			// Ending it says nothing about whether it exists, and ends nothing.
			s.want("DELETE "+id, s.ask(-1, "DELETE", "/api/test/"+id, nil), http.StatusNoContent, "")
			if len(s.reg.tests) != 1 {
				t.Errorf("DELETE %.100s ended somebody's test", id)
			}
			s.counted(id, test, 0, 0)
		})
	}

	// Visitors can't choose an ID, and so can't guess another's.
	t.Run("not the visitor's choice", func(t *testing.T) {
		s := srvhandlerHostileNew(t, Config{})
		form := regexp.MustCompile(`^\{"id":"([0-9a-f]{32})"\}\n$`)
		seen := map[string]bool{}
		for i := range 300 {
			w := s.ask(-1, "POST", "/api/test?id=mine", strings.NewReader(`{"id":"mine"`))
			m := form.FindSubmatch(w.text)
			if w.status != http.StatusCreated || m == nil || seen[string(m[1])] {
				t.Fatalf("test %d: got %d %q (used before: %v)", i, w.status, w.text, m != nil)
			}
			seen[string(m[1])] = true
		}
	})
}

func TestHostile_srvhandlerHostileUpload(t *testing.T) {
	t.Run("breaks off", func(t *testing.T) {
		s := srvhandlerHostileNew(t, Config{})
		path, test := s.begin()
		first := true
		w := s.ask(-1, "POST", path+"/upload", srvhandlerHostileBody(func(b []byte) (int, error) {
			if first {
				first = false
				return 1000, nil
			}
			return 7, io.ErrUnexpectedEOF // the last bytes come with the error
		}))
		if w.status == http.StatusNoContent {
			t.Error("a broken upload was confirmed")
		}
		s.counted("1000 bytes, then 7 and an error", test, 0, 1007)
	})

	t.Run("last bytes come with the end", func(t *testing.T) {
		s := srvhandlerHostileNew(t, Config{})
		path, test := s.begin()
		w := s.ask(-1, "POST", path+"/upload", srvhandlerHostileBody(func(b []byte) (int, error) { return 9, io.EOF }))
		s.want("9 bytes and EOF at once", w, http.StatusNoContent, "")
		s.counted("9 bytes and EOF at once", test, 0, 9)
	})

	t.Run("test ended meanwhile", func(t *testing.T) {
		s := srvhandlerHostileNew(t, Config{})
		path, test := s.begin()
		reads := 0
		s.ask(-1, "POST", path+"/upload", srvhandlerHostileBody(func(b []byte) (int, error) {
			switch reads++; reads {
			case 1:
				return 10, nil
			case 2:
				s.ask(-1, "DELETE", path, nil)
				return 20, nil
			}
			return 0, io.EOF
		}))
		s.counted("ended after 10 of 30 bytes", test, 0, 30) // it still used the server's data
		if n := s.reg.completed.Load(); n != 1 {
			t.Errorf("completed %d tests, want 1", n)
		}
	})

	// The visitor's address must not reach the log, not even when we crash.
	t.Run("crash", func(t *testing.T) {
		out := srvhandlerHostileLog(t)
		s := srvhandlerHostileNew(t, Config{})
		path, test := s.begin()
		r := httptest.NewRequest("POST", path+"/upload", srvhandlerHostileBody(func([]byte) (int, error) { panic("boom") }))
		r.RemoteAddr = "203.0.113.77:4321"
		r.Header.Set("X-Forwarded-For", "198.51.100.88")
		func() {
			defer func() {
				if e := recover(); e != http.ErrAbortHandler {
					t.Errorf("passed on %v, which net/http logs with the address", e)
				}
			}()
			s.h.ServeHTTP(httptest.NewRecorder(), r)
		}()
		if !strings.Contains(out.String(), "panic: boom\n") || strings.Contains(out.String(), "203.0.113.77") || strings.Contains(out.String(), "198.51.100.88") {
			t.Errorf("log: %s", out)
		}
		s.counted("crashed upload", test, 0, 0)
	})
}

// However transfers end, every byte is counted once and every place comes back.
func TestHostile_srvhandlerHostileRandomTransfers(t *testing.T) {
	t.Parallel()
	s := srvhandlerHostileNew(t, Config{})
	path, test := s.begin()
	rnd := rand.New(rand.NewSource(2))
	var sent, received int64
	for i := range 200 {
		n, breaks := rnd.Intn(5000)+1, rnd.Intn(5000)
		var what string
		if rnd.Intn(2) == 0 {
			what = fmt.Sprintf("#%d: download of %d, broken at %d", i, n, breaks)
			s.ask(breaks, "GET", fmt.Sprint(path, "/download?bytes=", n), nil)
			sent += int64(min(n, breaks))
		} else {
			what = fmt.Sprintf("#%d: upload of %d, broken at %d", i, n, breaks)
			left := min(n, breaks)
			received += int64(left)
			w := s.ask(-1, "POST", path+"/upload", srvhandlerHostileBody(func(b []byte) (int, error) {
				if left == 0 && breaks < n {
					return 0, io.ErrUnexpectedEOF
				} else if left == 0 {
					return 0, io.EOF
				}
				k := rnd.Intn(min(left, len(b)) + 1) // sometimes nothing
				left -= k
				return k, nil
			}))
			if whole := breaks >= n; whole != (w.status == http.StatusNoContent) {
				t.Fatalf("%s: got %d", what, w.status)
			}
		}
		if s.counted(what, test, sent, received); t.Failed() {
			return
		}
	}
}

// A page that opens far too many transfers gets eleven; the rest are told so.
func TestHostile_srvhandlerHostileFlood(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := srvhandlerHostileNew(t, Config{})
		path, test := s.begin()
		finish, done := make(chan bool), make(chan *srvhandlerHostileWriter, 40)
		for range 40 {
			go func() {
				done <- s.ask(-1, "POST", path+"/upload", srvhandlerHostileBody(func([]byte) (int, error) { <-finish; return 1, io.EOF }))
			}()
		}
		synctest.Wait()
		close(finish) // also for those that are refused, as the server hears them out
		synctest.Wait()
		refused := 0
		for range 40 {
			if w := <-done; w.status != http.StatusNoContent {
				refused++
				s.want("upload while all run", w, http.StatusTooManyRequests, "too many transfers in this test\n")
			}
		}
		if refused != 40-maxTransfers {
			t.Errorf("%d of 40 were refused, want %d", refused, 40-maxTransfers)
		}
		s.counted("uploads of a byte", test, 0, maxTransfers)
	})
}

// Slow visitors can't hold connections open for longer than there is reason to.
func TestHostile_srvhandlerHostileDeadlines(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		name, method, path string
		busy               int // transfers already running
		want               time.Duration
	}{
		{"a ping", "GET", "", 0, 30 * time.Second},
		{"a late download", "GET", "/download?bytes=1", 0, 10 * time.Second}, // the test's last 10 s
		{"a refused upload", "POST", "/upload", maxTransfers, 30 * time.Second},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := srvhandlerHostileNew(t, Config{})
				path, test := s.begin()
				test.transfers = c.busy
				time.Sleep(80 * time.Second)
				w := s.ask(-1, c.method, path+c.path, strings.NewReader(""))
				if r, wr := time.Until(w.read), time.Until(w.write); r != c.want || wr != c.want {
					t.Errorf("may read for %v and write for %v, want %v", r, wr, c.want)
				}
			})
		})
	}
}

func TestHostile_srvhandlerHostileOtherSites(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ name, method, path, header, value string }{
		{"sandboxed frame starts a test", "POST", "/api/test", "Origin", "null"},
		{"lookalike host starts a test", "POST", "/api/test", "Origin", "http://example.com.evil.test"},
		{"other site ends a test", "DELETE", "", "Sec-Fetch-Site", "cross-site"},
		{"neighboring site uploads", "POST", "/upload", "Sec-Fetch-Site", "same-site"},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := srvhandlerHostileNew(t, Config{})
			path, test := s.begin()
			if c.path != "/api/test" {
				c.path = path + c.path
			}
			w := s.ask(-1, c.method, c.path, strings.NewReader("data"), c.header, c.value)
			if w.status != http.StatusForbidden {
				t.Errorf("%s %s from %s: got %d", c.method, c.path, c.value, w.status)
			}
			if n := s.reg.started.Load(); n != 1 || len(s.reg.tests) != 1 {
				t.Errorf("%d tests started and %d left, want 1 and 1", n, len(s.reg.tests))
			}
			s.counted(c.name, test, 0, 0)
		})
	}

	// A picture's address on another page: browsers send no Origin for it.
	t.Run("picture", func(t *testing.T) {
		s := srvhandlerHostileNew(t, Config{})
		for _, method := range []string{"GET", "HEAD"} {
			if w := s.ask(-1, method, "/api/test", nil); w.status != http.StatusNotFound || s.reg.started.Load() != 0 {
				t.Errorf("%s: got %d, and %d tests started", method, w.status, s.reg.started.Load())
			}
		}
	})
}

func TestHostile_srvhandlerHostileLimits(t *testing.T) {
	// Without a trusted proxy, a made-up address is no way around the limit,
	// and the log mentions the header once, without anybody's address.
	t.Run("made-up addresses", func(t *testing.T) {
		out := srvhandlerHostileLog(t)
		synctest.Test(t, func(t *testing.T) {
			s := srvhandlerHostileNew(t, Config{Limits: Limits{PerHour: 2}})
			for i := range 6 {
				from := fmt.Sprintf("198.51.100.%d", i)
				w := s.ask(-1, "POST", "/api/test", nil, "X-Forwarded-For", from)
				if i < 2 {
					if w.status != http.StatusCreated {
						t.Errorf("%s: got %d %s", from, w.status, w.text)
					}
					continue
				}
				s.want(from, w, http.StatusTooManyRequests, `{"reason":"hourly","retryAfter":1800}`+"\n")
				if got := w.h.Get("Retry-After"); got != "1800" {
					t.Errorf("%s: Retry-After %q", from, got)
				}
			}
		})
		if n := strings.Count(out.String(), "-trust-proxy is off"); n != 1 || strings.Contains(out.String(), "198.51.100.") {
			t.Errorf("warned %d times: %s", n, out)
		}
	})

	t.Run("day's data used up", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) { // begins at midnight UTC
			s := srvhandlerHostileNew(t, Config{Limits: Limits{DailyBytes: 1000}})
			time.Sleep(time.Hour)
			path, test := s.begin()
			// One that is running may finish, or its result would be wrong.
			for range 2 {
				if w := s.ask(-1, "GET", path+"/download?bytes=5000", nil); w.status != http.StatusOK || w.got != 5000 {
					t.Errorf("a running test got %d and %d bytes", w.status, w.got)
				}
			}
			s.counted("two downloads", test, 10000, 0)
			w := s.ask(-1, "POST", "/api/test", nil)
			s.want("a new test", w, http.StatusServiceUnavailable, `{"reason":"daily","retryAfter":82800}`+"\n")
			if got := w.h.Get("Retry-After"); got != "82800" {
				t.Errorf("Retry-After %q", got)
			}
		})
	})

	// Docker restarts a server that says it is unwell, which would end the tests.
	t.Run("full but healthy", func(t *testing.T) {
		s := srvhandlerHostileNew(t, Config{Limits: Limits{MaxTests: 1, PerHour: 1, DailyBytes: 1}})
		s.begin()
		s.reg.sent.Add(5)
		s.want("/healthz", s.ask(-1, "GET", "/healthz", nil), http.StatusOK, "ok\n")
	})
}

func TestHostile_srvhandlerHostilePages(t *testing.T) {
	t.Parallel()
	t.Run("refusals are protected too", func(t *testing.T) {
		s := srvhandlerHostileNew(t, Config{})
		for _, c := range []struct {
			method, path string
			status       int
		}{
			{"GET", "/%3Cscript%3E", 404}, {"PUT", "/api/test", 405}, {"POST", "/api/move/x/wait", 400}, {"POST", "/api/test/x/upload", 404},
		} {
			w := s.ask(-1, c.method, c.path, nil)
			if w.status != c.status {
				t.Errorf("%s %s: got %d, want %d", c.method, c.path, w.status, c.status)
			}
			for k, want := range map[string]string{
				"Content-Security-Policy":   "default-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
				"X-Content-Type-Options":    "nosniff",
				"Referrer-Policy":           "no-referrer",
				"Strict-Transport-Security": "max-age=31536000",
				"Cache-Control":             "no-store, no-transform",
			} {
				if got := w.h.Get(k); got != want {
					t.Errorf("%s %s: %s is %q", c.method, c.path, k, got)
				}
			}
		}
	})

	t.Run("no way to the raw policy", func(t *testing.T) {
		h, _ := newHandler(fstest.MapFS{"privacy.html": {Data: []byte("{{.Name}} RAW{{/* note */}}")}}, Config{})
		for _, path := range []string{"/%70rivacy.html", "/privacy%2ehtml", "//privacy.html", "/x/../privacy.html", "/privacy.html/", "/privacy.html%00", "/PRIVACY.HTML"} {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest("GET", "http://example.com"+path, nil))
			if w.Code == http.StatusOK || strings.Contains(w.Body.String(), "RAW") {
				t.Errorf("%s: got %d %s", path, w.Code, w.Body)
			}
		}
	})

	t.Run("no redirects to other sites", func(t *testing.T) {
		s := srvhandlerHostileNew(t, Config{})
		for _, path := range []string{"//evil.test", "//evil.test/..", "/x/..//evil.test", "/%5Cevil.test", "/privacy.html?//evil.test", "/.//evil.test/%2e%2e"} {
			w := s.ask(-1, "GET", "http://example.com"+path, nil)
			to := w.h.Get("Location")
			if w.status == http.StatusOK || to != "" && !regexp.MustCompile(`^/([^/\\]|$)`).MatchString(to) {
				t.Errorf("%s: got %d to %q", path, w.status, to)
			}
		}
	})
}

// This test runs itself again as the real program, with arguments from the
// environment.
func TestHostile_srvhandlerHostileMain(t *testing.T) {
	const env = "SRVHANDLER_HOSTILE_ARGS"
	if v := os.Getenv(env); v != "" {
		var args []string
		if err := json.Unmarshal([]byte(v), &args); err != nil {
			t.Fatal(err)
		}
		os.Args = append([]string{"speedtest"}, args...)
		flag.CommandLine = flag.NewFlagSet("speedtest", flag.ExitOnError)
		log.SetFlags(0)
		main()
		os.Exit(0)
	}
	t.Parallel()
	command := func(args ...string) (*exec.Cmd, *bytes.Buffer) {
		v, _ := json.Marshal(args)
		cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestHostile_srvhandlerHostileMain$")
		cmd.Env = append(os.Environ(), env+"="+string(v), "GORACE=atexit_sleep_ms=0")
		var out bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &out
		return cmd, &out
	}
	status := func(code int) string {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(code) }))
		t.Cleanup(s.Close)
		return s.URL
	}
	well, unwell := status(200), status(500)

	// Each has -health, so that a mistake that gets through ends the program too.
	for _, c := range []struct {
		name string
		args []string
		want string // empty if all is well
	}{
		{name: "negative tests at once", args: []string{"-max-tests=-1"}, want: "limits can't be negative\n"},
		{name: "negative tests per hour", args: []string{"-tests-per-hour=-1"}, want: "limits can't be negative\n"},
		{name: "negative data per day", args: []string{"-daily-gb=-0.5"}, want: "limits can't be negative\n"},
		// The flag package reads this as -trust-proxy, which is the opposite.
		{name: "false as its own word", args: []string{"-trust-proxy", "false"}, want: "unexpected argument \"false\"\n"},
		{name: "accent with CSS in it", args: []string{"-accent", "#fff;}body{display:none"}, want: "-accent must be a hex color such as #0a7d4f\n"},
		{name: "name with a second line", args: []string{"-site-name", "a\r\nSet-Cookie: b"}, want: "-site-name must be one line of at most 40 characters\n"},
		{name: "unwell server", args: []string{"-health", unwell}, want: unwell + " answered 500 Internal Server Error\n"},
		{name: "well server", args: nil},
		{name: "data per day that isn't a number", args: []string{"-daily-gb=NaN"}, want: "-daily-gb is too large, or not a number\n"},
		{name: "endless data per day", args: []string{"-daily-gb=Inf"}, want: "-daily-gb is too large, or not a number\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			cmd, out := command(append([]string{"-health", well}, c.args...)...)
			err := cmd.Run()
			code := cmd.ProcessState.ExitCode()
			if wantCode := min(1, len(c.want)); code != wantCode || out.String() != c.want {
				t.Errorf("%q: exit %d (%v) with %q, want %d with %q", c.args, code, err, out, wantCode, c.want)
			}
		})
	}

	t.Run("broken requests to the real server", func(t *testing.T) {
		t.Parallel()
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := l.Addr().String()
		l.Close()
		cmd, _ := command("-addr", addr)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() {
			cmd.Process.Kill()
			cmd.Wait()
		}()
		send := func(what, text, want string) {
			var conn net.Conn
			for range 1000 { // until it listens
				if conn, err = net.Dial("tcp", addr); err == nil {
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			conn.SetDeadline(time.Now().Add(5 * time.Second))
			go io.WriteString(conn, text)
			got := make([]byte, len(want))
			if _, err := io.ReadFull(conn, got); err != nil || string(got) != want {
				t.Errorf("%s: got %q (%v), want %q", what, got, err, want)
			}
		}
		send("64 kB of headers", "GET /healthz HTTP/1.1\r\nHost: x\r\nX: "+strings.Repeat("a", 64<<10)+"\r\n\r\n", "HTTP/1.1 431 ")
		// Over HTTP/2 the transfers would share a connection, and results would be too low.
		send("HTTP/2", "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n\x00\x00\x00\x04\x00\x00\x00\x00\x00", "HTTP/1.1 ")
		send("a good request after those", "GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n", "HTTP/1.1 200 ")
	})
}
