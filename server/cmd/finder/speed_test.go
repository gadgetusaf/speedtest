package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// The numbers are those of engine/stats.test.ts: both must measure alike.
// 1 Mbps is 125 bytes per ms.
func rise(from, to, bytes, mbps float64) (s []sample) {
	for t := from; t <= to; t += 100 {
		s = append(s, sample{T: t, Bytes: bytes + (t-from)*125*mbps})
	}
	return s
}

func TestStatsLikeThePage(t *testing.T) {
	ramp := rise(300, 1200, 1000, 10)
	steady := rise(1300, 5000, ramp[len(ramp)-1].Bytes+125_000, 100)
	idle := []sample{{T: 0}, {T: 100}, {T: 200}}
	moving := rise(0, 2000, 0, 100)
	for name, c := range map[string]struct {
		s            []sample
		warmup, want float64
		err          error
	}{
		"ignores idle time and warm-up":   {append(append(idle, ramp...), steady...), 1100, 100, nil},
		"includes stalls after warm-up":   {append(moving, rise(2100, 4000, moving[len(moving)-1].Bytes, 0)...), 1000, 100.0 / 3, nil},
		"nothing":                         {nil, 0, 0, errNoData},
		"nothing arrived":                 {rise(0, 1000, 0, 0), 0, 0, errNoData},
		"shorter than the warm-up":        {rise(0, 1000, 0, 10), 2000, 0, errShort},
		"one sample at the warm-up's end": {rise(0, 1000, 0, 10), 1000, 0, errShort},
	} {
		if got, err := throughput(c.s, c.warmup); err != c.err || math.Abs(got-c.want) > 1e-9 {
			t.Errorf("%s: %v, %v", name, got, err)
		}
	}
	if e := elapsed([]sample{{T: 0}, {T: 500}, {T: 900, Bytes: 5}}); e != 400 {
		t.Errorf("elapsed %v", e)
	}
	if e := elapsed([]sample{{T: 0}}); e != 0 {
		t.Errorf("elapsed %v without data", e)
	}
	// Recorded on an iPhone over a VPN.
	l, err := latencyOf([]float64{29, 28, 27, 29, 33, 125, 29, 29, 27, 30, 89, 95, 29, 94, 29, 28, 29, 79, 29, 87})
	if want := (latency{median: 29, min: 27, max: 125, jitter: 1, spikes: 6, count: 20}); err != nil || l != want {
		t.Errorf("%+v, %v", l, err)
	}
	l, err = latencyOf([]float64{10, 14, 12, 16})
	if want := (latency{median: 13, min: 10, max: 16, jitter: 2, count: 4}); err != nil || l != want {
		t.Errorf("%+v, %v", l, err)
	}
	if _, err := latencyOf(nil); err == nil {
		t.Error("made up a ping")
	}
}

// fakeSite is a speed test site on a line of a known speed, on a made-up clock.
type fakeSite struct {
	down, up float64 // Mbps
	ping     time.Duration
	stops    bool // for 0.3 seconds every 2, so that no test ends early
	// Tests set these to misbehave; true means that they answered.
	odd func(w http.ResponseWriter, r *http.Request, what string) bool

	mu       sync.Mutex
	begun    time.Time
	received atomic.Int64
	asked    []string
	paths    map[string]bool
	busy     atomic.Int64 // transfers going on
	most     atomic.Int64
	ended    atomic.Int64 // tests
}

// since is how long ago the test began. A transfer of the one before may still ask.
func (f *fakeSite) since() time.Duration {
	f.mu.Lock()
	defer f.mu.Unlock()
	return time.Since(f.begun)
}

// wait is the time that a piece of data takes.
func (f *fakeSite) wait(each time.Duration) {
	time.Sleep(each)
	if in := f.since() % (2 * time.Second); f.stops && in < 300*time.Millisecond {
		time.Sleep(300*time.Millisecond - in)
	}
}

func (f *fakeSite) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	what := strings.TrimPrefix(r.Method+" "+strings.TrimPrefix(r.URL.Path, "/api/test"), " ")
	f.mu.Lock()
	f.asked = append(f.asked, what)
	if r.URL.RawQuery != "" && r.Method == http.MethodDelete {
		f.asked[len(f.asked)-1] += "?" + r.URL.RawQuery
	}
	f.mu.Unlock()
	if r.ProtoMajor != 1 {
		panic("not HTTP/1.1")
	}
	if f.odd != nil && f.odd(w, r, what) {
		return
	}
	now := f.ended.Load()
	const each = 10 * time.Millisecond
	share := func(mbps float64) int { return int(mbps * 1e6 / 8 * each.Seconds() / streams) }
	transfer := func() func() {
		n := f.busy.Add(1)
		if n > f.most.Load() {
			f.most.Store(n)
		}
		return func() { f.busy.Add(-1) }
	}
	switch what {
	case "POST ":
		f.mu.Lock()
		f.begun = time.Now()
		f.mu.Unlock()
		f.received.Store(0)
		w.WriteHeader(http.StatusCreated)
		io.WriteString(w, `{"id":"0123abcd"}`)
	case "GET /0123abcd":
		time.Sleep(f.ping)
		fmt.Fprintf(w, `{"t":%v,"bytes":%d}`, float64(f.since().Microseconds())/1000, f.received.Load())
	case "GET /0123abcd/download":
		defer transfer()()
		n, _ := strconv.Atoi(r.URL.Query().Get("bytes"))
		w.Header().Set("Content-Length", strconv.Itoa(n))
		for b := make([]byte, share(f.down)); n > 0 && f.ended.Load() == now; n -= len(b) {
			f.wait(each)
			if _, err := w.Write(b[:min(n, len(b))]); err != nil {
				return
			}
			w.(http.Flusher).Flush()
		}
	case "POST /0123abcd/upload":
		defer transfer()()
		for b := make([]byte, share(f.up)); f.ended.Load() == now; {
			f.wait(each)
			n, err := io.ReadFull(r.Body, b)
			if f.ended.Load() == now {
				f.received.Add(int64(n))
			}
			if err == io.EOF || err == io.ErrUnexpectedEOF {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			if err != nil {
				return
			}
		}
	case "DELETE /0123abcd":
		f.ended.Add(1) // a real site cuts what is under way
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

// madeUpTime makes stopwatches go by the made-up clock. Windows' own doesn't know it.
func madeUpTime(t *testing.T) {
	was := stopwatch
	t.Cleanup(func() { stopwatch = was })
	stopwatch = func() func() time.Duration {
		begun := time.Now()
		return func() time.Duration { return time.Since(begun) }
	}
}

func (f *fakeSite) dial(t *testing.T) dial {
	madeUpTime(t)
	return httptest.NewTestServer(t, f).Client().Transport.(*http.Transport).DialContext
}

// endedWith is how the test was ended. A transfer that was cut off just before can still arrive
// after that, so it isn't always the last request.
func (f *fakeSite) endedWith() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var ends []string
	for _, a := range f.asked {
		if strings.HasPrefix(a, "DELETE ") {
			ends = append(ends, a)
		}
	}
	return strings.Join(ends, " and ")
}

func TestMeasuresTheLine(t *testing.T) {
	for _, c := range [][2]float64{{100, 20}, {8, 1}, {2.5, 40}} {
		t.Run(fmt.Sprint(c), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := &fakeSite{down: c[0], up: c[1], ping: 20 * time.Millisecond}
				begun := time.Now()
				r, down, up, err := measure(t.Context(), "http://x.example/healthz?a#b", 0, f.dial(t))
				if err != nil {
					t.Fatal(err)
				}
				if math.Abs(r.Down/c[0]-1) > 0.03 || math.Abs(r.Up/c[1]-1) > 0.03 {
					t.Errorf("measured %v and %v", r.Down, r.Up)
				}
				if math.Abs(r.Ping-20) > 1 || r.Jitter > 1 || math.Abs(r.DownPing-20) > 1 || math.Abs(r.UpPing-20) > 1 {
					t.Errorf("pings: %+v", r)
				}
				if took := time.Since(begun); took < 15*time.Second || took > 21*time.Second {
					t.Errorf("took %s", took)
				}
				if r.Data != down+up || float64(down) < c[0]*0.6e6 || float64(up) < c[1]*0.6e6 {
					t.Errorf("counted %d, %d and %d bytes", r.Data, down, up)
				}
				if f.endedWith() != "DELETE /0123abcd" || f.most.Load() != streams {
					t.Errorf("ended with %q, %d transfers at once", f.endedWith(), f.most.Load())
				}
			})
		})
	}
}

func TestTheSiteRefuses(t *testing.T) {
	for body, want := range map[string]string{
		`{"reason":"busy","retryAfter":30}`:         "the site is busy with other tests",
		`{"reason":"hourly","retryAfter":1e300}`:    "the site allows no more tests from this home for now",
		`{"reason":"blocked","retryAfter":-5}`:      "the site doesn't allow tests from here",
		`{"reason":"\u001b[31mbuy","retryAfter":1}`: "the site refused the test",
	} {
		synctest.Test(t, func(t *testing.T) {
			f := &fakeSite{odd: func(w http.ResponseWriter, _ *http.Request, _ string) bool {
				w.WriteHeader(http.StatusTooManyRequests)
				io.WriteString(w, body)
				return true
			}}
			_, _, _, err := measure(t.Context(), "http://x.example", 0, f.dial(t))
			no, ok := err.(refusedTest)
			if !ok || err.Error() != want || no.after < time.Second || no.after > 24*time.Hour {
				t.Errorf("%s: %v, %+v", body, err, no)
			}
			if len(f.asked) != 1 {
				t.Errorf("asked %q", f.asked)
			}
		})
	}
}

// Whatever the site does, a test ends soon, as an error without any address in it.
func TestHostileSites(t *testing.T) {
	const secret = "http://user:secret@x.example"
	says := func(status int, body string) func(http.ResponseWriter) {
		return func(w http.ResponseWriter) { w.WriteHeader(status); io.WriteString(w, body) }
	}
	hang := func(http.ResponseWriter) { time.Sleep(time.Hour) }
	const begin, ask, get, put = "POST ", "GET /0123abcd", "GET /0123abcd/download", "POST /0123abcd/upload"
	for name, c := range map[string]struct {
		on    string
		do    func(http.ResponseWriter)
		after int // answers as usual before
		want  error
	}{
		"another site":            {begin, says(404, "nothing here"), 0, errNotSite},
		"a page instead":          {begin, says(200, "<html>"), 0, errNotSite},
		"an error page":           {begin, says(502, "<html>"), 0, statusError(502)},
		"a number that leads off": {begin, says(201, `{"id":"../../x?"}`), 0, errNotSite},
		"a number without end":    {begin, says(201, `{"id":"`+strings.Repeat("a", 1<<20)+`"}`), 0, errNotSite},
		"a redirect":              {begin, func(w http.ResponseWriter) { w.Header().Set("Location", "http://evil.example/"); w.WriteHeader(307) }, 0, statusError(307)},
		"pings hang":              {ask, hang, 0, nil},
		"pings are nonsense":      {ask, says(200, `[]`), 0, errDamaged},
		"no such test":            {ask, says(404, ``), 3, statusError(404)},
		"downloads are refused":   {get, says(429, ``), 0, statusError(429)},
		"downloads are empty":     {get, says(200, ``), 0, nil},
		"downloads lead off":      {get, func(w http.ResponseWriter) { w.Header().Set("Location", "http://evil.example/"); w.WriteHeader(302) }, 0, statusError(302)},
		"downloads hang":          {get, hang, 0, errStalled},
		"downloads are cut off":   {get, func(w http.ResponseWriter) { w.Write(make([]byte, 1<<20)); w.(http.Flusher).Flush(); hang(w) }, 0, errCutOff},
		"uploads are refused":     {put, says(413, ``), 0, statusError(413)},
		"uploads hang":            {put, hang, 0, errStalled},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var n atomic.Int64
				f := &fakeSite{down: 10, up: 10, odd: func(w http.ResponseWriter, r *http.Request, what string) bool {
					if what != c.on || int(n.Add(1)) <= c.after {
						return false
					}
					c.do(w)
					return true
				}}
				begun := time.Now()
				_, _, _, err := measure(t.Context(), secret, 0, f.dial(t))
				if err == nil || c.want != nil && err != c.want {
					t.Errorf("got %v, want %v", err, c.want)
				}
				if s := fmt.Sprint(err); strings.Contains(s, "x.example") || strings.Contains(s, "secret") || strings.Contains(s, "user") {
					t.Errorf("shows the address: %s", s)
				}
				if took := time.Since(begun); took > 90*time.Second {
					t.Errorf("took %s", took)
				}
				if c.on != begin && f.endedWith() != "DELETE /0123abcd?failed" {
					t.Errorf("ended with %q", f.endedWith())
				}
				time.Sleep(2 * time.Hour) // for those that hang
			})
		})
	}
}

// The site's own count decides an upload, so it must be possible.
func TestDamagedReports(t *testing.T) {
	for name, report := range map[string]func(ms float64, n int64) string{
		"more than was sent": func(ms float64, n int64) string { return fmt.Sprintf(`{"t":%v,"bytes":%d}`, ms, n+1<<40) },
		"backwards":          func(ms float64, n int64) string { return fmt.Sprintf(`{"t":%v,"bytes":%d}`, ms, max(0, 5e6-n)) },
		"time goes back":     func(ms float64, n int64) string { return fmt.Sprintf(`{"t":%v,"bytes":%d}`, 1e6-ms, n) },
		"time jumps":         func(ms float64, n int64) string { return fmt.Sprintf(`{"t":%v,"bytes":%d}`, ms*50, n) },
		"time stands still":  func(ms float64, n int64) string { return fmt.Sprintf(`{"t":5,"bytes":%d}`, n) },
		"huge":               func(ms float64, n int64) string { return `{"t":1e999,"bytes":0}` },
		"negative":           func(ms float64, n int64) string { return `{"t":-1,"bytes":-1}` },
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := &fakeSite{down: 10, up: 10}
				var uploads atomic.Bool
				f.odd = func(w http.ResponseWriter, _ *http.Request, what string) bool {
					if what == "POST /0123abcd/upload" {
						uploads.Store(true)
					}
					if what != "GET /0123abcd" || !uploads.Load() && name != "huge" && name != "negative" {
						return false
					}
					io.WriteString(w, report(float64(f.since().Milliseconds()), f.received.Load()))
					return true
				}
				begun := time.Now()
				if r, _, _, err := measure(t.Context(), "http://x.example", 0, f.dial(t)); err == nil {
					t.Errorf("believed it: %+v", r)
				}
				if took := time.Since(begun); took > 90*time.Second {
					t.Errorf("took %s", took)
				}
			})
		})
	}
}

// Behind a full download queue an answer comes seconds after the site wrote it. The next one,
// from an empty queue, then seems to be from the future.
func TestALateAnswerIsNoSleep(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fakeSite{down: 10, up: 10}
		var asked atomic.Int64
		f.odd = func(w http.ResponseWriter, _ *http.Request, what string) bool {
			if what != "GET /0123abcd" || f.busy.Load() == 0 || f.received.Load() == 0 || asked.Add(1) != 5 {
				return false
			}
			text := fmt.Sprintf(`{"t":%d,"bytes":%d}`, f.since().Milliseconds(), f.received.Load())
			time.Sleep(3 * time.Second)
			io.WriteString(w, text)
			return true
		}
		r, _, _, err := measure(t.Context(), "http://x.example", 0, f.dial(t))
		if err != nil || r.Up < 9 || r.Up > 11 {
			t.Errorf("got %+v, %v, want 10 Mbps", r, err)
		}
		if asked.Load() < 5 {
			t.Error("no answer was late")
		}
	})
}

func TestStoppingATest(t *testing.T) {
	for _, after := range []time.Duration{100 * time.Millisecond, 9 * time.Second, 15 * time.Second, 21 * time.Second} {
		synctest.Test(t, func(t *testing.T) {
			f := &fakeSite{down: 50, up: 50, ping: time.Millisecond, stops: true}
			ctx, cancel := context.WithTimeout(t.Context(), after)
			defer cancel()
			begun := time.Now()
			_, down, up, err := measure(ctx, "http://x.example", 0, f.dial(t))
			if err != errStopped || f.endedWith() != "DELETE /0123abcd?stopped" || time.Since(begun) > after+time.Second {
				t.Errorf("after %s: %v, %q, took %s", after, err, f.endedWith(), time.Since(begun))
			}
			if after > 3*time.Second && down == 0 || after > 15*time.Second && up == 0 {
				t.Errorf("after %s: its data isn't counted: %d, %d", after, down, up)
			}
		})
	}
}

func TestATestKeepsToItsData(t *testing.T) {
	for _, most := range []int64{20e6, 130e6} { // the download uses about 105 MB
		synctest.Test(t, func(t *testing.T) {
			f := &fakeSite{down: 100, up: 100, ping: time.Millisecond, stops: true}
			_, down, up, err := measure(t.Context(), "http://x.example", most, f.dial(t))
			// What is on its way when it stops still arrives.
			if err != errTooMuch || down+up < most || down+up > most+3e6 {
				t.Errorf("limit %d: %v, used %d", most, err, down+up)
			}
		})
	}
}

// A connection that breaks is opened again, as on the page.
func TestAConnectionBreaks(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var broken atomic.Int64
		f := &fakeSite{down: 100, up: 100, ping: time.Millisecond}
		f.odd = func(w http.ResponseWriter, _ *http.Request, what string) bool {
			if strings.HasSuffix(what, "load") && broken.Add(1) <= 2 {
				panic(http.ErrAbortHandler)
			}
			return false
		}
		r, _, _, err := measure(t.Context(), "http://x.example", 0, f.dial(t))
		if err != nil || math.Abs(r.Down-100) > 5 {
			t.Errorf("%+v, %v", r, err)
		}
	})
}

func TestFinderTest(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fakeSite{down: 40, up: 10, ping: 10 * time.Millisecond}
		by := f.dial(t)
		var text, raw strings.Builder
		if err := testNow(t.Context(), "http://x.example/healthz", false, &text, by); err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{"Download  40 Mbps", "Upload    10", "Ping      10 ms, 10 ms while downloading"} {
			if !strings.Contains(text.String(), want) && !(want == "Upload    10" && strings.Contains(text.String(), "Upload    9.")) {
				t.Errorf("no %q in\n%s", want, &text)
			}
		}
		if err := testNow(t.Context(), "http://x.example/healthz", true, &raw, by); err != nil {
			t.Fatal(err)
		}
		var r speedTest
		if err := json.Unmarshal([]byte(raw.String()), &r); err != nil || !r.good() || r.Home != "unknown" {
			t.Errorf("%v: %s", err, &raw)
		}
	})
}

func TestTestOptions(t *testing.T) {
	for _, args := range [][]string{
		{"test"}, {"run", "-tests=4"}, {"run", "-site=https://x.example", "-tests=25"}, {"run", "-site=https://x.example", "-tests=-1"},
		{"install", "-site=https://x.example", "-tests=1", "-monthly-gb=-1"}, {"run", "-site=https://x.example", "-tests=1", "-monthly-gb=NaN"},
		{"install", "-site=https://x.example", "-tests=1", "-monthly-gb=Inf"},
	} {
		// Each is refused before anything starts.
		if err := start(args); err == nil || !strings.Contains(err.Error(), "-tests must") && !strings.Contains(err.Error(), "-monthly-gb must") && !strings.Contains(err.Error(), "need -site") {
			t.Errorf("%q: %v", args, err)
		}
	}
}

func TestOrigin(t *testing.T) {
	for in, want := range map[string]string{
		"https://speedtest.example.com/healthz": "https://speedtest.example.com",
		"http://[::1]:8080/a/b?c=d#e":           "http://[::1]:8080",
		"https://me:pw@x.example/":              "https://me:pw@x.example",
		"ftp://x.example/":                      "",
		"https://":                              "",
	} {
		if got, err := origin(in); got != want || (err != nil) != (want == "") {
			t.Errorf("%s: %q, %v", in, got, err)
		}
	}
}

// In a queue of ten seconds, the second count comes later than the whole test should take.
func TestOneCountAfterTheWarmUpIsNotEnough(t *testing.T) {
	s := []sample{{T: 0}, {T: 100, Bytes: 1000}, {T: 13000, Bytes: 3e6}}
	if enough(s, nil, false) {
		t.Error("ended with nothing to compare")
	}
	s = append(s, sample{T: 25000, Bytes: 6e6})
	if !enough(s, nil, false) {
		t.Error("went on")
	}
	if mbps, err := throughput(s, warmup); err != nil || mbps != 2 {
		t.Errorf("got %v, %v", mbps, err)
	}
}
