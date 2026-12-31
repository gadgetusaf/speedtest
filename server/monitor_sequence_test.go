package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/iotest"
	"testing/synctest"
	"time"
)

// These tests are about order, time and failure on the private pages, in the
// health check and on the bench page. Inside synctest the clock starts at
// midnight UTC on 1 January 2000 and moves only when a test sleeps.

type srvmonitorSequenceWorld struct {
	t *testing.T
	*registry
}

func (w srvmonitorSequenceWorld) start(client string) string {
	w.t.Helper()
	id, no := w.begin(client, time.Now())
	if no != nil {
		w.t.Fatalf("%s was refused: %+v", client, no)
	}
	return id
}

// move counts data the way the transfers do.
func (w srvmonitorSequenceWorld) move(id string, sent, received int64) {
	if t := w.tests[id]; t != nil {
		t.sent.Add(sent)
		t.received.Add(received)
	}
	w.sent.Add(sent)
	w.received.Add(received)
}

func (w srvmonitorSequenceWorld) summary() string {
	t := w.totals(time.Now())
	return fmt.Sprintf("active %d, started %d, finished %d, stopped %d, today %d tests %d bytes", t.active, t.started, t.completed, t.unfinished, t.startedToday, t.today)
}

func srvmonitorSequenceGet(h http.Handler, path string) string {
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	return w.Body.String()
}

// srvmonitorSequenceRow returns what the status page says beside a label.
func srvmonitorSequenceRow(page, label string) string {
	for _, m := range regexp.MustCompile(`<th scope="row">(.*?)</th><td>(.*?)</td>`).FindAllStringSubmatch(page, -1) {
		if html.UnescapeString(m[1]) == label {
			return m[2]
		}
	}
	return "(no such row)"
}

func srvmonitorSequenceRows(t *testing.T, page string, want map[string]string) {
	t.Helper()
	for label, v := range want {
		if got := srvmonitorSequenceRow(page, label); got != v {
			t.Errorf("%s: page says %q, want %q", label, got, v)
		}
	}
}

func TestSequenceTotals_srvmonitor(t *testing.T) {
	const day = 24 * time.Hour
	for _, tc := range []struct {
		name   string
		limits Limits
		run    func(w srvmonitorSequenceWorld)
		want   string
	}{
		{"closed before any upload is stopped, not finished", Limits{}, func(w srvmonitorSequenceWorld) {
			id := w.start("a")
			w.move(id, 500, 0)
			w.finish(id)
		}, "active 0, started 1, finished 0, stopped 1, today 1 tests 500 bytes"},
		{"closed twice counts once", Limits{}, func(w srvmonitorSequenceWorld) {
			id := w.start("a")
			w.start("b")
			w.move(id, 0, 7)
			w.finish(id)
			w.finish(id)
		}, "active 1, started 2, finished 1, stopped 0, today 2 tests 7 bytes"},
		{"closed while a transfer is open", Limits{}, func(w srvmonitorSequenceWorld) {
			id := w.start("a")
			release, _ := w.transfer(w.tests[id])
			w.move(id, 0, 7)
			w.finish(id)
			w.received.Add(3) // the rest of the transfer
			release()
		}, "active 0, started 1, finished 1, stopped 0, today 1 tests 10 bytes"},
		{"quiet for 5 s is stopped", Limits{}, func(w srvmonitorSequenceWorld) {
			w.start("a")
			time.Sleep(idleAfter)
		}, "active 0, started 1, finished 0, stopped 1, today 1 tests 0 bytes"},
		{"quiet, then resumed, is running again", Limits{}, func(w srvmonitorSequenceWorld) {
			id := w.start("a")
			time.Sleep(4 * idleAfter)
			w.find(id, time.Now())
		}, "active 1, started 1, finished 0, stopped 0, today 1 tests 0 bytes"},
		{"a long transfer without other requests is running", Limits{}, func(w srvmonitorSequenceWorld) {
			w.transfer(w.tests[w.start("a")])
			time.Sleep(testLife - 1)
		}, "active 1, started 1, finished 0, stopped 0, today 1 tests 0 bytes"},
		{"a stuck transfer is stopped when its time is up", Limits{}, func(w srvmonitorSequenceWorld) {
			w.transfer(w.tests[w.start("a")])
			time.Sleep(testLife)
		}, "active 0, started 1, finished 0, stopped 1, today 1 tests 0 bytes"},
		{"closed after it was swept away stays stopped", Limits{}, func(w srvmonitorSequenceWorld) {
			id := w.start("a")
			w.move(id, 0, 7)
			time.Sleep(testLife)
			w.sweep(time.Now())
			w.finish(id)
		}, "active 0, started 1, finished 0, stopped 1, today 1 tests 7 bytes"},
		{"refused, then let in", Limits{MaxTests: 1}, func(w srvmonitorSequenceWorld) {
			id := w.start("a")
			w.begin("b", time.Now())
			w.begin("b", time.Now())
			w.move(id, 0, 7)
			w.finish(id)
			w.start("b")
		}, "active 1, started 2, finished 1, stopped 0, today 2 tests 7 bytes"},
		{"looking at the totals doesn't keep a test alive", Limits{}, func(w srvmonitorSequenceWorld) {
			w.start("a")
			for range 5 {
				w.totals(time.Now())
				time.Sleep(time.Second)
			}
		}, "active 0, started 1, finished 0, stopped 1, today 1 tests 0 bytes"},
		{"a test over midnight belongs to the day it began", Limits{DailyBytes: 1e12}, func(w srvmonitorSequenceWorld) {
			time.Sleep(day - 10*time.Second)
			id := w.start("a")
			w.move(id, 1000, 0)
			time.Sleep(10 * time.Second)
			w.sweep(time.Now())
			w.move(id, 0, 7)
			w.finish(id)
		}, "active 0, started 1, finished 1, stopped 0, today 0 tests 7 bytes"},
		{"started again today after days with nobody", Limits{DailyBytes: 1e12}, func(w srvmonitorSequenceWorld) {
			w.move(w.start("a"), 1000, 1000)
			time.Sleep(3*day + time.Hour)
			w.move(w.start("a"), 20, 1)
		}, "active 1, started 2, finished 0, stopped 1, today 1 tests 21 bytes"},
		{"the same day of the next month is another day", Limits{DailyBytes: 1e12}, func(w srvmonitorSequenceWorld) {
			w.move(w.start("a"), 1000, 1000)
			time.Sleep(31 * day)
		}, "active 0, started 1, finished 0, stopped 1, today 0 tests 0 bytes"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				w := srvmonitorSequenceWorld{t, newRegistry(tc.limits)}
				tc.run(w)
				if got := w.summary(); got != tc.want {
					t.Errorf("got  %s\nwant %s", got, tc.want)
				}
			})
		})
	}
}

// Each reading is followed by 100 bytes, so a reading shows what came before it.
func TestSequenceClock_srvmonitor(t *testing.T) {
	summer, winter := time.FixedZone("EDT", -4*3600), time.FixedZone("EST", -5*3600)
	at := func(d, h, m, s, ns int, z *time.Location) time.Time { return time.Date(2026, 11, d, h, m, s, ns, z) }
	for _, tc := range []struct {
		name  string
		times []time.Time
		want  []int64
	}{
		{"a day ends at midnight UTC and not a moment sooner",
			[]time.Time{at(1, 12, 0, 0, 0, time.UTC), at(1, 23, 59, 59, 999999999, time.UTC), at(2, 0, 0, 0, 0, time.UTC), at(2, 0, 0, 0, 1, time.UTC)},
			[]int64{0, 100, 0, 100}},
		{"local midnight and the hour repeated in autumn change nothing",
			[]time.Time{at(1, 0, 30, 0, 0, summer).Add(-time.Hour), at(1, 1, 30, 0, 0, summer), at(1, 1, 30, 0, 0, winter), at(1, 18, 59, 0, 0, winter), at(1, 19, 0, 0, 0, winter)},
			[]int64{0, 100, 200, 300, 0}},
		{"a clock set back within the day keeps the count",
			[]time.Time{at(1, 12, 0, 0, 0, time.UTC), at(1, 11, 0, 0, 0, time.UTC), at(1, 12, 0, 0, 0, time.UTC)},
			[]int64{0, 100, 200}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newRegistry(Limits{})
			var got []int64
			for _, now := range tc.times {
				got = append(got, g.totals(now).today)
				g.sent.Add(100)
			}
			if !slices.Equal(got, tc.want) {
				t.Errorf("bytes today at %v: %v, want %v", tc.times, got, tc.want)
			}
		})
	}

	t.Run("a reading from just before midnight that comes late", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000})
		midnight := at(2, 0, 0, 0, 0, time.UTC)
		g.totals(midnight.Add(-time.Hour))
		g.totals(midnight)
		g.begin("a", midnight)
		g.sent.Add(1000) // all of the day's allowance
		g.totals(midnight.Add(-time.Millisecond))
		got := g.totals(midnight.Add(time.Second))
		if got.today != 1000 || got.startedToday != 1 {
			t.Errorf("%d bytes and %d tests today, want 1000 and 1", got.today, got.startedToday)
		}
	})

	t.Run("without a daily limit, a test before the first sweep of the day", func(t *testing.T) {
		g := newRegistry(Limits{})
		midnight := at(2, 0, 0, 0, 0, time.UTC)
		g.sweep(midnight.Add(-20 * time.Second))
		g.begin("a", midnight.Add(10*time.Second))
		g.sweep(midnight.Add(40 * time.Second))
		if got := g.totals(midnight.Add(time.Minute)).startedToday; got != 1 {
			t.Errorf("%d tests today, want 1", got)
		}
	})
}

// Every limit is really hit, a different number of times each.
func TestSequenceRefusals_srvmonitor(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := srvmonitorSequenceWorld{t, newRegistry(Limits{MaxTests: 4, PerHour: 4, DailyBytes: 1000})}
		h := privateHandler(w.registry, "x")
		refused := func(client, want string, times int) {
			t.Helper()
			for range times {
				if _, no := w.begin(client, time.Now()); reason(no) != want {
					t.Fatalf("%s: refused with %q, want %q", client, reason(no), want)
				}
			}
		}
		for range 3 {
			w.start("a")
		}
		refused("a", "client_busy", 1)
		w.start("b")
		refused("c", "busy", 2)
		time.Sleep(idleAfter)
		w.start("a")
		refused("a", "hourly", 3)
		w.sent.Add(1000)
		refused("d", "daily", 4)
		time.Sleep(48 * time.Hour) // these count since the restart, not per day

		srvmonitorSequenceRows(t, srvmonitorSequenceGet(h, "/"), map[string]string{
			"Refused: server full":                       "2",
			"Refused: too many at once from one visitor": "1",
			"Refused: visitor's hourly limit":            "3",
			"Refused: daily data limit":                  "4",
			"Tests started":                              "5",
			"Tests today":                                "0",
		})
		want := `speedtest_tests_refused_total{reason="busy"} 2
speedtest_tests_refused_total{reason="client_busy"} 1
speedtest_tests_refused_total{reason="hourly"} 3
speedtest_tests_refused_total{reason="daily"} 4
`
		if got := srvmonitorSequenceGet(h, "/metrics"); !strings.Contains(got, want) {
			t.Errorf("metrics lack\n%s in\n%s", want, got)
		}
	})
}

// srvmonitorSequenceHijacker hands out one end of a pipe, whose deadlines follow the fake clock.
type srvmonitorSequenceHijacker struct {
	*httptest.ResponseRecorder
	conn net.Conn
}

func (h srvmonitorSequenceHijacker) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return h.conn, bufio.NewReadWriter(bufio.NewReader(h.conn), bufio.NewWriter(h.conn)), nil
}

func TestSequenceDropMonitors_srvmonitor(t *testing.T) {
	request := func() *http.Request {
		r := httptest.NewRequest("GET", "/api/monitor", nil)
		for k, v := range map[string]string{"Connection": "Upgrade", "Upgrade": "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ=="} {
			r.Header.Set(k, v)
		}
		return r
	}
	open := func(t *testing.T, g *registry, want int, when string) {
		t.Helper()
		line := fmt.Sprintf("\nspeedtest_monitors_active %d\n", want)
		if got := srvmonitorSequenceGet(privateHandler(g, "x"), "/metrics"); !strings.Contains(got, line) {
			t.Errorf("%s: metrics lack %q in\n%s", when, line, got)
		}
	}
	t.Run("a connection that can't be taken over isn't left open", func(t *testing.T) {
		a := &api{registry: newRegistry(Limits{})}
		w := httptest.NewRecorder()
		a.monitor(w, request())
		if w.Code != http.StatusInternalServerError || w.Body.String() != "this connection can't be upgraded\n" {
			t.Errorf("answered %d %q", w.Code, w.Body)
		}
		open(t, a.registry, 0, "afterwards")
	})
	t.Run("a computer that goes to sleep is dropped 30 s after its last beat", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			a := &api{registry: newRegistry(Limits{})}
			g := a.registry
			page, server := net.Pipe()
			defer page.Close()
			go a.monitor(srvmonitorSequenceHijacker{httptest.NewRecorder(), server}, request())
			go io.Copy(io.Discard, page)
			time.Sleep(29 * time.Second)
			open(t, g, 1, "after 29 s")
			page.Write(masked(opBinary, []byte{0}))
			time.Sleep(30*time.Second - 1)
			open(t, g, 1, "just under 30 s after a beat")
			time.Sleep(time.Second)
			open(t, g, 0, "31 s after a beat")
		})
	})
}

func TestSequenceStatusReload_srvmonitor(t *testing.T) {
	const day = 24 * time.Hour
	t.Run("time since the restart grows with each reload", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			time.Sleep(5 * time.Hour) // the clock's own start isn't the restart
			h := privateHandler(newRegistry(Limits{}), "x")
			restarted := time.Now()
			for _, c := range []struct {
				after time.Duration
				want  string
			}{{0, "0 min ago"}, {time.Hour - 1, "59 min ago"}, {time.Hour, "1 h 0 min ago"}, {2*day - 1, "47 h 59 min ago"}, {2 * day, "2 days ago"}} {
				time.Sleep(c.after - time.Since(restarted))
				if got := srvmonitorSequenceRow(srvmonitorSequenceGet(h, "/"), "Restarted"); got != c.want {
					t.Errorf("after %v: %q, want %q", c.after, got, c.want)
				}
			}
		})
	})
	t.Run("midnight empties today but not the totals", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			w := srvmonitorSequenceWorld{t, newRegistry(Limits{DailyBytes: 10e9})}
			w.openMonitor("a")
			h := privateHandler(w.registry, "x")
			id := w.start("a")
			w.move(id, 2e9, 5e8)
			w.finish(id)
			time.Sleep(day - 1)
			srvmonitorSequenceRows(t, srvmonitorSequenceGet(h, "/"), map[string]string{"Tests today": "1", "Data used today": "2.5 GB of 10.0 GB (25%)"})
			time.Sleep(1)
			page := srvmonitorSequenceGet(h, "/")
			srvmonitorSequenceRows(t, page, map[string]string{
				"Tests today": "0", "Data used today": "0 MB of 10.0 GB (0%)", "Drop monitors open": "1",
				"Tests started": "1", "Finished": "1", "Data sent to visitors": "2.0 GB", "Data received": "500 MB",
			})
			if !strings.Contains(page, `<progress max="100" value="0" `) {
				t.Errorf("the bar isn't empty:\n%s", page)
			}
		})
	})
	t.Run("a test that passes the daily limit goes on", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			w := srvmonitorSequenceWorld{t, newRegistry(Limits{MaxTests: 3, DailyBytes: 1e9})}
			h := privateHandler(w.registry, "x")
			id := w.start("a")
			w.move(id, 1.2e9, 1)
			w.begin("b", time.Now())
			want := map[string]string{"Running now": "1 of 3", "Data used today": "1.2 GB of 1.0 GB (120%)", "Refused: daily data limit": "1", "Stopped or failed": "0"}
			srvmonitorSequenceRows(t, srvmonitorSequenceGet(h, "/"), want)
			if w.find(id, time.Now()) == nil {
				t.Error("the running test was ended")
			}
			w.finish(id)
			srvmonitorSequenceRows(t, srvmonitorSequenceGet(h, "/"), map[string]string{"Running now": "0 of 3", "Finished": "1"})
		})
	})
	t.Run("a screen reader hears what the bar is, if there is one", func(t *testing.T) {
		const bar = `<progress max="100" value="0" aria-label="Share of today's data limit">`
		if page := srvmonitorSequenceGet(privateHandler(newRegistry(Limits{DailyBytes: 1}), "x"), "/"); !strings.Contains(page, bar) {
			t.Errorf("with a limit, the page lacks %s:\n%s", bar, page)
		}
		page := srvmonitorSequenceGet(privateHandler(newRegistry(Limits{}), "x"), "/")
		if strings.Contains(page, "<progress") {
			t.Errorf("a bar without a limit:\n%s", page)
		}
		srvmonitorSequenceRows(t, page, map[string]string{"Data used today": "0 MB, no limit set", "Running now": "0"})
	})
	t.Run("it reloads as often as it says, and fits a phone", func(t *testing.T) {
		page := srvmonitorSequenceGet(privateHandler(newRegistry(Limits{}), "x"), "/")
		for _, want := range []string{`<meta http-equiv="refresh" content="15">`, "This page refreshes every 15 seconds.", `<meta name="viewport" content="width=device-width, initial-scale=1">`} {
			if !strings.Contains(page, want) {
				t.Errorf("page lacks %s", want)
			}
		}
	})
}

// srvmonitorSequenceWriter calls a function before each write, and fails after some bytes.
type srvmonitorSequenceWriter struct {
	*httptest.ResponseRecorder
	before func()
	room   int
}

func (w *srvmonitorSequenceWriter) Write(b []byte) (int, error) {
	w.before()
	if len(b) > w.room {
		n, _ := w.ResponseRecorder.Write(b[:w.room])
		w.room = 0
		return n, syscall.EPIPE
	}
	w.room -= len(b)
	return w.ResponseRecorder.Write(b)
}

// Whoever reads the private pages slowly, or leaves, mustn't hold up visitors.
func TestSequencePrivatePagesInterrupted_srvmonitor(t *testing.T) {
	for _, path := range []string{"/", "/metrics"} {
		t.Run("slow reader of "+path, func(t *testing.T) {
			g := newRegistry(Limits{MaxTests: 1})
			writes, held := 0, 0
			w := &srvmonitorSequenceWriter{httptest.NewRecorder(), func() {
				writes++
				if !g.mu.TryLock() {
					held++
					return
				}
				g.mu.Unlock()
			}, 1 << 20}
			privateHandler(g, "x").ServeHTTP(w, httptest.NewRequest("GET", path, nil))
			if writes == 0 || held > 0 {
				t.Errorf("tests were locked out during %d of %d writes", held, writes)
			}
		})
		t.Run("reader who leaves halfway through "+path, func(t *testing.T) {
			g := newRegistry(Limits{MaxTests: 1})
			h := privateHandler(g, "x")
			whole := srvmonitorSequenceGet(h, path)
			w := &srvmonitorSequenceWriter{httptest.NewRecorder(), func() {}, len(whole) / 2}
			h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
			if got := w.Body.String(); got == whole || !strings.HasPrefix(whole, got) {
				t.Errorf("not cut off: %q", got)
			}
			if again := srvmonitorSequenceGet(h, path); again != whole {
				t.Errorf("the next reader got\n%s\nwant\n%s", again, whole)
			}
		})
	}
}

func TestSequenceAtOnce_srvmonitor(t *testing.T) {
	const visitors, each = 8, 50
	g := newRegistry(Limits{DailyBytes: 1e15})
	h := privateHandler(g, "x")
	var wg, looking sync.WaitGroup
	stop := make(chan struct{})
	looking.Go(func() {
		var last totals
		for {
			now := g.totals(time.Now())
			if now.completed+int64(now.active)+now.unfinished != now.started || now.started < last.started || now.completed < last.completed || now.today > now.sent+now.received {
				t.Errorf("totals don't add up: %+v, before that %+v", now, last)
				return
			}
			last = now
			srvmonitorSequenceGet(h, "/")
			select {
			case <-stop:
				return
			default:
			}
		}
	})
	for v := range visitors {
		wg.Go(func() {
			w := srvmonitorSequenceWorld{t, g}
			for i := range each {
				id, no := g.begin(fmt.Sprint(v), time.Now())
				if no != nil {
					t.Errorf("visitor %d refused: %+v", v, no)
					return
				}
				test := g.find(id, time.Now())
				if i%2 == 0 {
					test.received.Add(3)
					w.received.Add(3)
				}
				g.finish(id)
			}
		})
	}
	wg.Wait()
	close(stop)
	looking.Wait()
	got := g.totals(time.Now())
	if got.started != 400 || got.completed != 200 || got.unfinished != 200 || got.active != 0 || got.received != 600 {
		t.Errorf("in the end: %+v", got)
	}
}

type srvmonitorSequenceTransport func(*http.Request) (*http.Response, error)

func (f srvmonitorSequenceTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// srvmonitorSequenceBody never ends, and notes when it is closed.
type srvmonitorSequenceBody struct{ closed bool }

func (b *srvmonitorSequenceBody) Read(p []byte) (int, error) { return len(p), nil }
func (b *srvmonitorSequenceBody) Close() error               { b.closed = true; return nil }

func TestSequenceHealth_srvmonitor(t *testing.T) {
	const url = "http://health.test/healthz"
	// check runs one health check and returns how long it took.
	check := func(t *testing.T, f srvmonitorSequenceTransport) (time.Duration, error) {
		old := http.DefaultTransport
		http.DefaultTransport = f
		defer func() { http.DefaultTransport = old }()
		start := time.Now()
		err := checkHealth(url)
		return time.Since(start), err
	}
	answer := func(r *http.Request, status int, body io.ReadCloser) *http.Response {
		return &http.Response{StatusCode: status, Status: fmt.Sprintf("%d %s", status, http.StatusText(status)), Header: http.Header{}, Body: body, Request: r}
	}
	wait := func(r *http.Request, d time.Duration) error {
		select {
		case <-time.After(d):
			return nil
		case <-r.Context().Done():
			return r.Context().Err()
		}
	}
	timedOut := func(t *testing.T, took time.Duration, err error) {
		t.Helper()
		var e net.Error
		if took != 3*time.Second || !errors.As(err, &e) || !e.Timeout() {
			t.Errorf("after %v: %v; want a timeout after 3s", took, err)
		}
	}
	for name, f := range map[string]func(t *testing.T){
		"a server that hangs is given up on after 3 s": func(t *testing.T) {
			took, err := check(t, func(r *http.Request) (*http.Response, error) { return nil, wait(r, time.Hour) })
			timedOut(t, took, err)
		},
		"a redirect doesn't start the 3 s over": func(t *testing.T) {
			hops := 0
			took, err := check(t, func(r *http.Request) (*http.Response, error) {
				if err := wait(r, 2*time.Second); err != nil {
					return nil, err
				}
				hops++
				res := answer(r, http.StatusFound, http.NoBody)
				res.Header.Set("Location", fmt.Sprintf("/%d", hops))
				return res, nil
			})
			timedOut(t, took, err)
		},
		"a slow answer within 3 s is healthy": func(t *testing.T) {
			took, err := check(t, func(r *http.Request) (*http.Response, error) {
				if err := wait(r, 2900*time.Millisecond); err != nil {
					return nil, err
				}
				return answer(r, http.StatusOK, http.NoBody), nil
			})
			if err != nil || took != 2900*time.Millisecond {
				t.Errorf("after %v: %v", took, err)
			}
		},
		"an answer without end is healthy at once, and hung up on": func(t *testing.T) {
			body := &srvmonitorSequenceBody{}
			took, err := check(t, func(r *http.Request) (*http.Response, error) { return answer(r, http.StatusOK, body), nil })
			if err != nil || took != 0 || !body.closed {
				t.Errorf("after %v: %v, closed: %v", took, err, body.closed)
			}
		},
		"starting, failing, then up": func(t *testing.T) {
			body := &srvmonitorSequenceBody{}
			_, err := check(t, func(*http.Request) (*http.Response, error) { return nil, syscall.ECONNREFUSED })
			if !errors.Is(err, syscall.ECONNREFUSED) {
				t.Errorf("starting: %v", err)
			}
			_, err = check(t, func(r *http.Request) (*http.Response, error) {
				return answer(r, http.StatusServiceUnavailable, body), nil
			})
			if want := url + " answered 503 Service Unavailable"; err == nil || err.Error() != want || !body.closed {
				t.Errorf("failing: %v, want %s; closed: %v", err, want, body.closed)
			}
			if _, err = check(t, func(r *http.Request) (*http.Response, error) { return answer(r, http.StatusOK, http.NoBody), nil }); err != nil {
				t.Errorf("up: %v", err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) { synctest.Test(t, f) })
	}
}

// srvmonitorSequenceLog collects what is logged until the test ends.
func srvmonitorSequenceLog(t *testing.T) *strings.Builder {
	var b strings.Builder
	flags, out := log.Flags(), log.Writer()
	log.SetFlags(0)
	log.SetOutput(&b)
	t.Cleanup(func() { log.SetFlags(flags); log.SetOutput(out) })
	return &b
}

func TestSequenceBenchReports_srvmonitor(t *testing.T) {
	send := func(h http.Handler, body io.Reader) (int, string) {
		r := httptest.NewRequest("POST", "/api/report", body)
		r.Header.Set("User-Agent", "phone")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code, w.Body.String()
	}
	line := func(tag string) string { return `report {"agent":"phone","report":{"tag":"` + tag + `"}}` + "\n" }
	report := func(tag string) io.Reader { return strings.NewReader(`{"tag":"` + tag + `"}`) }

	for name, broken := range map[string]io.Reader{
		"a phone that loses its connection halfway": io.MultiReader(strings.NewReader(`{"tag":"lost"`), iotest.ErrReader(io.ErrUnexpectedEOF)),
		"a report that never stops":                 io.MultiReader(strings.NewReader(`{"tag":"`), strings.NewReader(strings.Repeat("x", 1<<20)), strings.NewReader(`"}`)),
		"a report without content":                  strings.NewReader(""),
	} {
		t.Run(name+" leaves no trace", func(t *testing.T) {
			logged, h := srvmonitorSequenceLog(t), withBench(http.NotFoundHandler())
			if status, body := send(h, broken); status != http.StatusBadRequest || body != "invalid report\n" {
				t.Errorf("answered %d %q", status, body)
			}
			if status, body := send(h, report("next")); status != http.StatusNoContent || body != "" {
				t.Errorf("the next one was answered %d %q", status, body)
			}
			if got := logged.String(); got != line("next") {
				t.Errorf("logged %q, want only %q", got, line("next"))
			}
		})
	}
	t.Run("many at once are logged whole, once each", func(t *testing.T) {
		logged, h := srvmonitorSequenceLog(t), withBench(http.NotFoundHandler())
		var wg sync.WaitGroup
		var want []string
		for i := range 30 {
			tag := fmt.Sprintf("%02d", i)
			want = append(want, line(tag))
			wg.Go(func() {
				if status, _ := send(h, report(tag)); status != http.StatusNoContent {
					t.Errorf("report %s: answered %d", tag, status)
				}
			})
		}
		wg.Wait()
		got := slices.Sorted(strings.Lines(logged.String()))
		if !slices.Equal(got, want) {
			t.Errorf("logged %q\nwant %q", got, want)
		}
	})
	t.Run("the bench works while the server is full, and takes no place itself", func(t *testing.T) {
		logged := srvmonitorSequenceLog(t)
		a := &api{registry: newRegistry(Limits{MaxTests: 1})}
		g, h := a.registry, withBench(http.HandlerFunc(a.create))
		post := func() int {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest("POST", "/api/test", nil))
			return w.Code
		}
		if status := post(); status != http.StatusCreated {
			t.Fatalf("first test: %d", status)
		}
		if page := srvmonitorSequenceGet(h, "/bench"); page != benchPage {
			t.Errorf("bench page: %q", page)
		}
		if status, _ := send(h, report("full")); status != http.StatusNoContent || logged.String() != line("full") {
			t.Errorf("report: %d, logged %q", status, logged)
		}
		if status := post(); status != http.StatusServiceUnavailable {
			t.Errorf("second test: %d", status)
		}
		if got := g.totals(time.Now()); got.started != 1 || got.refused[0] != 1 {
			t.Errorf("totals: %+v", got)
		}
	})
}

// The bench page's own script, run in node with a pretend page around it.
func TestSequenceBenchPage_srvmonitor(t *testing.T) {
	const pretend = `
const [src, name] = process.argv.slice(1);
const test = { ok: true, engine: true, gone: false, search: "?tag=t1", ...JSON.parse(name) };
const seen = { runs: 0, busy: null, reports: [], failed: "" };
let done;
const out = { textContent: "Ready" };
const button = { disabled: false, click() {
  if (!this.disabled) done = this.onclick().catch((e) => { seen.failed = String(e); });
} };
const document = { hidden: false, getElementById: (id) => ({ out, run: button })[id] };
const runSpeedTest = async ({ onProgress }) => {
  seen.runs++;
  onProgress({ phase: "ping", value: 1.234 });
  await null;
  button.click(); // an impatient visitor
  seen.busy = out.textContent;
  if (!test.engine) throw new Error("offline");
  return { ping: 5 };
};
const fetch = async (url, { method, body }) => {
  if (test.gone) throw new TypeError("Failed to fetch");
  seen.reports.push(method + " " + url + " " + body);
  return { ok: test.ok };
};
new Function("runSpeedTest", "location", "document", "fetch", src)(runSpeedTest, { search: test.search }, document, fetch);
if (!test.search.includes("auto")) button.click();
await done;
console.log(JSON.stringify({ ...seen, text: out.textContent, disabled: button.disabled }));
`
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("needs node")
	}
	_, script, _ := strings.Cut(benchPage, `<script type="module">`)
	script, _, _ = strings.Cut(script, "</script>")
	script, found := strings.CutPrefix(strings.TrimSpace(script), `import { runSpeedTest } from "/engine.js";`)
	if !found {
		t.Fatalf("the script begins differently: %s", script)
	}
	type outcome struct {
		Runs     int
		Busy     string
		Reports  []string
		Failed   string
		Text     string
		Disabled bool
	}
	const good = `POST /api/report {"tag":"t1","hidden":false,"result":{"ping":5},"live":{"ping":[1.23],"download":[],"upload":[]},"took":{}}`
	for _, tc := range []struct {
		name, how string
		want      outcome
	}{
		{"a second click during a run does nothing, and then it can run again", `{}`,
			outcome{1, "ping 1.2", []string{good}, "", "{\n  \"ping\": 5\n}\n\nSent. Thank you!", false}},
		{"a run that starts by itself and fails is reported too", `{"engine":false,"search":"?auto&tag=t2"}`,
			outcome{1, "ping 1.2", []string{`POST /api/report {"tag":"t2","hidden":false,"error":"offline","live":{"ping":[1.23],"download":[],"upload":[]},"took":{}}`}, "", "\"offline\"\n\nSent. Thank you!", false}},
		{"a report the server turns down", `{"ok":false}`,
			outcome{1, "ping 1.2", []string{good}, "", "{\n  \"ping\": 5\n}\n\nCould not send the report.", false}},
		{"a server that is gone when the report is sent", `{"gone":true}`,
			outcome{1, "ping 1.2", []string{}, "", "{\n  \"ping\": 5\n}\n\nCould not send the report.", false}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := exec.Command(node, "--input-type=module", "-e", pretend, "--", script, tc.how)
			cmd.Stderr = os.Stderr
			b, err := cmd.Output()
			if err != nil {
				t.Fatalf("node: %v", err)
			}
			var got outcome
			if err := json.Unmarshal(b, &got); err != nil {
				t.Fatalf("%v in %s", err, b)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Errorf("got  %+v\nwant %+v", got, tc.want)
			}
		})
	}
}
