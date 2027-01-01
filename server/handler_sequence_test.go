package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/fstest"
	"testing/iotest"
	"testing/synctest"
	"time"
)

// srvhandlerSequenceWriter is one answer. It remembers the deadlines it was
// given, and onWrite can make the visitor's connection slow or break it.
type srvhandlerSequenceWriter struct {
	h           http.Header
	status      int
	text        string // the start of the body
	size        int64
	read, write time.Time
	onWrite     func(p []byte) (int, error)
}

func (w *srvhandlerSequenceWriter) Header() http.Header { return w.h }
func (w *srvhandlerSequenceWriter) WriteHeader(s int) {
	if w.status == 0 {
		w.status = s
	}
}
func (w *srvhandlerSequenceWriter) Write(p []byte) (n int, err error) {
	w.WriteHeader(http.StatusOK)
	n = len(p)
	if w.onWrite != nil {
		n, err = w.onWrite(p)
	}
	w.size += int64(n)
	if len(w.text) < 1000 {
		w.text += string(p[:min(n, 1000)])
	}
	return n, err
}
func (w *srvhandlerSequenceWriter) SetReadDeadline(t time.Time) error  { w.read = t; return nil }
func (w *srvhandlerSequenceWriter) SetWriteDeadline(t time.Time) error { w.write = t; return nil }

type srvhandlerSequenceSite struct {
	t   *testing.T
	h   http.Handler
	reg *registry
}

func srvhandlerSequenceNew(t *testing.T, c Config) srvhandlerSequenceSite {
	h, reg := newHandler(fstest.MapFS{}, c)
	return srvhandlerSequenceSite{t, h, reg}
}

func (s srvhandlerSequenceSite) serve(w *srvhandlerSequenceWriter, method, path string, body io.Reader, headers ...string) *srvhandlerSequenceWriter {
	r := httptest.NewRequest(method, path, body)
	for i := 0; i < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	w.h = http.Header{}
	s.h.ServeHTTP(w, r)
	return w
}

func (s srvhandlerSequenceSite) ask(method, path string, headers ...string) *srvhandlerSequenceWriter {
	return s.serve(&srvhandlerSequenceWriter{}, method, path, nil, headers...)
}

// want asks, and checks the whole answer.
func (s srvhandlerSequenceSite) want(when, method, path string, status int, body string) {
	s.t.Helper()
	if w := s.ask(method, path); w.status != status || w.text != body {
		s.t.Errorf("%s: %s %s got %d %q; want %d %q", when, method, path, w.status, w.text, status, body)
	}
}

func (s srvhandlerSequenceSite) begin(headers ...string) string {
	s.t.Helper()
	w := s.ask("POST", "/api/test", headers...)
	var v struct{ ID string }
	if json.Unmarshal([]byte(w.text), &v); w.status != http.StatusCreated || v.ID == "" {
		s.t.Fatalf("a test didn't start: %d %s", w.status, w.text)
	}
	return "/api/test/" + v.ID
}

// wantRefused starts a test that has to be refused, with this exact answer.
func (s srvhandlerSequenceSite) wantRefused(when string, status int, reason string, seconds int) {
	s.t.Helper()
	w := s.ask("POST", "/api/test")
	body := fmt.Sprintf("{\"reason\":%q,\"retryAfter\":%d}\n", reason, seconds)
	if w.status != status || w.text != body || w.h.Get("Retry-After") != fmt.Sprint(seconds) {
		s.t.Errorf("%s: got %d %q, Retry-After %q; want %d %q", when, w.status, w.text, w.h.Get("Retry-After"), status, body)
	}
}

func (s srvhandlerSequenceSite) test(path string) *speedTest {
	s.reg.mu.Lock()
	defer s.reg.mu.Unlock()
	return s.reg.tests[strings.TrimPrefix(path, "/api/test/")]
}

func (s srvhandlerSequenceSite) wantTransfers(when string, test *speedTest, want int) {
	s.t.Helper()
	s.reg.mu.Lock()
	defer s.reg.mu.Unlock()
	if test.transfers != want {
		s.t.Errorf("%s: %d transfers running; want %d", when, test.transfers, want)
	}
}

// uploading starts an upload that lasts until the returned pipe is closed.
func (s srvhandlerSequenceSite) uploading(test string) (*io.PipeWriter, *srvhandlerSequenceWriter) {
	r, body := io.Pipe()
	w := &srvhandlerSequenceWriter{}
	go s.serve(w, "POST", test+"/upload", r)
	synctest.Wait()
	return body, w
}

type srvhandlerSequenceListener struct {
	conns chan net.Conn
	once  sync.Once
	done  chan struct{}
}

func (l *srvhandlerSequenceListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}
func (l *srvhandlerSequenceListener) Close() error   { l.once.Do(func() { close(l.done) }); return nil }
func (l *srvhandlerSequenceListener) Addr() net.Addr { return &net.TCPAddr{} }

// listen runs Go's real server, on connections in memory that follow the fake clock.
func (s srvhandlerSequenceSite) listen() (dial func() (net.Conn, *bufio.Reader)) {
	l := &srvhandlerSequenceListener{conns: make(chan net.Conn), done: make(chan struct{})}
	srv := &http.Server{Handler: s.h, ErrorLog: log.New(io.Discard, "", 0)}
	go srv.Serve(l)
	s.t.Cleanup(func() { srv.Close(); synctest.Wait() })
	return func() (net.Conn, *bufio.Reader) {
		mine, theirs := net.Pipe()
		s.t.Cleanup(func() { mine.Close() })
		l.conns <- theirs
		return mine, bufio.NewReader(mine)
	}
}

// srvhandlerSequenceRaw sends a request as text and reads the whole answer.
func srvhandlerSequenceRaw(t *testing.T, c net.Conn, r *bufio.Reader, request, body string) (int, string) {
	t.Helper()
	fmt.Fprintf(c, "%s HTTP/1.1\r\nHost: x\r\nContent-Length: %d\r\n\r\n%s", request, len(body), body)
	res, err := http.ReadResponse(r, nil)
	if err != nil {
		t.Fatalf("%s: no answer: %v", request, err)
	}
	b, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("%s: answer broke off: %v", request, err)
	}
	return res.StatusCode, string(b)
}

func srvhandlerSequenceLog(t *testing.T) *bytes.Buffer {
	var b bytes.Buffer
	old := log.Writer()
	log.SetOutput(&b)
	t.Cleanup(func() { log.SetOutput(old) })
	return &b
}

func TestSequenceRefusals_srvhandler(t *testing.T) {
	run := func(name string, c Config, f func(*testing.T, srvhandlerSequenceSite)) {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) { f(t, srvhandlerSequenceNew(t, c)) })
		})
	}
	run("hourly, until exactly the promised second", Config{Limits: Limits{PerHour: 2}}, func(t *testing.T, s srvhandlerSequenceSite) {
		s.begin()
		s.begin()
		s.wantRefused("third at once", 429, "hourly", 1800)
		time.Sleep(1799 * time.Second)
		s.wantRefused("a second early", 429, "hourly", 1)
		time.Sleep(time.Second)
		s.begin()
		s.wantRefused("only one was earned", 429, "hourly", 1800)
	})
	run("one visitor's tests at once", Config{Limits: Limits{PerHour: 100}}, func(t *testing.T, s srvhandlerSequenceSite) {
		var last string
		for range maxPerClient {
			last = s.begin()
		}
		s.wantRefused("one too many", 429, "client_busy", 30)
		s.ask("DELETE", last)
		s.begin()
	})
	run("daily, until midnight UTC", Config{Limits: Limits{DailyBytes: 1000}}, func(t *testing.T, s srvhandlerSequenceSite) {
		now := time.Now()
		midnight := now.UTC().Truncate(24 * time.Hour).Add(24 * time.Hour)
		time.Sleep(midnight.Add(-45 * time.Second).Sub(now))
		test := s.begin()
		s.ask("GET", test+"/download?bytes=1000")
		s.wantRefused("limit used up", 503, "daily", 45)
		time.Sleep(45*time.Second - time.Millisecond)
		s.wantRefused("just before midnight", 503, "daily", 1)
		time.Sleep(time.Millisecond)
		s.begin()
	})
	run("a test that began may finish after the daily limit", Config{Limits: Limits{DailyBytes: 1000}}, func(t *testing.T, s srvhandlerSequenceSite) {
		test := s.begin()
		s.ask("GET", test+"/download?bytes=5000")
		if w := s.ask("GET", test+"/download?bytes=700"); w.status != 200 || w.size != 700 {
			t.Errorf("second download: %d with %d bytes; want 200 with 700", w.status, w.size)
		}
		if w := s.serve(&srvhandlerSequenceWriter{}, "POST", test+"/upload", strings.NewReader("abc")); w.status != 204 {
			t.Errorf("upload: %d; want 204", w.status)
		}
		s.want("ping", "GET", test, 200, "{\"t\":0,\"bytes\":3}\n")
	})
	run("being refused costs none of the hourly allowance", Config{Limits: Limits{MaxTests: 1, PerHour: 2}}, func(t *testing.T, s srvhandlerSequenceSite) {
		test := s.begin()
		for i := range 5 {
			s.wantRefused(fmt.Sprintf("try %d", i), 503, "busy", 30)
		}
		s.ask("DELETE", test)
		s.begin()
	})
	run("many at the same moment", Config{Limits: Limits{MaxTests: 5}}, func(t *testing.T, s srvhandlerSequenceSite) {
		var wg sync.WaitGroup
		got := make([]*srvhandlerSequenceWriter, 20)
		for i := range got {
			wg.Go(func() { got[i] = s.ask("POST", "/api/test") })
		}
		wg.Wait()
		count, bodies := map[int]int{}, map[string]bool{}
		for _, w := range got {
			count[w.status]++
			if w.status == 201 {
				bodies[w.text] = true
			}
		}
		if count[201] != 5 || count[503] != 15 || len(bodies) != 5 {
			t.Errorf("answers %v with %d different ids; want 5 of 201, 15 of 503, 5 ids", count, len(bodies))
		}
	})
}

// Another website must neither spend a visitor's allowance nor touch a test.
func TestSequenceOtherSites_srvhandler(t *testing.T) {
	for _, tc := range []struct{ name, method, path string }{
		{"start", "POST", ""},
		{"end", "DELETE", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := srvhandlerSequenceNew(t, Config{Limits: Limits{PerHour: 2}})
				test := s.begin()
				path := test + tc.path
				if tc.name == "start" {
					path = "/api/test"
				}
				for range 3 {
					w := s.serve(&srvhandlerSequenceWriter{}, tc.method, path, strings.NewReader("data"), "Sec-Fetch-Site", "cross-site")
					if w.status != http.StatusForbidden {
						t.Errorf("%s %s: got %d; want 403", tc.method, tc.path, w.status)
					}
				}
				s.want("afterwards", "GET", test, 200, "{\"t\":0,\"bytes\":0}\n")
				s.begin() // the second of two
			})
		})
	}
}

func TestSequenceProxyWarning_srvhandler(t *testing.T) {
	const warning = "warning: requests come through a proxy but -trust-proxy is off, so all visitors may share one hourly limit\n"
	for _, tc := range []struct {
		name  string
		c     Config
		asks  []string // X-Forwarded-For, one request each
		wants int
	}{
		{"once, however many come", Config{Limits: Limits{PerHour: 1}}, []string{"192.0.2.7", "192.0.2.8", "192.0.2.9"}, 1},
		{"a direct visitor first doesn't use it up", Config{Limits: Limits{PerHour: 9}}, []string{"", "192.0.2.7"}, 1},
		{"the proxy is trusted", Config{TrustProxy: true, Limits: Limits{PerHour: 9}}, []string{"192.0.2.7"}, 0},
		{"there is no hourly limit to share", Config{}, []string{"192.0.2.7"}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := srvhandlerSequenceNew(t, tc.c)
			b := srvhandlerSequenceLog(t)
			var wg sync.WaitGroup
			for _, from := range tc.asks {
				if from == "" {
					s.ask("POST", "/api/test")
					continue
				}
				wg.Go(func() { s.ask("POST", "/api/test", "X-Forwarded-For", from) })
			}
			wg.Wait()
			if got := strings.Count(b.String(), warning); got != tc.wants || strings.Count(b.String(), "\n") != tc.wants {
				t.Errorf("warned %d times; want %d. Log: %q", got, tc.wants, b)
			}
		})
	}
}

func TestSequenceTestLife_srvhandler(t *testing.T) {
	run := func(name string, max int, f func(*testing.T, srvhandlerSequenceSite)) {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) { f(t, srvhandlerSequenceNew(t, Config{Limits: Limits{MaxTests: max}})) })
		})
	}
	const gone = "unknown or expired test\n"
	run("the clock starts with the test", 0, func(t *testing.T, s srvhandlerSequenceSite) {
		time.Sleep(time.Hour) // the server has been up a while
		test := s.begin()
		time.Sleep(1234567 * time.Microsecond)
		s.want("ping", "GET", test, 200, "{\"t\":1234.567,\"bytes\":0}\n")
	})
	run("pings hold the place until the test is too old", 1, func(t *testing.T, s srvhandlerSequenceSite) {
		test := s.begin()
		for at := 4 * time.Second; at < testLife; at += 4 * time.Second {
			time.Sleep(4 * time.Second)
			s.want("ping", "GET", test, 200, fmt.Sprintf("{\"t\":%d,\"bytes\":0}\n", at.Milliseconds()))
			s.wantRefused("during it", 503, "busy", 30)
		}
		time.Sleep(testLife - 88*time.Second - time.Millisecond)
		s.want("last moment", "GET", test, 200, "{\"t\":89999,\"bytes\":0}\n")
		time.Sleep(time.Millisecond)
		s.want("too old", "GET", test, 404, gone)
		s.begin()
	})
	run("a test that lost its place goes on once there is one", 1, func(t *testing.T, s srvhandlerSequenceSite) {
		quiet := s.begin()
		time.Sleep(idleAfter)
		other := s.begin()
		s.want("its place is taken", "GET", quiet, 404, gone)
		s.want("its place is taken", "GET", quiet+"/download?bytes=5", 404, gone)
		s.ask("DELETE", other)
		s.want("there is room again", "GET", quiet, 200, "{\"t\":5000,\"bytes\":0}\n")
		s.wantRefused("it took the place back", 503, "busy", 30)
	})
	run("a long transfer holds the place, and for a moment after", 1, func(t *testing.T, s srvhandlerSequenceSite) {
		test := s.begin()
		w := &srvhandlerSequenceWriter{onWrite: func(p []byte) (int, error) { time.Sleep(20 * time.Second); return len(p), nil }}
		go s.serve(w, "GET", test+"/download?bytes=10", nil)
		time.Sleep(19 * time.Second)
		s.wantRefused("during the transfer", 503, "busy", 30)
		time.Sleep(time.Second + idleAfter - time.Millisecond)
		s.wantRefused("just after it", 503, "busy", 30)
		time.Sleep(time.Millisecond)
		s.begin()
	})
	run("ending a test twice, or one that never was", 0, func(t *testing.T, s srvhandlerSequenceSite) {
		test, other := s.begin(), s.begin()
		s.want("first", "DELETE", test, 204, "")
		s.want("again", "DELETE", test, 204, "")
		s.want("made up", "DELETE", "/api/test/nope", 204, "")
		s.want("ended", "GET", test, 404, gone)
		s.want("bystander", "GET", other, 200, "{\"t\":0,\"bytes\":0}\n")
		if got := s.reg.completed.Load(); got != 0 {
			t.Errorf("%d tests completed; want 0, as nothing was uploaded", got)
		}
	})
	run("ended during an upload", 1, func(t *testing.T, s srvhandlerSequenceSite) {
		path := s.begin()
		test := s.test(path)
		body, w := s.uploading(path)
		body.Write(make([]byte, 100))
		s.want("end", "DELETE", path, 204, "")
		next := s.begin() // there is room at once
		body.Write(make([]byte, 11))
		body.Close()
		synctest.Wait()
		if w.status != 204 {
			t.Errorf("the upload got %d; want 204", w.status)
		}
		if got := s.reg.received.Load(); got != 111 {
			t.Errorf("the day's data has %d bytes; want all 111", got)
		}
		s.wantTransfers("after it", test, 0)
		s.want("it isn't back", "GET", path, 404, gone)
		s.want("the next one has its own count", "GET", next, 200, "{\"t\":0,\"bytes\":0,\"crowded\":true}\n")
	})
	run("swept away during an upload", 0, func(t *testing.T, s srvhandlerSequenceSite) {
		path := s.begin()
		test := s.test(path)
		body, _ := s.uploading(path)
		time.Sleep(testLife)
		s.reg.sweep(time.Now())
		if s.test(path) != nil {
			t.Error("the sweep kept an expired test")
		}
		s.want("another transfer", "POST", path+"/upload", 404, gone)
		body.Close()
		synctest.Wait()
		s.wantTransfers("after it", test, 0)
		if s.test(path) != nil {
			t.Error("the end of the upload brought the test back")
		}
	})
}

func TestSequenceUploads_srvhandler(t *testing.T) {
	broken := errors.New("connection reset")
	t.Run("bytes show up while they arrive", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			s := srvhandlerSequenceNew(t, Config{})
			test := s.begin()
			a, _ := s.uploading(test)
			b, _ := s.uploading(test)
			a.Write(make([]byte, 300<<10)) // more than one buffer
			synctest.Wait()
			s.want("one arrived", "GET", test, 200, "{\"t\":0,\"bytes\":307200}\n")
			b.Write(make([]byte, 5))
			synctest.Wait()
			s.want("and a bit of the other", "GET", test, 200, "{\"t\":0,\"bytes\":307205}\n")
			a.Close()
			b.CloseWithError(broken)
			time.Sleep(batchWait) // the first has sent enough to be read in batches
			synctest.Wait()
			s.wantTransfers("both over", s.test(test), 0)
			s.want("both over", "GET", test, 200, "{\"t\":2,\"bytes\":307205}\n")
		})
	})
	for _, tc := range []struct {
		name   string
		body   io.Reader
		status int
	}{
		{"the end comes with the last bytes", iotest.DataErrReader(strings.NewReader("hello")), 204},
		{"it breaks with the last bytes", iotest.DataErrReader(io.MultiReader(strings.NewReader("hello"), iotest.ErrReader(broken))), 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := srvhandlerSequenceNew(t, Config{})
			test := s.begin()
			w := s.serve(&srvhandlerSequenceWriter{}, "POST", test+"/upload", tc.body)
			if w.status != tc.status {
				t.Errorf("answered %d; want %d (0 is no success claimed)", w.status, tc.status)
			}
			if own, all := s.test(test).received.Load(), s.reg.received.Load(); own != 5 || all != 5 {
				t.Errorf("counted %d for the test and %d for the server; want 5", own, all)
			}
			s.wantTransfers("after it", s.test(test), 0)
		})
	}
}

func TestSequenceTransfers_srvhandler(t *testing.T) {
	t.Run("a download that breaks off counts what was sent, and can be repeated", func(t *testing.T) {
		s := srvhandlerSequenceNew(t, Config{})
		test := s.begin()
		for i := range int64(maxTransfers + 1) { // each has to give its place back
			writes := 0
			w := &srvhandlerSequenceWriter{onWrite: func(p []byte) (int, error) {
				if writes++; writes == 2 {
					return 1234, io.ErrClosedPipe
				} else if writes > 2 {
					t.Fatalf("download %d: it went on after the visitor hung up", i)
				}
				return len(p), nil
			}}
			s.serve(w, "GET", test+"/download?bytes=9000000", nil)
			const each = 1<<20 + 1234
			if w.status != 200 || writes != 2 {
				t.Fatalf("download %d: status %d, %d writes; want 200 and 2", i, w.status, writes)
			}
			if own, all := s.test(test).sent.Load(), s.reg.sent.Load(); own != (i+1)*each || all != own {
				t.Fatalf("download %d: counted %d for the test and %d for the server; want %d", i, own, all, (i+1)*each)
			}
		}
	})
	t.Run("one too many, then room again", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			s := srvhandlerSequenceNew(t, Config{})
			test, other := s.begin(), s.begin()
			var bodies []*io.PipeWriter
			for range maxTransfers {
				b, _ := s.uploading(test)
				bodies = append(bodies, b)
			}
			const full = "too many transfers in this test\n"
			s.want("full", "GET", test+"/download?bytes=3", 429, full)
			s.want("full", "POST", test+"/upload", 429, full)
			if w := s.ask("GET", other+"/download?bytes=3"); w.status != 200 || w.size != 3 {
				t.Errorf("another test: %d with %d bytes; want 200 with 3", w.status, w.size)
			}
			bodies[2].Close()
			synctest.Wait()
			if w := s.ask("GET", test+"/download?bytes=3"); w.status != 200 || w.size != 3 {
				t.Errorf("after one ended: %d with %d bytes; want 200 with 3", w.status, w.size)
			}
			for _, b := range bodies {
				b.Close()
			}
			synctest.Wait()
			s.wantTransfers("all over", s.test(test), 0) // refusals mustn't be given back
		})
	})
	t.Run("many at the same moment", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			s := srvhandlerSequenceNew(t, Config{})
			test := s.begin()
			hold := make(chan struct{})
			got := make([]*srvhandlerSequenceWriter, 20)
			for i := range got {
				got[i] = &srvhandlerSequenceWriter{onWrite: func(p []byte) (int, error) { <-hold; return len(p), nil }}
				go s.serve(got[i], "GET", test+"/download?bytes=3", nil)
			}
			synctest.Wait()
			s.wantTransfers("at once", s.test(test), maxTransfers)
			close(hold)
			synctest.Wait()
			count := map[int]int{}
			for _, w := range got {
				count[w.status]++
			}
			if count[200] != maxTransfers || count[429] != 20-maxTransfers {
				t.Errorf("answers %v; want %d of 200 and the rest 429", count, maxTransfers)
			}
			s.wantTransfers("afterwards", s.test(test), 0)
		})
	})
	t.Run("asking only for the headers moves no data", func(t *testing.T) {
		c := serve(t, Config{Limits: Limits{DailyBytes: 1e9}}, nil)
		if status, _, body := c.do("HEAD", c.begin()+"/download?bytes=4294967296", nil); body != "" {
			t.Errorf("HEAD answered %d with a body of %d bytes", status, len(body))
		}
		if got := c.reg.sent.Load(); got != 0 {
			t.Errorf("counted %d bytes as sent; want 0", got)
		}
		c.begin() // the day's allowance is untouched
	})
}

// A transfer may last until its test expires; everything else gets 30 seconds.
func TestSequenceDeadlines_srvhandler(t *testing.T) {
	for _, tc := range []struct {
		name, method, path string // TEST stands for a running test
		status             int
		transfer           bool
	}{
		{"ping", "GET", "TEST", 200, false},
		{"download", "GET", "TEST/download?bytes=1", 200, true},
		{"upload", "POST", "TEST/upload", 204, true},
		{"download of a wrong size", "GET", "TEST/download?bytes=0", 400, false},
		{"upload to no test", "POST", "/api/test/nope/upload", 404, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := srvhandlerSequenceNew(t, Config{})
				test, want := s.begin(), 90*time.Second
				time.Sleep(75 * time.Second)
				if !tc.transfer {
					want = 105 * time.Second
				}
				w := s.ask(tc.method, strings.Replace(tc.path, "TEST", test, 1))
				start := s.test(test).start
				if r, wr := w.read.Sub(start), w.write.Sub(start); w.status != tc.status || r != want || wr != want {
					t.Errorf("status %d, may read until %v and write until %v after the test began; want %d and %v", w.status, r, wr, tc.status, want)
				}
			})
		})
	}
}

// The same limits, as a visitor with a stuck connection meets them.
func TestSequenceStuckConnections_srvhandler(t *testing.T) {
	run := func(name string, f func(t *testing.T, s srvhandlerSequenceSite, c net.Conn, r *bufio.Reader)) {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := srvhandlerSequenceNew(t, Config{})
				c, r := s.listen()()
				f(t, s, c, r)
			})
		})
	}
	run("a download nobody reads", func(t *testing.T, s srvhandlerSequenceSite, c net.Conn, r *bufio.Reader) {
		path := s.begin()
		test := s.test(path)
		time.Sleep(60 * time.Second)
		fmt.Fprintf(c, "GET %s/download?bytes=50000000 HTTP/1.1\r\nHost: x\r\n\r\n", path)
		if _, err := http.ReadResponse(r, nil); err != nil {
			t.Fatal(err)
		}
		time.Sleep(30*time.Second - time.Millisecond)
		synctest.Wait()
		s.wantTransfers("just before the test expires", test, 1)
		time.Sleep(time.Millisecond)
		synctest.Wait()
		s.wantTransfers("when it expires", test, 0)
	})
	run("an upload that stops coming", func(t *testing.T, s srvhandlerSequenceSite, c net.Conn, r *bufio.Reader) {
		path := s.begin()
		test := s.test(path)
		time.Sleep(50 * time.Second)
		fmt.Fprintf(c, "POST %s/upload HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nseven b", path)
		time.Sleep(40*time.Second - time.Millisecond)
		synctest.Wait()
		s.wantTransfers("just before the test expires", test, 1)
		time.Sleep(time.Millisecond)
		synctest.Wait()
		s.wantTransfers("when it expires", test, 0)
		if rest, _ := io.ReadAll(r); len(rest) > 0 {
			t.Errorf("answered an unfinished upload with %q", rest)
		}
		if got := test.received.Load(); got != 7 {
			t.Errorf("counted %d bytes; want the 7 that came", got)
		}
	})
	run("a WebSocket that stays silent", func(t *testing.T, s srvhandlerSequenceSite, c net.Conn, r *bufio.Reader) {
		path := s.begin()
		test := s.test(path)
		time.Sleep(50 * time.Second)
		fmt.Fprintf(c, "GET %s/socket/upload HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: a\r\n\r\n", path)
		if res, err := http.ReadResponse(r, nil); err != nil || res.StatusCode != 101 {
			t.Fatalf("handshake: %v, %v", res, err)
		}
		io.Copy(io.Discard, r)
		if got := time.Since(test.start); got != testLife {
			t.Errorf("hung up %v after the test began; want %v", got, testLife)
		}
		synctest.Wait()
		s.wantTransfers("afterwards", test, 0)
	})
	run("an answer nobody reads", func(t *testing.T, s srvhandlerSequenceSite, c net.Conn, r *bufio.Reader) {
		fmt.Fprint(c, "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n")
		time.Sleep(pageTimeout + time.Millisecond)
		if got, _ := io.ReadAll(r); len(got) > 0 {
			t.Errorf("after %v it still sent %q", pageTimeout, got)
		}
	})
	run("a visitor who goes away and comes back", func(t *testing.T, s srvhandlerSequenceSite, c net.Conn, r *bufio.Reader) {
		path := s.begin()
		dial := s.listen()
		fmt.Fprintf(c, "POST %s/upload HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nabc", path)
		synctest.Wait()
		s.wantTransfers("during it", s.test(path), 1)
		c.Close()
		synctest.Wait()
		s.wantTransfers("gone", s.test(path), 0)
		c, r = dial()
		if status, _ := srvhandlerSequenceRaw(t, c, r, "POST "+path+"/upload", "defg"); status != 204 {
			t.Errorf("the second upload got %d; want 204", status)
		}
		s.want("both parts count", "GET", path, 200, "{\"t\":0,\"bytes\":7}\n")
	})
	run("a connection kept for the next test", func(t *testing.T, s srvhandlerSequenceSite, c net.Conn, r *bufio.Reader) {
		for i := range 2 { // the first test's deadline mustn't end the second
			path := s.begin()
			if status, _ := srvhandlerSequenceRaw(t, c, r, "POST "+path+"/upload", "abc"); status != 204 {
				t.Errorf("round %d: upload got %d; want 204", i, status)
			}
			if status, body := srvhandlerSequenceRaw(t, c, r, "GET "+path+"/download?bytes=4", ""); status != 200 || body != string(payload[:4]) {
				t.Errorf("round %d: download got %d with %d bytes; want 200 with 4", i, status, len(body))
			}
			time.Sleep(testLife + time.Second)
		}
		if status, body := srvhandlerSequenceRaw(t, c, r, "GET /healthz", ""); status != 200 || body != "ok\n" {
			t.Errorf("health check: %d %q", status, body)
		}
	})
}

type srvhandlerSequencePanic struct{}

func (srvhandlerSequencePanic) Read([]byte) (int, error) { panic("boom") }

func TestSequencePanics_srvhandler(t *testing.T) {
	for _, name := range []string{"download", "upload"} {
		t.Run(name, func(t *testing.T) {
			s := srvhandlerSequenceNew(t, Config{})
			b := srvhandlerSequenceLog(t)
			test := s.begin("X-Forwarded-For", "203.0.113.77")
			var got any
			func() {
				defer func() { got = recover() }()
				if name == "upload" {
					s.serve(&srvhandlerSequenceWriter{}, "POST", test+"/upload", srvhandlerSequencePanic{})
				} else {
					s.serve(&srvhandlerSequenceWriter{onWrite: func([]byte) (int, error) { panic("boom") }}, "GET", test+"/download?bytes=5", nil)
				}
			}()
			if got != http.ErrAbortHandler {
				t.Errorf("passed on %v; want http.ErrAbortHandler, which Go doesn't log with the address", got)
			}
			// 192.0.2.1 is where httptest's requests come from.
			if text := b.String(); !strings.Contains(text, "panic: boom\n") || !strings.Contains(text, "handler.go") || strings.Contains(text, "192.0.2.1") {
				t.Errorf("the log needs the reason and the place, but no address:\n%s", text)
			}
			s.wantTransfers("afterwards", s.test(test), 0)
			s.want("the test goes on", "GET", test+"/download?bytes=0", 400, "bytes must be between 1 and 4294967296\n")
		})
	}
}

// Files that vanish while the server runs, as in an update, or never were there.
func TestSequenceMissingFiles_srvhandler(t *testing.T) {
	files := fstest.MapFS{"engine.js": {Data: []byte("run()")}, "privacy.html": {Data: []byte("policy")}}
	h, reg := newHandler(files, Config{})
	s := srvhandlerSequenceSite{t, h, reg}
	delete(files, "engine.js")
	delete(files, "privacy.html")
	s.want("removed later", "GET", "/engine.js", 200, "run()")
	s.want("removed later", "GET", "/privacy", 200, "policy")

	s = srvhandlerSequenceNew(t, Config{})
	s.want("never built", "GET", "/privacy", 404, "404 page not found\n")
	s.want("never built", "GET", "/", 404, "404 page not found\n")
	s.want("the rest works", "GET", "/healthz", 200, "ok\n")
	s.begin()
}

// srvhandlerSequenceMain runs the real program: this test binary, again.
func srvhandlerSequenceMain(t *testing.T, args ...string) (*exec.Cmd, *bufio.Reader) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestSequenceMain_srvhandler$")
	cmd.Env = append(os.Environ(), "SRVHANDLER_SEQUENCE_ARGS="+strings.Join(args, " "), "GORACE=atexit_sleep_ms=0")
	out, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
	return cmd, bufio.NewReader(out)
}

// srvhandlerSequenceUntil reads the program's log up to a line with this text.
func srvhandlerSequenceUntil(t *testing.T, log *bufio.Reader, text string) {
	t.Helper()
	var all string
	for !strings.Contains(all, text) {
		line, err := log.ReadString('\n')
		if all += line; err != nil {
			t.Fatalf("the log never said %q:\n%s", text, all)
		}
	}
}

// srvhandlerSequenceExit waits for the end and returns the rest of the log.
func srvhandlerSequenceExit(cmd *exec.Cmd, log *bufio.Reader) (int, string) {
	rest, _ := io.ReadAll(log)
	cmd.Wait()
	return cmd.ProcessState.ExitCode(), string(rest)
}

// srvhandlerSequencePorts returns different addresses nobody listens on.
func srvhandlerSequencePorts(t *testing.T, n int) (addrs []string) {
	t.Helper()
	for range n {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer l.Close() // only once all are chosen
		addrs = append(addrs, l.Addr().String())
	}
	return addrs
}

func TestSequenceMain_srvhandler(t *testing.T) {
	if args, ok := os.LookupEnv("SRVHANDLER_SEQUENCE_ARGS"); ok {
		os.Args = append([]string{"speedtest"}, strings.Fields(args)...)
		flag.CommandLine = flag.NewFlagSet("speedtest", flag.ExitOnError)
		main()
		return
	}
	free := srvhandlerSequencePorts(t, 2)
	for i, sig := range []syscall.Signal{syscall.SIGTERM, syscall.SIGINT} {
		t.Run(sig.String()+" ends an upload at once", func(t *testing.T) {
			t.Parallel()
			addr := free[i]
			cmd, out := srvhandlerSequenceMain(t, "-addr", addr)
			srvhandlerSequenceUntil(t, out, "listening on http://"+addr)
			var conn net.Conn
			eventually(t, "the server answers", func() (ok bool) {
				var err error
				conn, err = net.Dial("tcp", addr)
				return err == nil
			})
			if conn == nil {
				return
			}
			defer conn.Close()
			conn.SetDeadline(time.Now().Add(7 * time.Second))
			r := bufio.NewReader(conn)
			c := client{t: t, url: "http://" + addr}
			test := c.begin()
			fmt.Fprintf(conn, "POST %s/upload HTTP/1.1\r\nHost: x\r\nContent-Length: 6\r\n\r\nabc", test)
			eventually(t, "half the upload arrives", func() bool {
				_, _, body := c.do("GET", test, nil)
				return strings.Contains(body, `"bytes":3`)
			})
			cmd.Process.Signal(sig)
			srvhandlerSequenceUntil(t, out, "stopping")
			eventually(t, "newcomers are turned away", func() bool {
				late, err := net.Dial("tcp", addr)
				if err == nil {
					late.Close()
				}
				return err != nil
			})
			if res, err := http.ReadResponse(r, nil); err == nil {
				t.Errorf("half an upload was answered: %v", res)
			}
			if code, rest := srvhandlerSequenceExit(cmd, out); code != 0 || rest != "" {
				t.Errorf("exit code %d after logging %q; want 0 and nothing", code, rest)
			}
		})
	}
	taken, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { taken.Close() })
	sick := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }))
	t.Cleanup(sick.Close)
	well := httptest.NewServer(srvhandlerSequenceNew(t, Config{}).h)
	t.Cleanup(well.Close)
	for _, tc := range []struct {
		name string
		args []string
		code int
		says string
	}{
		{"its port is taken", []string{"-addr", taken.Addr().String()}, 1, "address already in use\n"},
		{"the private port is taken", []string{"-addr", "127.0.0.1:0", "-metrics-addr", taken.Addr().String()}, 1, "address already in use\n"},
		{"health check of a server that runs", []string{"-health", well.URL + "/healthz"}, 0, ""},
		{"health check of one that fails", []string{"-health", sick.URL}, 1, sick.URL + " answered 503 Service Unavailable\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cmd, out := srvhandlerSequenceMain(t, tc.args...)
			code, text := srvhandlerSequenceExit(cmd, out)
			if code != tc.code || !strings.Contains(text, tc.says) || tc.says == "" && text != "" {
				t.Errorf("exit code %d, log %q; want %d and %q", code, text, tc.code, tc.says)
			}
		})
	}
}
