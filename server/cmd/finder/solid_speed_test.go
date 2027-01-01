package main

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/netip"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// Windows' usual clock moves in steps longer than a ping, so pings need the stopwatch.
func TestSpeedPingsUseTheStopwatch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fakeSite{down: 100, up: 40, ping: 20 * time.Millisecond}
		by := f.dial(t)
		stopwatch = func() func() time.Duration { // one that can be told apart; dial puts the usual one back
			begun := time.Now()
			return func() time.Duration { return 2 * time.Since(begun) }
		}
		r, _, _, err := measure(t.Context(), "http://x.example", 0, by)
		if err != nil || math.Abs(r.Ping-40) > 2 || math.Abs(r.DownPing-40) > 2 || math.Abs(r.UpPing-40) > 2 {
			t.Errorf("%+v, %v", r, err)
		}
	})
}

// The first count of an upload can wait behind a download's long queue, or break.
func TestSpeedTheFirstUploadCountIsPatient(t *testing.T) {
	for name, odd := range map[string]func(){
		"late":   func() { time.Sleep(12 * time.Second) },
		"broken": func() { panic(http.ErrAbortHandler) },
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := &fakeSite{down: 50, up: 50, ping: time.Millisecond}
				asked := 0
				f.odd = func(_ http.ResponseWriter, _ *http.Request, what string) bool {
					f.mu.Lock()
					between := slices.Contains(f.asked, "GET /0123abcd/download") && !slices.Contains(f.asked, "POST /0123abcd/upload")
					if first := what == "GET /0123abcd" && between && f.busy.Load() == 0; first {
						asked++
					} else {
						between = false
					}
					n := asked
					f.mu.Unlock()
					if between && n == 1 {
						odd()
					}
					return false
				}
				r, _, _, err := measure(t.Context(), "http://x.example", 0, f.dial(t))
				if err != nil || math.Abs(r.Up-50) > 3 || asked == 0 {
					t.Errorf("%+v, %v, asked %d times", r, err, asked)
				}
			})
		})
	}
}

// A full disk stops the tests, and what they would have used isn't used up.
func TestSpeedTestsThatNeverRanUseNoData(t *testing.T) {
	x := pacer(t, 20e9, 2e9, noon)
	x.dir = filepath.Join(x.dir, "none")
	x.test = func(context.Context, int64) (speedTest, int64, int64, error) {
		t.Error("tested")
		return speedTest{}, 0, 0, nil
	}
	for range 11 {
		left, _ := x.left(noon)
		x.once(t.Context(), noon, left, false)
	}
	if used := x.used(noon); used != 2e9 {
		t.Errorf("%d bytes used after one test of 2 GB", used)
	}
}

// stopping runs planned tests for that long, where the watcher stops those with these numbers as
// nothing else gets through. It returns when each began.
func stopping(t *testing.T, perDay int, long time.Duration, stops func(n int) bool) (begun []time.Duration) {
	inHomes(t, func(t *testing.T) {
		start, dir := time.Now(), t.TempDir()
		for time.Since(start) < long {
			h := &home{seed: uint64(len(begun))}
			x := &tester{perDay: perDay, dir: dir, b: &beside{}, luck: h.luck, how: h.wired, say: func(string, ...any) {}, save: func(speedTest) {}}
			x.test = func(context.Context, int64) (speedTest, int64, int64, error) {
				begun = append(begun, time.Since(start))
				time.Sleep(5 * time.Second)
				if stops(len(begun)) {
					x.b.ours.halt()
					return speedTest{}, 5e6, 0, errStopped
				}
				return speedTest{Down: 100, Up: 20, Data: 5e6}, 5e6, 0, nil
			}
			for restart := time.Now(); time.Since(restart) < 13*time.Hour; time.Sleep(testLook - time.Second) {
				x.b.online.set(clock(), true, netip.Addr{})
				x.tick(t.Context(), clock())
			}
		}
	})
	return begun
}

func TestSpeedStoppedTestsDontMultiply(t *testing.T) {
	if got := stopping(t, 1, 3*24*time.Hour, func(int) bool { return true }); len(got) < 3 || len(got) > 7 {
		t.Errorf("with one a day at most, in 3 days: %v", got)
	}
	// One that works in between starts the count over.
	got := stopping(t, 4, 40*time.Hour, func(n int) bool { return n != 2 })
	if len(got) < 5 {
		t.Fatalf("%v", got)
	}
	for i, soon := range []bool{true, false, true, false} {
		if gap := got[i+1] - got[i]; (gap < 40*time.Minute) != soon {
			t.Errorf("%s from test %d to the next", gap, i+1)
		}
	}
}

// What a fast download sends back is a lot beside a slow upload, and isn't the home's.
func TestSpeedAnswersArentTheHomesUse(t *testing.T) {
	now := time.Now()
	for name, c := range map[string]struct {
		answers, other float64 // bytes sent, beside the test's own
		want           string
	}{
		"few answers":                  {5e6, 0, "quiet"},
		"one answer for 4 packets":     {11.2e6, 0, "unknown"},
		"one answer for 2 packets":     {22.4e6, 0, "unknown"},
		"and the home uploads as well": {22.4e6, 15e6, "busy"},
	} {
		down, up := int64(1250e6), int64(25e6)
		b := &beside{}
		b.meter = &meter{b: b}
		for i := range 4 {
			part := float64(i) / 3
			b.meter.raw = append(b.meter.raw, reading{
				at:   now.Add(time.Duration(i*10-9) * time.Second),
				down: uint64(part * float64(down) * 1.03), up: uint64(part * (float64(up)*1.03 + c.answers + c.other)), wide: true,
			})
		}
		r := speedTest{Down: 1000, Up: 20}
		(&tester{b: b}).compare(t.Context(), &r, now, now.Add(20*time.Second), down, up, true)
		if r.Home != c.want || r.Counter != "ok" {
			t.Errorf("%s: %+v", name, r)
		}
	}
}

// A VPN has a speed of its own, which says nothing about the line.
func TestSpeedThroughAVPNIsntTheLines(t *testing.T) {
	inHomes(t, func(t *testing.T) {
		h := &home{t: t, perDay: 24, seed: 7, net: &fakeNet{}, dir: t.TempDir()}
		alertsOn(t, h.dir, alertSettings{After: two, Slow: true})
		p := &phone{start: time.Now()}
		h.visit = p.visit(h.net)
		h.speed = constant(500, 50)
		h.live(8 * time.Hour)
		n := len(h.tests)
		h.net.vpn, h.speed = true, constant(150, 40)
		h.live(9 * time.Hour)
		m := len(h.tests)
		h.net.vpn, h.speed = false, constant(500, 50)
		h.live(3 * time.Hour)
		if n < lowNeeds || m-n < lowNeeds || len(h.tests) == m {
			t.Fatalf("%d, %d and %d tests", n, m, len(h.tests))
		}
		tests := h.results().Tests
		for i, r := range tests {
			if r.Low || r.Again || r.VPN != (i >= n && i < m) {
				t.Errorf("test %d: %+v", i+1, r)
			}
		}
		wantMessages(t, p)
		text := strings.Join(testsText(tests), "\n")
		if !strings.Contains(text, "Typically 500 Mbps down") || !strings.Contains(text, fmt.Sprintf("Of these, %d went through a VPN", m-n)) {
			t.Error(text)
		}
		// A home that always uses one still hears when that gets slow, and about the VPN.
		h.net.vpn, h.speed = true, constant(30, 40)
		h.live(4 * time.Hour)
		wantMessages(t, p, "30 Mbps down and 40 Mbps up, where 150 Mbps and 40 Mbps are usual. The speed test before that was low too. This computer used a VPN")
	})
}

func TestSpeedWhenTheVPNWasOn(t *testing.T) {
	var o online
	if o.tunneled(noon) {
		t.Error("before anything was seen")
	}
	o.through(true, noon)
	o.through(false, noon.Add(2*time.Second))
	for off, want := range map[time.Duration]bool{-time.Minute: true, 5 * time.Second: true, time.Minute: false} {
		if o.tunneled(noon.Add(off)) != want {
			t.Errorf("a test that began %s later: %v", off, !want)
		}
	}
	o.through(false, noon.AddDate(-1, 0, 0)) // the clock was wrong
	if o.tunneled(noon.AddDate(-1, 0, 0)) {
		t.Error("after the clock was set back")
	}
}

// film is a home where someone else uses this much from two hours on, for the given time.
func film(t *testing.T, mbps float64, long time.Duration) (h *home, during func(time.Duration) bool) {
	during = func(now time.Duration) bool { return now > 2*time.Hour && now < 2*time.Hour+long }
	h = &home{t: t, calm: true, perDay: 24, seed: 13, net: &fakeNet{}, speed: constant(94, 20)}
	h.c = &fakeCounter{rate: func(now time.Duration) (float64, float64) {
		if during(now) {
			return mbps, 1
		}
		return 0.5, 0.1
	}}
	return h, during
}

// The finder's own port can be slower than the line. Use beyond its tests is the busiest of all.
func TestSpeedWaitsWhileOthersUseMoreThanItCan(t *testing.T) {
	inHomes(t, func(t *testing.T) {
		h, during := film(t, 300, 7*time.Hour)
		h.live(12 * time.Hour)
		for _, at := range h.tests {
			if during(at) && during(at-time.Minute) {
				t.Errorf("tested at %s, during a download", at)
			}
		}
		if len(h.tests) < 3 {
			t.Errorf("%d tests", len(h.tests))
		}
	})
	// A counter that misses tests may be wrong about this too, and mustn't hold them up.
	m := &meter{b: &beside{}}
	missed := tested(noon, 94, 20)
	missed.Counter = "missed"
	m.b.past.add(missed)
	for i := range uint64(4) {
		m.take(reading{at: noon.Add(time.Duration(i) * pollEvery), down: i * 400e6, up: i * 1e6})
	}
	if _, known := m.inUse(noon.Add(3 * pollEvery)); known {
		t.Error("believed a counter that misses tests")
	}
}

func TestSpeedOneMissedReadingIsNoQuiet(t *testing.T) {
	no := errors.New("no answer")
	inHomes(t, func(t *testing.T) {
		h, during := film(t, 28, 7*time.Hour)
		h.c.broken = func(now time.Duration) error {
			if now%(30*time.Minute) < pollEvery {
				return no
			}
			return nil
		}
		h.live(12 * time.Hour)
		for _, at := range h.tests {
			if during(at) && during(at-time.Minute) {
				t.Errorf("tested at %s, during a film", at)
			}
		}
		if len(h.tests) < 3 {
			t.Errorf("%d tests", len(h.tests))
		}
	})
	// A router that misses every third, or stops for good, doesn't end the tests.
	for name, broken := range map[string]func(now time.Duration) bool{
		"every third": func(now time.Duration) bool { return now > 90*time.Minute && now%(3*pollEvery) < pollEvery },
		"for good":    func(now time.Duration) bool { return now > 90*time.Minute },
	} {
		inHomes(t, func(t *testing.T) {
			h, _ := film(t, 0.5, time.Hour)
			h.c.broken = func(now time.Duration) error {
				if broken(now) {
					return no
				}
				return nil
			}
			h.live(12 * time.Hour)
			if len(h.tests) < 8 {
				t.Errorf("%s: %d tests", name, len(h.tests))
			}
		})
	}
}

// queued is a connection whose queue holds pings up for so long in the first 10 minutes. The first look
// waits a second for them, and the second one longer.
type queued struct {
	*fakeNet
	delay time.Duration
}

func (q queued) public(i int, second bool) (time.Duration, bool) {
	if time.Since(q.start) > 10*time.Minute {
		return q.fakeNet.public(i, second)
	}
	return q.answer(second || q.delay < pingWait, q.delay)
}

// A slow round takes seconds, and the router's count for it can come before it ends.
func TestSpeedVerySlowPingsFindTheHomesUse(t *testing.T) {
	for _, delay := range []time.Duration{500 * time.Millisecond, 1100 * time.Millisecond, 1500 * time.Millisecond, 2500 * time.Millisecond} {
		synctest.Test(t, func(t *testing.T) {
			var n notes
			f := queued{&fakeNet{start: time.Now()}, delay}
			c := &fakeCounter{begun: f.start, rate: func(now time.Duration) (float64, float64) {
				if now < 10*time.Minute {
					return 1, 19
				}
				return 1, 0.1
			}}
			b := &beside{}
			b.past.add(tested(f.start, 100, 20))
			b.meter = &meter{b: b, say: n.say, find: func(context.Context, netip.Addr) (trafficCounter, error) { return c, nil }}
			ctx, cancel := context.WithTimeout(t.Context(), time.Hour-time.Second)
			defer cancel()
			watchBeside(ctx, f, &n, openAlerts(t.TempDir(), n.say), true, b, b.meter.run)
			time.Sleep(2 * slowWait)
			if len(n.hours) != 1 || len(n.outages) != 0 {
				t.Fatalf("%v: %d hours, outages %+v", delay, len(n.hours), n.outages)
			}
			h := n.hours[0]
			if slow := float64(h.Steps[2][lag]); slow < 50 || h.Use[useSlow] < 0.95*slow || h.Use[useSlowBusy] < 0.95*slow {
				t.Errorf("%v: %v slow pings, use %v", delay, slow, h.Use)
			}
		})
	}
}

// A clock that starts years ahead dates a result before the network corrects it. At the next start
// with that clock, all the others look old.
func TestSpeedAWrongYearTwiceDeletesNothing(t *testing.T) {
	inHomes(t, func(t *testing.T) {
		dir := t.TempDir()
		open := func() (*store, func()) {
			s, unlock, err := openStore(dir, func(string) {})
			if err != nil {
				t.Fatal(err)
			}
			return s, unlock
		}
		kept := func() int {
			r, err := load(dir, time.UnixMilli(0))
			if err != nil {
				t.Fatal(err)
			}
			return len(r.Hours)
		}
		s, unlock := open()
		for i := range 90 {
			s.hour(hour{At: at(time.Now().Truncate(time.Hour)) + ms(i)*3_600_000, Rounds: 1})
		}
		unlock()
		time.Sleep(71 * 365 * 24 * time.Hour) // the clock is wrong
		s, unlock = open()
		s.hour(hour{At: at(time.Now().Truncate(time.Hour)), Rounds: 1})
		unlock()
		for _, later := range []time.Duration{time.Minute, 120 * 24 * time.Hour} {
			time.Sleep(later)
			_, unlock = open()
			unlock()
			if n := kept(); n != 91 {
				t.Errorf("%d hours left at a start %s later", n, later)
			}
		}
		// Old results still go, once it has run for an hour. Many computers are off at night.
		s, unlock = open()
		defer unlock()
		time.Sleep(50 * time.Minute)
		s.hour(hour{At: at(time.Now().Truncate(time.Hour)), Rounds: 1})
		if n := kept(); n != 92 {
			t.Errorf("%d hours left after 50 minutes", n)
		}
		time.Sleep(time.Hour)
		s.hour(hour{At: at(time.Now().Truncate(time.Hour)), Rounds: 1})
		if n := kept(); n != 2 {
			t.Errorf("%d hours left after nearly two", n)
		}
	})
}

// The month's limit has to reach the test itself, by both ways to one.
func TestSpeedTheLimitReachesTheTest(t *testing.T) {
	for name, run := range map[string]func(x *tester){
		"planned":   func(x *tester) { x.plan.Next = at(clock()) - 1; x.begun = true; x.tick(t.Context(), clock()) },
		"asked for": func(x *tester) { x.askedTest(t.Context(), false) },
	} {
		x := pacer(t, 20e9, 2e9, clock())
		x.plan.PerDay, x.plan.Most, x.plan.Made = x.perDay, x.most, at(clock())
		x.plan.Data[month(clock())] = 7e9
		x.b.online.set(clock().Add(-time.Hour), true, x.b.online.home())
		x.b.online.set(clock(), true, x.b.online.home())
		x.how, x.save = ownConnection, func(speedTest) {}
		given := int64(-1)
		x.test = func(_ context.Context, most int64) (speedTest, int64, int64, error) {
			given = most
			return speedTest{}, 0, 0, errStalled
		}
		if run(x); given != 13e9 {
			t.Errorf("%s: given %d of the 13 GB left", name, given)
		}
	}
}

// "run" and "home" both build their tester this way.
func TestSpeedTheLimitHolds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		time.Sleep(48 * time.Hour) // away from the month's end, wherever this runs
		f := &fakeSite{down: 100, up: 100, ping: time.Millisecond}
		dir := t.TempDir()
		const most = 20e6
		x := newTester(dir, "http://x.example", most, &beside{}, f.dial(t))
		x.perDay, x.luck, x.say = 4, func() float64 { return 0.5 }, func(string, ...any) {}
		if x.most != most {
			t.Errorf("the limit is %d", x.most)
		}
		x.load()
		if _, _, err := x.askedTest(t.Context(), false); err != errTooMuch {
			t.Errorf("it ended with %v", err)
		}
		again := newTester(dir, "http://x.example", most, &beside{}, nil)
		again.load()
		if used := again.used(time.Now()); used < most || used > most+3e6 {
			t.Errorf("used %d of %d", used, int64(most))
		}
		if _, ok := again.left(time.Now()); ok {
			t.Error("there is still some left")
		}
	})
}
