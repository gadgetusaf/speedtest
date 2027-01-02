package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// home is a made-up home with a finder that tests the speed. All of it runs on the
// made-up clock.
type home struct {
	t      *testing.T
	net    *fakeNet
	c      *fakeCounter // nil if the router doesn't count
	dir    string
	perDay int
	most   int64
	seed   uint64
	speed  func(t time.Duration) (down, up float64) // of the line
	fails  func(t time.Duration) error
	long   time.Duration                                         // of a test
	how    connection                                            // of the finder's computer
	visit  func(ctx context.Context, address, text string) error // of alerts, if they are on

	begun  time.Time
	mu     sync.Mutex    // for said and last
	last   time.Duration // when the last test began; 0 if none runs
	n      notes
	said   []string
	tests  []time.Duration // when each began, also those that failed
	onRun  func()
	quit   func() bool
	missed bool // the router's counter doesn't notice our tests
	calm   bool // nothing ever breaks, so nobody needs to watch, which takes long
}

type homeJournal struct {
	*home
	*store
}

func (j homeJournal) outage(o outage)             { j.n.outage(o); j.store.outage(o) }
func (j homeJournal) hour(h hour)                 { j.n.hour(h); j.store.hour(h) }
func (j homeJournal) now(hour, ...*outage)        {} // a file a minute takes long, and other tests check it
func (j homeJournal) say(format string, a ...any) { j.store.say(format, a...) }
func (h *home) luck() float64 {
	h.seed = h.seed*6364136223846793005 + 1442695040888963407
	return float64(h.seed>>12) / (1 << 52)
}
func (h *home) wired() connection    { return cmp.Or(h.how, connection{How: unsure}) }
func (h *home) since() time.Duration { return time.Since(h.begun) }
func (h *home) saidAny(part string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.ContainsFunc(h.said, func(s string) bool { return strings.Contains(s, part) })
}

func (h *home) test(ctx context.Context, most int64) (r speedTest, down, up int64, err error) {
	h.tests = append(h.tests, h.since())
	h.runs(h.since())
	defer h.runs(0)
	if h.onRun != nil {
		h.onRun()
	}
	if h.fails != nil {
		if err := h.fails(h.since()); err != nil {
			return r, 0, 0, err
		}
	}
	d, u := h.speed(h.since())
	down, up = int64(d*1.25e6), int64(u*1.25e6)
	half := func(n int64, count func()) error {
		select {
		case <-ctx.Done():
			return errStopped
		case <-time.After(h.long / 2):
		}
		if h.c != nil && !h.missed {
			count()
		}
		return nil
	}
	if half(down, func() { h.c.add(float64(down)*1.05, 0) }) != nil {
		return r, down / 2, 0, errStopped
	}
	if half(up, func() { h.c.add(0, float64(up)*1.05) }) != nil {
		return r, down, up / 2, errStopped
	}
	return speedTest{Down: d, Up: u, Ping: 10, Data: down + up}, down, up, nil
}

// live runs the finder for that long, as "finder run" does.
func (h *home) live(length time.Duration) {
	h.t.Helper()
	if h.begun.IsZero() {
		h.begun = time.Now()
		h.net.start = h.begun
		if h.c != nil {
			h.c.begun = h.begun
		}
		if h.speed == nil {
			h.speed = func(time.Duration) (float64, float64) { return 100, 20 }
		}
		if h.long == 0 {
			h.long = 25 * time.Second
		}
		if h.dir == "" {
			h.dir = h.t.TempDir()
		}
	}
	s, unlock, err := openStore(h.dir, func(l string) {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.said = append(h.said, l)
	})
	if err != nil {
		h.t.Fatal(err)
	}
	defer unlock()
	b := &beside{}
	told := openAlerts(h.dir, s.say)
	if h.visit != nil {
		told.visit = h.visit
	}
	r, _ := load(h.dir, time.Now())
	b.past.add(r.Tests...)
	tt := &tester{perDay: h.perDay, most: h.most, dir: h.dir, b: b, say: s.say, save: s.speed, alerts: told, luck: h.luck, how: h.wired, test: h.test}
	jobs := []func(context.Context){tt.run}
	if h.c != nil {
		b.meter = &meter{b: b, say: s.say, find: func(context.Context, netip.Addr) (trafficCounter, error) { return h.c, nil }}
		jobs = append(jobs, b.meter.run)
	}
	ctx, cancel := context.WithTimeout(h.t.Context(), length)
	defer cancel()
	if h.calm {
		var wg sync.WaitGroup
		if h.visit != nil {
			jobs = append(jobs, told.run)
		}
		for _, job := range jobs {
			wg.Go(func() { job(ctx) })
		}
		for ctx.Err() == nil {
			if h.quit != nil && h.quit() {
				cancel()
			}
			b.online.set(clock(), true, netip.MustParseAddr("192.168.1.1"))
			rest(ctx, 10*time.Second)
		}
		wg.Wait()
		return
	}
	watchBeside(ctx, h.net, homeJournal{h, s}, told, true, b, jobs...)
	time.Sleep(2 * slowWait)
}

func (h *home) results() results {
	r, err := load(h.dir, time.Now())
	if err != nil {
		h.t.Error(err)
	}
	return r
}

func inHomes(t *testing.T, run func(t *testing.T)) {
	t.Helper()
	was := settle
	settle = func(*os.File) error { return nil } // the disk isn't tested here
	defer func() { settle = was }()
	synctest.Test(t, run)
}

func constant(down, up float64) func(time.Duration) (float64, float64) {
	return func(time.Duration) (float64, float64) { return down, up }
}

func TestTestsAreSpreadOut(t *testing.T) {
	var firsts []time.Duration
	for seed := range uint64(4) {
		inHomes(t, func(t *testing.T) {
			h := &home{t: t, calm: true, net: &fakeNet{}, perDay: 4, seed: seed * 1e15}
			h.live(10 * 24 * time.Hour)
			if n := len(h.tests); n < 33 || n > 48 {
				t.Errorf("%d tests in 10 days", n)
			}
			if h.tests[0] < 5*time.Minute || h.tests[0] > 40*time.Minute {
				t.Errorf("the first after %s", h.tests[0])
			}
			for i, a := range h.tests[1:] {
				if gap := a - h.tests[i]; gap < 3*time.Hour || gap > 9*time.Hour+time.Minute {
					t.Errorf("%s between tests", gap)
				}
			}
			if r := h.results(); len(r.Tests) != len(h.tests) || r.Tests[0].Home != "unknown" || r.Tests[0].Counter != "" {
				t.Errorf("kept %d of %d: %+v", len(r.Tests), len(h.tests), r.Tests[0])
			}
			firsts = append(firsts, h.tests[3])
		})
	}
	slices.Sort(firsts)
	if len(slices.Compact(firsts)) != 4 {
		t.Errorf("homes test together: %v", firsts)
	}
}

func TestRestartsDontAddTests(t *testing.T) {
	inHomes(t, func(t *testing.T) {
		h := &home{t: t, calm: true, net: &fakeNet{}, perDay: 4, seed: 9}
		for range 6 * 24 * 3 { // off and on every ten minutes
			h.live(10*time.Minute - 2*slowWait)
		}
		if n := len(h.tests); n < 6 || n > 16 {
			t.Errorf("%d tests in 3 days", n)
		}
	})
	// The computer is off when a test is due, and then many homes come back at once.
	inHomes(t, func(t *testing.T) {
		h := &home{t: t, calm: true, net: &fakeNet{}, perDay: 4, seed: 9}
		h.live(time.Hour)
		n := len(h.tests)
		time.Sleep(48 * time.Hour)
		back := h.since()
		h.live(time.Hour)
		if len(h.tests) != n+1 || h.tests[n]-back < 5*time.Minute {
			t.Errorf("back at %s: %v", back, h.tests)
		}
	})
}

// Our own test makes pings slow and lost. That is neither lag, loss nor an outage.
func TestOurOwnTestIsNoTrouble(t *testing.T) {
	for name, drop := range map[string]float64{"slow": 0, "slow and lossy": 0.3, "nothing gets through": 1} {
		t.Run(name, func(t *testing.T) {
			inHomes(t, func(t *testing.T) {
				h := &home{t: t, perDay: 24, seed: 3}
				h.net = &fakeNet{
					slow: func(*fakeNet) (s [4]float64) {
						if h.testing() {
							s[1], s[3] = 300, 100
						}
						return s
					},
					drops: func(*fakeNet) (s [4]float64) {
						if h.testing() {
							s[1], s[3] = drop, drop
						}
						return s
					},
				}
				h.live(12*time.Hour - time.Second)
				if len(h.tests) < 8 {
					t.Fatalf("%d tests", len(h.tests))
				}
				if len(h.n.outages) != 0 {
					t.Errorf("outages: %+v", h.n.outages)
				}
				for _, x := range h.n.hours {
					if x.Lost != 0 || x.Steps[2][1] != 0 || x.Steps[2][2] != 0 || x.Steps[0][1] != 0 || x.Router < x.Rounds-1 {
						t.Errorf("%+v", x)
					}
				}
			})
		})
	}
}

// runs notes when the test under way began.
func (h *home) runs(since time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.last = since
}

// testing says if one is under way.
func (h *home) testing() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.last != 0
}

func TestNoTestsDuringOutages(t *testing.T) {
	inHomes(t, func(t *testing.T) {
		h := &home{t: t, perDay: 24, seed: 5, net: &fakeNet{cuts: []cut{
			{"line", 2 * time.Hour, 8 * time.Hour}, {"site", 10 * time.Hour, 14 * time.Hour}, {"dns", 16 * time.Hour, 20 * time.Hour}}}}
		h.live(30 * time.Hour)
		for _, at := range h.tests {
			for _, c := range h.net.cuts {
				if at >= c.from+time.Minute && at < c.to+settleFirst {
					t.Errorf("a test at %s, during %q", at, c.what)
				}
			}
		}
		if len(h.tests) < 10 {
			t.Errorf("%d tests", len(h.tests))
		}
	})
	// The line breaks during a test: that ends it, and is still noticed.
	inHomes(t, func(t *testing.T) {
		dry := &home{t: t, perDay: 2, seed: 5, net: &fakeNet{}}
		dry.live(time.Hour) // with the same luck, to know when it will test
		from := dry.tests[0] + 5*time.Second
		h := &home{t: t, perDay: 2, seed: 5, net: &fakeNet{cuts: []cut{{"line", from, from + 10*time.Minute}}}}
		h.live(3 * time.Hour)
		if len(h.n.outages) != 1 || h.n.outages[0].Fault != onLine || !h.saidAny("speed test was stopped") {
			t.Fatalf("%+v, said %q", h.n.outages, h.said)
		}
		if off := h.n.outages[0].Start.time().Sub(h.begun) - h.net.cuts[0].from; off.Abs() > 10*time.Second {
			t.Errorf("began %s off", off)
		}
		if len(h.results().Tests) != 1 {
			t.Errorf("kept %+v", h.results().Tests)
		}
	})
}

func TestLowResultsAreCheckedOnce(t *testing.T) {
	inHomes(t, func(t *testing.T) {
		h := &home{t: t, calm: true, perDay: 4, seed: 7, net: &fakeNet{}}
		bad := time.Duration(0)
		h.speed = func(now time.Duration) (float64, float64) {
			switch {
			case len(h.tests) <= 5: // the fifth test is slow, but five are needed before
				if len(h.tests) == 5 {
					return 30, 20
				}
				return 100, 20
			case len(h.tests) == 7: // a slow upload, once
				return 100, 10
			case len(h.tests) >= 10 && len(h.tests) <= 11: // twice in a row
				bad = now
				return 60, 20
			}
			return 100, 20
		}
		h.live(4 * 24 * time.Hour)
		var got []string
		for i, r := range h.results().Tests {
			if r.Low || r.Again {
				got = append(got, fmt.Sprint(i+1, r.Low, r.Again))
			}
		}
		if want := []string{"7 true false", "8 false true", "10 true false", "11 true true"}; !slices.Equal(got, want) || bad == 0 {
			t.Errorf("got %q, want %q", got, want)
		}
		if gap := h.tests[7] - h.tests[6]; gap < 10*time.Minute || gap > 12*time.Minute {
			t.Errorf("tested again after %s", gap)
		}
		if len(h.tests) < 14 || h.tests[11]-h.tests[10] < 3*time.Hour {
			t.Error("went on testing")
		}
		text := strings.Join(testsText(h.results().Tests), "\n")
		if !strings.Contains(text, "usual once, and still was 10 minutes later:") || !strings.Contains(text, "60 Mbps down, 20 Mbps up (it isn't known what else") {
			t.Error(text)
		}
	})
	// A restart in between doesn't forget it, unless it took too long.
	for off, want := range map[time.Duration]bool{2 * time.Minute: true, 5 * time.Hour: false} {
		inHomes(t, func(t *testing.T) {
			h := &home{t: t, calm: true, perDay: 24, seed: 7, net: &fakeNet{}}
			h.speed = func(time.Duration) (float64, float64) {
				if len(h.tests) == 6 {
					return 10, 10
				}
				return 100, 20
			}
			h.quit = func() bool { return h.saidAny("tests once more") }
			h.live(24 * time.Hour)
			h.quit = nil
			time.Sleep(off)
			h.live(3 * time.Hour)
			if r := h.results().Tests; !r[5].Low || r[6].Again != want {
				t.Errorf("off for %s: %+v", off, r[5:7])
			}
		})
	}
}

func TestTheMonthlyLimit(t *testing.T) {
	inHomes(t, func(t *testing.T) {
		time.Sleep(48 * time.Hour)                                                        // to January 3, 2000, wherever this runs
		h := &home{t: t, calm: true, perDay: 24, seed: 11, net: &fakeNet{}, most: 1000e6} // 150 MB each
		for range 20 {                                                                    // also over restarts
			h.live(24 * time.Hour)
		}
		if n := len(h.tests); n < 2 || n > 5 || !h.saidAny("They are spread over the month") || h.saidAny("used up") {
			t.Errorf("%d tests, said %q", n, h.said)
		}
		h.live(60 * 24 * time.Hour)
		months := map[string]int{}
		for _, at := range h.tests {
			months[month(h.begun.Add(at))]++
		}
		for m, n := range months {
			if n > 6 {
				t.Errorf("%d tests in %s", n, m)
			}
		}
		if months["2000-02"] < 2 || months["2000-03"] < 1 {
			t.Errorf("by month: %v", months)
		}
	})
	// Tests that fail use data too, and so does one that a power cut ended. Losing the plan
	// doesn't give it back.
	inHomes(t, func(t *testing.T) {
		time.Sleep(48 * time.Hour)
		h := &home{t: t, calm: true, perDay: 24, seed: 11, net: &fakeNet{}, most: 1000e6}
		h.live(4 * time.Hour)
		n := len(h.tests)
		b := &beside{}
		b.past.add(h.results().Tests...)
		for _, plan := range []string{"", "{", `{"next":-5,"data":{"2000-01":-7}}`, `{"next":9e15,"data":null}`} {
			os.WriteFile(filepath.Join(h.dir, testsName), []byte(plan), 0o600)
			x := &tester{dir: h.dir, b: b, perDay: 24, luck: h.luck, say: func(string, ...any) {}}
			x.load()
			if used := x.used(time.Now()); used != int64(n)*150e6 {
				t.Errorf("%q: %d used after %d tests", plan, used, n)
			}
			x.tick(t.Context(), time.Now())
			if next := x.plan.Next.time().Sub(time.Now()); next < soonFrom-time.Second || next > soonTo {
				t.Errorf("%q: the next in %s", plan, next)
			}
		}
		x := &tester{dir: h.dir, b: b, perDay: 24, luck: h.luck, say: func(string, ...any) {}, save: func(speedTest) {}, how: ownConnection}
		x.test = func(_ context.Context, most int64) (speedTest, int64, int64, error) {
			var again tester
			again.dir = h.dir
			again.load() // as after a power cut in the middle
			if again.plan.Data["2000-01"] != 77+150e6 || again.plan.Next.time().Sub(time.Now()) < 20*time.Minute {
				t.Errorf("saved before the test: %+v", again.plan)
			}
			return speedTest{}, 5, 3, errors.New("broke")
		}
		x.b = b
		x.load()
		b.past.tests = b.past.tests[:1]
		b.past.tests[0].At, b.past.tests[0].Data = at(time.Now().Add(-29*24*time.Hour)), 150e6 // last month's
		x.plan.Data = map[string]int64{"2000-01": 77}
		x.once(t.Context(), time.Now(), 900e6, false)
		if x.plan.Data["2000-01"] != 77+8 {
			t.Errorf("afterwards: %+v", x.plan)
		}
	})
}

func TestTheClockIsWrong(t *testing.T) {
	now := noon
	x := &tester{dir: t.TempDir(), b: &beside{}, perDay: 4, luck: func() float64 { return 0.5 }, say: func(string, ...any) {}, most: 1e9}
	x.load()
	x.plan.Data["2026-12"] = 5e8
	x.plan.PerDay = 4
	x.usual(now)
	was := x.plan.Next
	for _, clock := range []time.Time{time.Unix(0, 0), now.AddDate(-1, 0, 0), now.AddDate(4, 0, 0)} {
		x.tick(t.Context(), clock)
		if next := x.plan.Next.time().Sub(clock); next < soonFrom || next > soonTo {
			t.Errorf("at %s: the next in %s", clock, next)
		}
		x.begun = true
	}
	x.tick(t.Context(), now) // right again
	if x.plan.Next == was || x.plan.Next.time().Sub(now) > soonTo || x.used(now) != 5e8 {
		t.Errorf("%+v", x.plan)
	}
	for y := range 30 {
		x.plan.Data[fmt.Sprint(1970+y, "-01")] = 1
	}
	if x.store(); len(x.plan.Data) != monthsKept || x.plan.Data["2026-12"] != 5e8 {
		t.Errorf("kept %v", x.plan.Data)
	}
}

func TestWaitsForQuiet(t *testing.T) {
	inHomes(t, func(t *testing.T) {
		h := &home{t: t, perDay: 6, seed: 13, net: &fakeNet{}}
		// A film for the first three hours of each six, and then nothing much.
		film := func(now time.Duration) bool { return now > 2*time.Hour && now%(6*time.Hour) < 3*time.Hour }
		h.c = &fakeCounter{bits32: true, rate: func(now time.Duration) (float64, float64) {
			if film(now) {
				return 25, 1
			}
			return 0.5, 0.1
		}}
		h.live(3 * 24 * time.Hour)
		r := h.results().Tests
		if len(r) < 6 || len(r) != len(h.tests) || !h.saidAny("a speed test was left out") {
			t.Errorf("%d tests, said %q", len(r), h.said)
		}
		for i, at := range h.tests {
			if film(at) && film(at-time.Minute) {
				t.Errorf("tested at %s, during a film", at)
			}
			want := "quiet"
			if i == 0 {
				want = "unknown" // the line's speed wasn't known yet
			}
			if r[i].Counter != "ok" || r[i].Home != want {
				t.Errorf("test %d at %s: %+v", i, at, r[i])
			}
		}
		// Our own traffic, 150 MB a test, isn't the home's.
		for _, x := range h.n.hours {
			if hours := x.At.time().Sub(h.begun); !film(hours+time.Minute) && hours > 0 && x.Use[useDown] > 300 {
				t.Errorf("at %s: %v", hours, x.Use)
			}
		}
	})
}

func TestTheHomeGetsBusyDuringATest(t *testing.T) {
	inHomes(t, func(t *testing.T) {
		h := &home{t: t, perDay: 12, seed: 17, net: &fakeNet{}}
		h.c = &fakeCounter{rate: constant(0.5, 0.1)}
		h.onRun = func() {
			if len(h.tests) > 6 {
				h.c.add(100e6, 0)
			}
		}
		h.speed = func(time.Duration) (float64, float64) {
			if len(h.tests) > 6 {
				return 50, 20
			}
			return 100, 20
		}
		h.live(24 * time.Hour)
		for i, r := range h.results().Tests {
			if want := map[bool]string{true: "busy", false: "quiet"}[i >= 6]; i > 0 && r.Home != want || r.Low || r.Again {
				t.Errorf("test %d: %+v", i, r)
			}
		}
	})
	// A router whose counter misses most traffic can't say that the home is quiet.
	inHomes(t, func(t *testing.T) {
		h := &home{t: t, perDay: 12, seed: 17, net: &fakeNet{slow: lagging}}
		h.c = &fakeCounter{rate: constant(0.01, 0.01)}
		h.missed = true
		h.live(24 * time.Hour)
		for i, r := range h.results().Tests {
			if r.Counter != "missed" || r.Home != "unknown" {
				t.Errorf("test %d: %+v", i, r)
			}
		}
		for _, x := range h.n.hours {
			if x.Use[useJudged] != 0 || x.Use[useSlowQuiet] != 0 {
				t.Errorf("%v", x.Use)
			}
		}
	})
}

func TestRefusalsAreNoFault(t *testing.T) {
	for _, err := range []error{refusedTest{"busy", 30 * time.Second}, refusedTest{"hourly", 20 * time.Minute}, refusedTest{"daily", 11 * time.Hour}, refusedTest{"blocked", time.Minute}, errNotSite} {
		inHomes(t, func(t *testing.T) {
			h := &home{t: t, calm: true, perDay: 4, seed: 19, net: &fakeNet{}, fails: func(time.Duration) error { return err }}
			h.live(2 * 24 * time.Hour)
			if len(h.results().Tests) != 0 {
				t.Errorf("%v: %+v", err, h.results().Tests)
			}
			said := 0
			for _, s := range h.said {
				if strings.Contains(s, err.Error()) {
					said++
				}
			}
			if said != 1 {
				t.Errorf("%v: said %d times in %q", err, said, h.said)
			}
			wait := 5 * time.Minute
			if no, ok := err.(refusedTest); ok && no.reason != "blocked" {
				wait = max(wait, no.after)
			} else {
				wait = 3 * time.Hour
			}
			for i, at := range h.tests[1:] {
				if at-h.tests[i] < wait {
					t.Errorf("%v: asked again after %s", err, at-h.tests[i])
				}
			}
		})
	}
}

// Without a plan on the disk, a restart would test again and the limit wouldn't hold.
func TestNoTestsWithoutAPlan(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("folders can't be closed here")
	}
	dir := t.TempDir()
	os.Chmod(dir, 0o500)
	defer os.Chmod(dir, 0o700)
	said := 0
	x := &tester{dir: dir, b: &beside{}, perDay: 24, luck: func() float64 { return 0.5 }, say: func(string, ...any) { said++ }}
	x.test = func(context.Context, int64) (speedTest, int64, int64, error) {
		t.Error("tested")
		return speedTest{}, 0, 0, nil
	}
	x.load()
	x.once(t.Context(), noon, 0, false)
	x.once(t.Context(), noon, 0, false)
	if said != 1 {
		t.Errorf("said it %d times", said)
	}
}

// Files from before have no tests, and finders from before skip them.
func TestTestsInTheLog(t *testing.T) {
	dir := t.TempDir()
	log := filepath.Join(dir, logName)
	now := time.Now()
	h := at(now.Truncate(time.Hour))
	old := at(now.Add(-91 * 24 * time.Hour))
	lines := fmt.Sprintf(`{"id":"x"}
{"hour":{"at":%d,"watched":60000,"rounds":30}}
{"test":{"at":%d,"down":50,"up":5,"ping":9,"jitter":1,"data":1000,"home":"quiet","new":{"a":1}}}
{"test":{"at":%d,"down":60,"up":5,"ping":9,"jitter":1,"data":1000,"home":"quiet"}}
{"test":{"at":%d,"down":70,"up":5,"data":1000}}
{"test":{"at":%d,"down":-1,"up":5}}
{"test":{"at":%d,"down":"fast","up":5}}
{"test":null}
{"test":{"at":9`, h, h+2, h+1, old, h+3, h+4)
	if err := os.WriteFile(log, []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}
	s, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	s.speed(speedTest{At: h + 5, Down: 80, Up: 5, Home: "unknown"})
	for range 2 {
		r, err := load(dir, now)
		if err != nil || r.ID != "x" || len(r.Hours) != 1 || len(r.Tests) != 3 || r.Tests[0].Down != 60 || r.Tests[2].Down != 80 {
			t.Errorf("%v, %+v", err, r)
		}
		s.prune(now)
	}
	var out strings.Builder
	report(&out, results{Tests: []speedTest{{At: h, Down: 94, Up: 20, Ping: 9.6, Port: 100}}}, 30, now)
	if want := "\nSpeed tests: 1. Typically 94 Mbps down, 20 Mbps up, ping 10 ms.\nThis computer's network port runs at 100 Mbps, so the line may be faster than that.\n"; out.String() != want {
		t.Errorf("got %q", &out)
	}
}

// tests.json got lost on the 31st. The results then still know the 1st's data.
func TestALongMonthCountsWhole(t *testing.T) {
	now := time.Date(2026, 1, 31, 12, 0, 0, 0, time.Local)
	x := &tester{dir: t.TempDir(), b: &beside{}, most: 20e9}
	x.b.past.add(
		speedTest{At: at(time.Date(2025, 12, 31, 23, 0, 0, 0, time.Local)), Down: 1, Up: 1, Data: 7e9},
		speedTest{At: at(time.Date(2026, 1, 1, 0, 5, 0, 0, time.Local)), Down: 1, Up: 1, Data: 3e9},
		speedTest{At: at(now.Add(-time.Hour)), Down: 1, Up: 1, Data: 1e9},
	)
	x.load()
	if got := x.used(now); got != 4e9 {
		t.Errorf("counted %d", got)
	}
}

func TestAskedTestsArentUsual(t *testing.T) {
	now := time.Now()
	x := &tester{b: &beside{}}
	var tests []speedTest
	for i := range 6 {
		tests = append(tests, speedTest{At: at(now.Add(time.Duration(i-20) * time.Hour)), Down: 100, Up: 20, Ping: 10, Data: 1e6})
	}
	usual := testsText(tests)
	for i := range 9 {
		tests = append(tests, speedTest{At: at(now.Add(time.Duration(i-10) * time.Hour)), Down: 5, Up: 1, Ping: 90, Data: 1e6, Asked: true})
	}
	x.b.past.add(tests...)
	if down, up, n := x.typical(now, false); down != 100 || up != 20 || n != 6 {
		t.Errorf("usual: %v %v of %d", down, up, n)
	}
	text := testsText(tests)
	if len(text) != len(usual)+1 || !strings.Contains(text[0], "asked for: 9,") || !strings.Contains(text[0], "5.0 Mbps down") || !slices.Equal(text[1:], usual) {
		t.Errorf("%q, without them %q", text, usual)
	}
	if text := testsText(tests[6:]); len(text) != 1 {
		t.Errorf("only those: %q", text)
	}
}
