package main

import (
	"bytes"
	"encoding/json"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

func TestPlacing(t *testing.T) {
	b, err := os.ReadFile("testdata/placing.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name      string
		Hours     []tally
		Loss, Lag []place
	}
	if err := json.Unmarshal(b, &cases); err != nil || len(cases) < 10 {
		t.Fatal(err, len(cases))
	}
	for _, c := range cases {
		for k, want := range map[kind][]place{loss: c.Loss, lag: c.Lag} {
			var got []place
			for _, h := range c.Hours {
				got = append(got, h.where(k, judges(c.Hours, k)))
			}
			if !slices.Equal(got, want) {
				t.Errorf("%s, kind %d: %q, want %q", c.Name, k, got, want)
			}
		}
	}
}

// A day on a made-up connection: calm, but bad from hour 4 to 10.
func TestFindsLagAndLoss(t *testing.T) {
	type parts = [4]float64
	bad := func(p, always parts) func(*fakeNet) parts {
		return func(f *fakeNet) parts {
			if h := time.Since(f.start).Hours(); h >= 4 && h < 10 {
				return p
			}
			return always
		}
	}
	for _, c := range []struct {
		name        string
		drops, slow func(*fakeNet) parts
		vpn         bool
		cuts        []cut
		loss, lag   place
	}{
		{name: "clean"},
		{name: "loss at home", drops: bad(parts{0.03}, parts{}), loss: inHome},
		{name: "loss on the line", drops: bad(parts{0, 0.03}, parts{}), loss: onTheLine},
		{name: "loss beyond", drops: bad(parts{0, 0, 0.03}, parts{}), loss: farther},
		{name: "lag at home", slow: bad(parts{100}, parts{}), lag: inHome},
		{name: "lag on the line", slow: bad(parts{0, 100}, parts{}), lag: onTheLine},
		{name: "lag beyond", slow: bad(parts{0, 0, 100}, parts{}), lag: farther},
		{name: "only the router's own pings", drops: bad(parts{3: 0.2}, parts{3: 0.2}), slow: bad(parts{3: 100}, parts{})},
		{name: "that router, loss on the line", drops: bad(parts{0, 0.03, 0, 0.2}, parts{3: 0.2}), loss: homeLine},
		{name: "loss through a VPN", vpn: true, drops: bad(parts{0, 0.03}, parts{}), loss: afterHome},
		{name: "one service ignores pings", cuts: []cut{{"one", 0, 48 * time.Hour}}},
		{name: "the same, loss on the line", cuts: []cut{{"one", 0, 48 * time.Hour}}, drops: bad(parts{0, 0.03}, parts{}), loss: onTheLine},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			n := watch(t, &fakeNet{drops: c.drops, slow: c.slow, vpn: c.vpn, cuts: c.cuts}, 12*time.Hour)
			if len(n.outages) > 0 {
				t.Errorf("outages: %v", n.outages)
			}
			var ts []tally
			for _, h := range n.hours {
				ts = append(ts, h.Steps)
			}
			for k, want := range map[kind]place{loss: c.loss, lag: c.lag} {
				counts := map[place]int{}
				for i, s := range ts {
					p := s.where(k, judges(ts, k))
					if counts[p]++; p != fine && (i < 4 || i >= 10) {
						t.Errorf("hour %d was fine, but kind %d is %q: %v", i, k, p, s)
					}
				}
				// By chance, an hour now and then is too mixed to tell.
				if want != fine && (counts[want] < 4 || counts[want]+counts[nowhere] < 6) {
					t.Errorf("kind %d: %v, want 6 of %q", k, counts, want)
				}
			}
		})
	}
}

// After sleep or on another router, what was usual before says nothing.
func TestForgetsWhatWasUsual(t *testing.T) {
	far := func(f *fakeNet) [4]float64 {
		if time.Since(f.start) > 2*time.Hour {
			return [4]float64{0, 0, 200} // a network farther away
		}
		return [4]float64{}
	}
	synctest.Test(t, func(t *testing.T) {
		f := &fakeNet{start: time.Now(), slow: far}
		n := &notes{}
		w := newWatcher(f, n, false)
		w.woke, w.lastRun = clock(), clock()
		for time.Since(f.start) < 4*time.Hour {
			if s := time.Since(f.start); s > 2*time.Hour && s < 2*time.Hour+3*time.Second {
				time.Sleep(time.Minute)
			}
			w.round(t.Context(), clock())
			time.Sleep(every)
		}
		w.stop(clock())
		time.Sleep(2 * slowWait)
		for _, h := range n.hours {
			if h.Steps[2][2] > 5 {
				t.Errorf("slow pings after waking somewhere else: %v", h.Steps)
			}
		}
	})
}

func TestShowsLagLive(t *testing.T) {
	during := func(p [4]float64) func(*fakeNet) [4]float64 {
		return func(f *fakeNet) [4]float64 {
			if s := time.Since(f.start).Seconds(); s > 20 && s < 45 {
				return p
			}
			return [4]float64{}
		}
	}
	for _, c := range []struct {
		f    fakeNet
		want string
	}{
		{fakeNet{}, "Ping rose by 0 ms at most."},
		{fakeNet{slow: during([4]float64{0, 150})}, "Ping rose by 150 ms. Most of it builds up on the line to your provider."},
		{fakeNet{slow: during([4]float64{90})}, "Ping rose by 90 ms. Most of it builds up between this computer and the router."},
		{fakeNet{slow: during([4]float64{0, 0, 80})}, "in the provider's network or beyond"},
		{fakeNet{slow: during([4]float64{0, 150}), vpn: true}, "Most of it builds up after your router."},
		{fakeNet{slow: during([4]float64{0, 150}), routerIgnores: true}, "Router     can't be measured"},
		{fakeNet{slow: during([4]float64{0, 150, 0, 400})}, "at home or on the line"},
		{fakeNet{slow: during([4]float64{80, 80})}, "It isn't clear where"},
		{fakeNet{cuts: []cut{{"one", 0, time.Hour}}, slow: during([4]float64{0, 150})}, "on the line to your provider."},
	} {
		synctest.Test(t, func(t *testing.T) {
			f := c.f
			f.start = time.Now()
			var out bytes.Buffer
			if err := showLag(t.Context(), &f, &out); err != nil || !strings.Contains(out.String(), c.want) {
				t.Errorf("%v\n%swant %q", err, out.String(), c.want)
			}
			if took := time.Since(f.start); took > 70*time.Second {
				t.Errorf("took %v", took)
			}
		})
	}
	synctest.Test(t, func(t *testing.T) {
		f := &fakeNet{start: time.Now(), cuts: []cut{{"beyond", 0, time.Hour}}}
		if err := showLag(t.Context(), f, &bytes.Buffer{}); err == nil {
			t.Error("no internet, no error")
		}
	})
}

func TestReportsTroubles(t *testing.T) {
	if got := allTroubles([]hour{{Rounds: 1800}}); got != nil {
		t.Errorf("an older finder's hours: %q", got)
	}
	calm := hour{Steps: tally{{1800, 0, 0}, {1800, 0, 0}, {1800, 1, 0}}}
	line := hour{Steps: tally{{1800, 0, 0}, {1800, 50, 400}, {1800, 52, 400}}}
	got := strings.Join(allTroubles([]hour{calm, line, calm, line}), "\n")
	want := `In 2 of 4 hours 1% or more of pings got lost: 2 on the line to your provider.
In 2 of 4 hours 5% or more of pings took 60 ms longer than usual: 2 on the line to your provider.
Slow pings on the line often come from big downloads or uploads at home, not from the provider.`
	if got != want {
		t.Error(got)
	}
	if got := allTroubles([]hour{calm}); len(got) != 2 || !strings.HasPrefix(got[0], "In none of 1 hour") {
		t.Errorf("%q", got)
	}
}

// scripts/finder-net.sh runs this on a simulated network: two hours of real pings, at once.
func TestOnNetwork(t *testing.T) {
	want, on := os.LookupEnv("FINDER_NET")
	if !on {
		t.Skip("only on a simulated network")
	}
	var mu sync.Mutex
	var sum timings
	var wg sync.WaitGroup
	p := realProber{}
	at := 0
	for range 5 { // these pings can get lost too
		at = max(at, p.findProvider(p.network().router))
	}
	for n := range 20 { // Linux sends no more than 50 replies at once

		wg.Go(func() {
			w := newWatcher(p, &notes{}, false)
			w.providerAt = at
			time.Sleep(time.Duration(n) * time.Millisecond)
			for i := range 180 {
				w.turn = i
				w.time(w.look(false))
				time.Sleep(20 * time.Millisecond)
			}
			mu.Lock()
			defer mu.Unlock()
			for i, v := range w.times.pings {
				sum.sent[i] += w.times.sent[i]
				sum.pings[i] = append(sum.pings[i], v...)
			}
		})
	}
	wg.Wait()
	c := sum.tally()
	if got := c.where(loss, judges([]tally{c}, loss)); string(got) != want {
		t.Errorf("loss is %q, want %q: %v", got, want, c)
	}
}

// allTroubles is what a report on everything known says.
func allTroubles(hours []hour) []string { return troubles(hours, hours) }
