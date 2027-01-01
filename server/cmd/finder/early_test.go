package main

import (
	"fmt"
	"math"
	"net/http"
	"slices"
	"testing"
	"testing/synctest"
	"time"
)

// When a direction may end before its time: only if the rest would hardly change the
// result. The cases and numbers are those of tests/unit/early.test.ts.

// earlyLink is samples of a link with this speed at each moment, from the first byte on.
func earlyLink(mbps func(ms float64) float64, until, every float64) []sample {
	s := []sample{{T: 1000}}
	bytes := 0.0
	for ms := every; ms <= until; ms += every {
		bytes += mbps(ms) * every * 1000 / 8
		s = append(s, sample{T: 1000 + ms, Bytes: bytes})
	}
	return s
}

// earlyEnd is when the test would end, in ms, and with what result; 0 if not early.
func earlyEnd(t *testing.T, mbps func(ms float64) float64, every float64) (ms, got, whole float64) {
	t.Helper()
	all := earlyLink(mbps, 10_000, every)
	for i := range all {
		if !steadySpeed(all[:i+1], warmup) {
			continue
		}
		got, err := throughput(all[:i+1], warmup)
		whole, err2 := throughput(all, warmup)
		if err != nil || err2 != nil {
			t.Fatal(err, err2)
		}
		return all[i].T - 1000, got, whole
	}
	return 0, 0, 0
}

func TestSteadySpeedLikeThePage(t *testing.T) {
	if steadySpeed(nil, warmup) {
		t.Error("steady without samples")
	}
	for _, speed := range []float64{1, 100, 940, 10_000} {
		if ms, got, _ := earlyEnd(t, func(float64) float64 { return speed }, 100); ms != 5000 || math.Abs(got/speed-1) > 1e-9 {
			t.Errorf("%v Mbps: %v after %v ms", speed, got, ms)
		}
	}
	step := func(at, before, after float64) func(float64) float64 {
		return func(ms float64) float64 {
			if ms < at {
				return before
			}
			return after
		}
	}
	if ms, _, _ := earlyEnd(t, step(1900, 50, 900), 100); ms != 5000 {
		t.Errorf("a slow start within warm-up: %v ms", ms)
	}
	if ms, got, whole := earlyEnd(t, step(4000, 450, 900), 100); ms != 0 && math.Abs(got/whole-1) >= 0.05 {
		t.Errorf("a slow start after warm-up: %v instead of %v", got, whole)
	}
	for name, mbps := range map[string]func(float64) float64{
		"climbs": func(ms float64) float64 { return ms / 20 },
		"jumps": func(ms float64) float64 {
			if int(ms/1000)%2 == 1 {
				return 80
			}
			return 120
		},
		"stops": func(ms float64) float64 {
			if int(ms)%2000 < 300 {
				return 0
			}
			return 100
		},
		"nothing arrives": func(float64) float64 { return 0 },
	} {
		if ms, _, _ := earlyEnd(t, mbps, 100); ms != 0 {
			t.Errorf("%s: ended after %v ms", name, ms)
		}
	}
	even := func(float64) float64 { return 100 }
	if ms, _, _ := earlyEnd(t, even, 600); ms != 0 {
		t.Errorf("trusted samples too far apart after %v ms", ms)
	}
	if ms, _, _ := earlyEnd(t, even, 500); ms != 5000 {
		t.Errorf("samples just close enough: %v ms", ms)
	}
}

func TestAnEarlyEndIsCloseToTheWholeTest(t *testing.T) {
	seed := int64(7)
	random := func() float64 {
		seed = seed * 48271 % 2147483647
		return float64(seed) / 2147483647
	}
	early := 0
	for run := range 300 {
		wobble := random() * 0.3
		drift := (random() - 0.5) * 0.2
		ms, got, whole := earlyEnd(t, func(ms float64) float64 {
			return 500 * (1 + (random()-0.5)*wobble) * (1 + drift*ms/10_000)
		}, 100)
		if ms == 0 {
			continue
		}
		early++
		if math.Abs(got/whole-1) >= 0.06 {
			t.Errorf("run %d, wobble %v, drift %v: %v instead of %v", run, wobble, drift, got, whole)
		}
	}
	if early <= 100 {
		t.Errorf("%d ended early", early)
	}
}

func TestSteadyPingLikeThePage(t *testing.T) {
	var climbing []float64
	for i := range 30 {
		climbing = append(climbing, float64(20+i*5))
	}
	for name, c := range map[string]struct {
		rtts []float64
		want bool
	}{
		"none":      {nil, false},
		"too few":   {slices.Repeat([]float64{10}, 19), false},
		"enough":    {slices.Repeat([]float64{10}, 20), true},
		"climbing":  {climbing, false},
		"one spike": {append(slices.Repeat([]float64{20}, 29), 400), true},
	} {
		if got := steadyPing(c.rtts); got != c.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}

// An uneven line gets the whole test, and so do uploads to a distant site.
func TestWhatTakesTheWholeTest(t *testing.T) {
	for name, c := range map[string]struct {
		ping               time.Duration
		stops              bool
		share              float64 // of the line's speed that gets through
		wholeDown, wholeUp bool
	}{
		"steady":  {20 * time.Millisecond, false, 1, false, false},
		"uneven":  {20 * time.Millisecond, true, 0.85, true, true},
		"distant": {distant * time.Millisecond, false, 1, false, true},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := &fakeSite{down: 100, up: 40, ping: c.ping, stops: c.stops}
				r, down, _, err := measure(t.Context(), "http://x.example", 0, f.dial(t))
				if err != nil {
					t.Fatal(err)
				}
				if math.Abs(r.Down/(100*c.share)-1) > 0.05 || math.Abs(r.Up/(40*c.share)-1) > 0.05 {
					t.Errorf("measured %v and %v", r.Down, r.Up)
				}
				// Early is after about 5 seconds, and whole is 10.
				seconds := func(bytes int64, mbps float64) float64 { return float64(bytes) * 8 / 1e6 / (mbps * c.share) }
				if s := seconds(down, 100); (s > 8) != c.wholeDown {
					t.Errorf("downloaded for %.1f seconds", s)
				}
				// What was sent includes pieces that were still on their way.
				if s := seconds(f.received.Load(), 40); (s > 8) != c.wholeUp {
					t.Errorf("uploaded for %.1f seconds", s)
				}
			})
		})
	}
}

// The router is asked every 10 seconds, so its count holds up to 20 seconds more than the
// test. A home that uses under 5% of the line in those isn't busy, however short the test.
func TestAShortTestInAQuietHome(t *testing.T) {
	now := time.Now()
	for name, c := range map[string]struct {
		seconds float64 // of each direction
		other   float64 // bytes that the home received meanwhile
		want    string
	}{
		"short, 4.5% of the line": {5, 0.045 * 12.5e6 * 30, "quiet"},
		"short, a big download":   {5, 40e6, "busy"},
		"whole, a little":         {10, 0.045 * 12.5e6 * 30, "quiet"},
		"whole, a big download":   {10, 40e6, "busy"},
	} {
		down, up := int64(c.seconds*12.5e6), int64(c.seconds*2.5e6)
		b := &beside{}
		b.meter = &meter{b: b}
		for i := range 4 { // from 9 seconds before the test until 21 after it began
			part := float64(i) / 3
			b.meter.raw = append(b.meter.raw, reading{
				at:   now.Add(time.Duration(i*10-9) * time.Second),
				down: uint64(part * (float64(down)*1.05 + c.other)), up: uint64(part * float64(up) * 1.05), wide: true,
			})
		}
		r := speedTest{Down: 100, Up: 20}
		(&tester{b: b}).compare(t.Context(), &r, now, now.Add(12*time.Second), down, up, true)
		if r.Home != c.want || r.Counter != "ok" {
			t.Errorf("%s: %+v", name, r)
		}
	}
}

// One quick ping just before the upload doesn't make a distant site a near one.
func TestAQuickPingIsNoNearSite(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fakeSite{down: 100, up: 40, ping: 90 * time.Millisecond}
		quick := 0
		f.odd = func(w http.ResponseWriter, r *http.Request, what string) bool {
			f.mu.Lock()
			loaded := slices.Contains(f.asked, "GET /0123abcd/download") && !slices.Contains(f.asked, "POST /0123abcd/upload")
			f.mu.Unlock()
			if what != "GET /0123abcd" || !loaded || f.busy.Load() > 0 {
				return false
			}
			quick++
			fmt.Fprintf(w, `{"t":%v,"bytes":0}`, float64(f.since().Microseconds())/1000)
			return true
		}
		if _, _, _, err := measure(t.Context(), "http://x.example", 0, f.dial(t)); err != nil {
			t.Fatal(err)
		}
		if seconds := float64(f.received.Load()) * 8 / 1e6 / 40; quick == 0 || seconds < 8 {
			t.Errorf("%d quick pings, uploaded for only %.1f seconds", quick, seconds)
		}
	})
}
