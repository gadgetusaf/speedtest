package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
	_ "time/tzdata" // the daylight saving cases need New York everywhere
)

// fndlagSequenceNet is a connection whose every ping is scripted by when it is sent:
// slot 0 is the first ping of the quiet phase, and a slot lasts 200 ms.
type fndlagSequenceNet struct {
	net       network
	provider  int                       // steps away
	finding   time.Duration             // how long looking for the provider takes
	search    func(try int) bool        // which of the first tries is answered; nil is all
	ms        [3]func(slot int) float64 // router, provider, internet; negative is lost, nil is usual
	mu        sync.Mutex                // guards what follows
	begun     time.Time                 // when a public service first answered
	searched  []int                     // services tried before that
	sent      [3][]time.Duration        // when each ping left, since begun
	services  map[int]int               // pings to each service since begun
	stepped   map[int]int               // pings to each number of steps
	routers   map[netip.Addr]int        // pings to each router
	foundWith []netip.Addr              // what findProvider was told
	seconds   int                       // second tries, which also connect
}

var fndlagSequenceRouter = netip.MustParseAddr("192.168.7.1")

func fndlagSequenceCalm() *fndlagSequenceNet {
	return &fndlagSequenceNet{net: network{router: fndlagSequenceRouter}, provider: 3,
		services: map[int]int{}, stepped: map[int]int{}, routers: map[netip.Addr]int{}}
}

// fndlagSequenceWhen gives pings sent from slot from up to slot to another time.
func fndlagSequenceWhen(usual, then float64, from, to int) func(int) float64 {
	return func(slot int) float64 {
		if slot >= from && slot < to {
			return then
		}
		return usual
	}
}

func (f *fndlagSequenceNet) ping(step int) (time.Duration, bool) {
	f.mu.Lock()
	at := time.Since(f.begun)
	f.sent[step] = append(f.sent[step], at)
	f.mu.Unlock()
	took := [3]float64{3, 8, 15}[step]
	if f.ms[step] != nil {
		took = f.ms[step](int(at / (200 * time.Millisecond)))
	}
	if took < 0 {
		time.Sleep(pingWait)
		return 0, false
	}
	rtt := time.Duration(took * float64(time.Millisecond))
	time.Sleep(rtt)
	return rtt, true
}

func (f *fndlagSequenceNet) note(second bool, do func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if second {
		f.seconds++
	}
	do()
}

func (f *fndlagSequenceNet) network() network { return f.net }
func (f *fndlagSequenceNet) router(a netip.Addr, second bool) (time.Duration, bool) {
	f.note(second, func() { f.routers[a]++ })
	return f.ping(0)
}
func (f *fndlagSequenceNet) step(n int) (time.Duration, bool) {
	f.note(false, func() { f.stepped[n]++ })
	return f.ping(1)
}
func (f *fndlagSequenceNet) public(i int, second bool) (time.Duration, bool) {
	if f.begun.IsZero() { // still searching, one at a time
		f.note(second, func() { f.searched = append(f.searched, i) })
		if f.search != nil && !f.search(len(f.searched)-1) {
			time.Sleep(pingWait)
			return 0, false
		}
		f.begun = time.Now()
		return time.Millisecond, true
	}
	f.note(second, func() { f.services[i]++ })
	return f.ping(2)
}
func (f *fndlagSequenceNet) findProvider(r netip.Addr) int {
	f.foundWith = append(f.foundWith, r)
	time.Sleep(f.finding)
	return f.provider
}
func (f *fndlagSequenceNet) lookup() bool { panic("lag needs no name lookups") }
func (f *fndlagSequenceNet) site() bool   { panic("lag needs no site") }

const (
	fndlagSequenceQuiet   = "Measuring the quiet connection. Leave it alone for 10 seconds.\n"
	fndlagSequenceBusy    = "Now start a speed test, on any device at home. This takes 50 seconds.\n"
	fndlagSequenceStopped = "stopped before the end"
	fndlagSequenceQueue   = " Look for “Smart Queue” or “QoS” in your router's settings: it keeps big transfers from holding up everything else."
	fndlagSequenceLine    = "Most of it builds up on the line to your provider." + fndlagSequenceQueue
	fndlagSequenceBeyond  = "Most of it builds up in the provider's network or beyond, which nothing at home can change."
	fndlagSequenceHome    = "Most of it builds up between this computer and the router. Use a cable, or move closer to the router."
	fndlagSequenceLittle  = "Ping rose by 0 ms at most. That is little, if the speed test ran during these 50 seconds."
)

// fndlagSequenceResult is the table's three rows and the verdict, without the padding.
func fndlagSequenceResult(out string) []string {
	_, table, _ := strings.Cut(out, "Lost\n")
	var got []string
	for line := range strings.Lines(table) {
		if words := strings.Fields(line); len(words) > 0 {
			got = append(got, strings.Join(words, " "))
		}
	}
	return got
}

func fndlagSequenceError(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil || err.Error() != want {
		t.Errorf("error %v, want %q", err, want)
	}
}

func TestSequence_fndlagWhenThingsHappen(t *testing.T) {
	when := fndlagSequenceWhen
	const router, provider = "Router 3.0 ms 3.0 ms 0.0%", "Provider 8.0 ms 8.0 ms 0.0%"
	for _, c := range []struct {
		name                       string
		router, provider, internet func(int) float64
		want                       []string
	}{
		{"speed test started 2 s too early", nil, when(8, 108, 40, 200), when(15, 115, 40, 200),
			[]string{router, "Provider 8.0 ms 108.0 ms 0.0%", "Internet 15.0 ms 115.0 ms 0.0%", "Ping rose by 100 ms. " + fndlagSequenceLine}},
		{"busy only before being told", nil, when(8, 108, 0, 50), when(15, 115, 0, 50),
			[]string{router, "Provider 108.0 ms 8.0 ms 0.0%", "Internet 115.0 ms 15.0 ms 0.0%", fndlagSequenceLittle}},
		{"a hiccup of 3 s is no busy connection", nil, nil, when(15, 515, 100, 115),
			[]string{router, provider, "Internet 15.0 ms 15.0 ms 0.0%", fndlagSequenceLittle}},
		{"a speed test of only 6 s", nil, when(8, 108, 100, 130), when(15, 115, 100, 130),
			[]string{router, "Provider 8.0 ms 108.0 ms 0.0%", "Internet 15.0 ms 115.0 ms 0.0%", "Ping rose by 100 ms. " + fndlagSequenceLine}},
		// The middle of the last 8 seconds is slot 280, that of the first ones the 21st fastest.
		{"slower and slower until the very end", nil, nil, func(slot int) float64 { return 15 + float64(max(0, slot-50)) },
			[]string{router, provider, "Internet 15.0 ms 245.0 ms 0.0%", "Ping rose by 230 ms. " + fndlagSequenceBeyond}},
		{"slowest at once, then better and better", nil, nil, func(slot int) float64 {
			if slot < 50 {
				return 15
			}
			return 315 - float64(slot-50)
		}, []string{router, provider, "Internet 15.0 ms 296.0 ms 0.0%", "Ping rose by 281 ms. " + fndlagSequenceBeyond}},
		{"the router is slow at another moment", when(3, 203, 200, 250), when(8, 108, 80, 130), when(15, 115, 80, 130),
			[]string{router, "Provider 8.0 ms 108.0 ms 0.0%", "Internet 15.0 ms 115.0 ms 0.0%", "Ping rose by 100 ms. " + fndlagSequenceLine}},
		{"a gap of 3 s, then slow", nil,
			func(slot int) float64 { return when(when(8, 108, 115, 250)(slot), -1, 100, 115)(slot) },
			func(slot int) float64 { return when(when(15, 115, 115, 250)(slot), -1, 100, 115)(slot) },
			[]string{router, "Provider 8.0 ms 108.0 ms 5.0%", "Internet 15.0 ms 115.0 ms 5.0%", "Ping rose by 100 ms. " + fndlagSequenceLine}},
		{"the internet fails for good once busy", nil, nil, when(15, -1, 50, 300),
			[]string{router, provider, "Internet can't be measured", "Too many pings to the internet got lost to say more."}},
		{"the internet comes back only after the quiet part", nil, nil, when(15, -1, 0, 50),
			[]string{router, provider, "Internet can't be measured", "Too many pings to the internet got lost to say more."}},
		{"the router falls silent once busy", when(3, -1, 50, 300), when(8, 108, 50, 300), when(15, 115, 50, 300),
			[]string{"Router can't be measured", "Provider 8.0 ms 108.0 ms 0.0%", "Internet 15.0 ms 115.0 ms 0.0%",
				"Ping rose by 100 ms. Most of it builds up at home or on the line to your provider; your router can't be measured. With a cable to the router, it is most likely the line." + fndlagSequenceQueue}},
		{"the router wakes only after the quiet part", when(3, -1, 0, 50), nil, when(15, 115, 50, 300),
			[]string{"Router can't be measured", provider, "Internet 15.0 ms 115.0 ms 0.0%", "Ping rose by 100 ms. " + fndlagSequenceBeyond}},
		{"the provider falls silent once busy", nil, when(8, -1, 50, 300), when(15, 115, 50, 300),
			[]string{router, "Provider can't be measured", "Internet 15.0 ms 115.0 ms 0.0%", "Ping rose by 100 ms. Most of it builds up after your router." + fndlagSequenceQueue}},
		{"the router wakes during the quiet part",
			func(slot int) float64 { return when(when(3, 103, 50, 300)(slot), -1, 0, 24)(slot) }, when(8, 108, 50, 300), when(15, 115, 50, 300),
			[]string{"Router 3.0 ms 103.0 ms 8.0%", "Provider 8.0 ms 108.0 ms 0.0%", "Internet 15.0 ms 115.0 ms 0.0%", "Ping rose by 100 ms. " + fndlagSequenceHome}},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := fndlagSequenceCalm()
				f.ms = [3]func(int) float64{c.router, c.provider, c.internet}
				var out bytes.Buffer
				if err := showLag(t.Context(), f, &out); err != nil {
					t.Fatal(err)
				}
				if got := fndlagSequenceResult(out.String()); !slices.Equal(got, c.want) {
					t.Errorf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(c.want, "\n"))
				}
			})
		})
	}
}

// Seven good seconds, an outage of ten and then half a minute of slow ones are plenty to compare.
func TestSequence_fndlagSlowAfterAnOutage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := fndlagSequenceCalm()
		f.ms[2] = func(slot int) float64 {
			return fndlagSequenceWhen(fndlagSequenceWhen(15, 115, 135, 300)(slot), -1, 85, 135)(slot)
		}
		var out bytes.Buffer
		if err := showLag(t.Context(), f, &out); err != nil {
			t.Fatal(err)
		}
		got := fndlagSequenceResult(out.String())
		want := []string{"Router 3.0 ms 3.0 ms 0.0%", "Provider 8.0 ms 8.0 ms 0.0%", "Internet 15.0 ms 115.0 ms 16.7%", "Ping rose by 100 ms. " + fndlagSequenceBeyond}
		if !slices.Equal(got, want) {
			t.Errorf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
		}
	})
}

func TestSequence_fndlagSearchesFirst(t *testing.T) {
	run := func(t *testing.T, f *fndlagSequenceNet, then func(t *testing.T, out string, err error, took time.Duration)) {
		synctest.Test(t, func(t *testing.T) {
			start := time.Now()
			var out bytes.Buffer
			err := showLag(t.Context(), f, &out)
			then(t, out.String(), err, time.Since(start))
		})
	}
	t.Run("no network", func(t *testing.T) {
		f := fndlagSequenceCalm()
		f.net.offline = true
		run(t, f, func(t *testing.T, out string, err error, _ time.Duration) {
			fndlagSequenceError(t, err, "this computer has no network at all")
			if out != "" || len(f.foundWith)+len(f.searched)+len(f.sent[0]) != 0 {
				t.Errorf("printed %q, looked for the provider with %v, tried services %v", out, f.foundWith, f.searched)
			}
		})
	})
	t.Run("nobody answers", func(t *testing.T) {
		f := fndlagSequenceCalm()
		f.search = func(int) bool { return false }
		run(t, f, func(t *testing.T, out string, err error, took time.Duration) {
			fndlagSequenceError(t, err, "the internet doesn't answer pings, so there is nothing to compare")
			if want := []int{0, 1, 2, 0, 1, 2}; !slices.Equal(f.searched, want) {
				t.Errorf("tried services %v, want each twice: %v", f.searched, want)
			}
			if out != "" || took != 6*pingWait {
				t.Errorf("printed %q after %v, want nothing and 6 s", out, took)
			}
		})
	})
	t.Run("a service answers in the second round and is kept", func(t *testing.T) {
		f := fndlagSequenceCalm()
		f.search = func(try int) bool { return try == 4 }
		run(t, f, func(t *testing.T, _ string, err error, _ time.Duration) {
			if want := []int{0, 1, 2, 0, 1}; err != nil || !slices.Equal(f.searched, want) {
				t.Errorf("tried services %v, want %v; error %v", f.searched, want, err)
			}
			if len(f.services) != 1 || f.services[1] != 300 {
				t.Errorf("pings by service: %v, want 300 to service 1, as their distances differ", f.services)
			}
		})
	})
	t.Run("the VPN hides the provider", func(t *testing.T) {
		f := fndlagSequenceCalm()
		f.net.vpn = true
		run(t, f, func(t *testing.T, out string, err error, _ time.Duration) {
			if err != nil || len(f.foundWith) != 0 || len(f.stepped) != 0 {
				t.Errorf("error %v; looked for the provider %v, pinged steps %v", err, f.foundWith, f.stepped)
			}
			if got := fndlagSequenceResult(out); len(got) != 4 || got[1] != "Provider can't be measured" {
				t.Errorf("result %q", got)
			}
		})
	})
	t.Run("no provider found", func(t *testing.T) {
		f := fndlagSequenceCalm()
		f.provider = 0
		run(t, f, func(t *testing.T, out string, err error, _ time.Duration) {
			if got := fndlagSequenceResult(out); err != nil || len(f.stepped) != 0 || len(got) != 4 || got[1] != "Provider can't be measured" {
				t.Errorf("error %v, pinged steps %v, result %q", err, f.stepped, got)
			}
		})
	})
	t.Run("no router found", func(t *testing.T) {
		f := fndlagSequenceCalm()
		f.net.router = netip.Addr{}
		run(t, f, func(t *testing.T, out string, err error, _ time.Duration) {
			if got := fndlagSequenceResult(out); err != nil || len(f.routers) != 0 || len(got) != 4 || got[0] != "Router can't be measured" || got[2] != "Internet 15.0 ms 15.0 ms 0.0%" {
				t.Errorf("error %v, pinged routers %v, result %q", err, f.routers, got)
			}
		})
	})
	t.Run("what was found is what gets pinged", func(t *testing.T) {
		f := fndlagSequenceCalm()
		f.provider = 5
		run(t, f, func(t *testing.T, _ string, err error, _ time.Duration) {
			if err != nil || !slices.Equal(f.foundWith, []netip.Addr{fndlagSequenceRouter}) || f.stepped[5] != 60 || len(f.stepped) != 1 || f.routers[fndlagSequenceRouter] != 300 || len(f.routers) != 1 {
				t.Errorf("error %v, provider looked for with %v, pinged steps %v and routers %v", err, f.foundWith, f.stepped, f.routers)
			}
			if f.seconds != 0 {
				t.Errorf("%d second tries: connecting would hide how slow pings are", f.seconds)
			}
		})
	})
}

func TestSequence_fndlagKeepsPace(t *testing.T) {
	// Every reply takes nearly a second, so five pings are always under way at once.
	synctest.Test(t, func(t *testing.T) {
		f := fndlagSequenceCalm()
		for i := range f.ms {
			f.ms[i] = func(int) float64 { return 990 }
		}
		start := time.Now()
		var out bytes.Buffer
		if err := showLag(t.Context(), f, &out); err != nil {
			t.Fatal(err)
		}
		if took := time.Since(start); took != 60*time.Second+790*time.Millisecond {
			t.Errorf("took %v, want 60.79 s: a minute, and the wait for the last reply", took)
		}
		for i, every := range []time.Duration{200 * time.Millisecond, time.Second, 200 * time.Millisecond} {
			if want := int(time.Minute / every); len(f.sent[i]) != want {
				t.Errorf("step %d: %d pings, want %d", i, len(f.sent[i]), want)
			}
			for n, at := range f.sent[i] {
				if at != time.Duration(n)*every {
					t.Errorf("step %d: ping %d left at %v, want %v", i, n, at, time.Duration(n)*every)
					break
				}
			}
		}
		want := []string{"Router 990.0 ms 990.0 ms 0.0%", "Provider 990.0 ms 990.0 ms 0.0%", "Internet 990.0 ms 990.0 ms 0.0%", fndlagSequenceLittle}
		if got := fndlagSequenceResult(out.String()); !slices.Equal(got, want) {
			t.Errorf("got %q, want %q", got, want)
		}
	})
}

// fndlagSequenceScreen notes when each thing was printed, and can hang on one of them.
type fndlagSequenceScreen struct {
	bytes.Buffer
	at   map[string]time.Time
	hang string
}

func (s *fndlagSequenceScreen) Write(b []byte) (int, error) {
	if s.at == nil {
		s.at = map[string]time.Time{}
	}
	s.at[string(b)] = time.Now()
	if string(b) == s.hang {
		time.Sleep(5 * time.Second)
	}
	return s.Buffer.Write(b)
}

func TestSequence_fndlagTellsWhenToStart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := fndlagSequenceCalm()
		f.finding = 3 * time.Second
		f.search = func(try int) bool { return try == 2 }
		start := time.Now()
		var out fndlagSequenceScreen
		if err := showLag(t.Context(), f, &out); err != nil {
			t.Fatal(err)
		}
		quiet, busy := out.at[fndlagSequenceQuiet], out.at[fndlagSequenceBusy]
		if got := quiet.Sub(start); got != 5*time.Second {
			t.Errorf("asked for quiet after %v, want 5 s, when the searches are done", got)
		}
		if got := busy.Sub(quiet); got != 10*time.Second {
			t.Errorf("asked for a speed test %v later, but promised 10 s", got)
		}
		want := fndlagSequenceQuiet + fndlagSequenceBusy + `
Ping           Quiet   Busiest    Lost
Router        3.0 ms    3.0 ms    0.0%
Provider      8.0 ms    8.0 ms    0.0%
Internet     15.0 ms   15.0 ms    0.0%

` + fndlagSequenceLittle + "\n"
		if out.String() != want {
			t.Errorf("got\n%s\nwant\n%s", out.String(), want)
		}
	})
}

// A terminal can be paused. Afterwards the missed pings mustn't leave all at once.
func TestSequence_fndlagSurvivesAPausedTerminal(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := fndlagSequenceCalm()
		out := fndlagSequenceScreen{hang: fndlagSequenceBusy}
		if err := showLag(t.Context(), f, &out); err != nil {
			t.Fatal(err)
		}
		if len(f.sent[2]) != 300 {
			t.Fatalf("%d pings to the internet, want 300", len(f.sent[2]))
		}
		for i := 2; i < 300; i++ {
			if gap := f.sent[2][i] - f.sent[2][i-2]; gap < 200*time.Millisecond {
				t.Errorf("pings %d to %d left within %v", i-2, i, gap)
			}
		}
	})
}

func TestSequence_fndlagStops(t *testing.T) {
	for _, c := range []struct {
		name  string
		after time.Duration
		pings int
		out   string
	}{
		{"before it began", 0, 1, fndlagSequenceQuiet},
		{"in the quiet part", 5100 * time.Millisecond, 26, fndlagSequenceQuiet},
		{"in the busy part", 30100 * time.Millisecond, 151, fndlagSequenceQuiet + fndlagSequenceBusy},
		{"after the last ping", 59900 * time.Millisecond, 300, fndlagSequenceQuiet + fndlagSequenceBusy},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := fndlagSequenceCalm()
				f.ms[2] = func(int) float64 { return 700 }
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				if c.after == 0 {
					cancel()
				} else {
					time.AfterFunc(c.after, cancel)
				}
				start := time.Now()
				var out bytes.Buffer
				err := showLag(ctx, f, &out)
				took := time.Since(start)
				fndlagSequenceError(t, err, fndlagSequenceStopped)
				if out.String() != c.out {
					t.Errorf("printed %q, want %q", out.String(), c.out)
				}
				// The last ping before the stop is still answered, and nobody is left behind.
				last := time.Duration(c.pings-1) * 200 * time.Millisecond
				if want := last + 700*time.Millisecond; took != want {
					t.Errorf("returned after %v, want %v", took, want)
				}
				time.Sleep(5 * time.Second)
				if len(f.sent[2]) != c.pings {
					t.Errorf("%d pings, want %d", len(f.sent[2]), c.pings)
				}
			})
		})
	}
}

func TestSequence_fndlagStopsWhileSearching(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := fndlagSequenceCalm()
		f.search = func(int) bool { return false }
		ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
		defer cancel()
		start := time.Now()
		err := showLag(ctx, f, &bytes.Buffer{})
		fndlagSequenceError(t, err, fndlagSequenceStopped)
		if took := time.Since(start); took > 2*time.Second {
			t.Errorf("stopped %v after it began, though Ctrl+C came after 0.5 s", took)
		}
	})
}

func TestSequence_fndlagAgainAfterStopping(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		slow := func() *fndlagSequenceNet {
			f := fndlagSequenceCalm()
			f.ms[2] = fndlagSequenceWhen(15, 415, 50, 300)
			return f
		}
		ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second+time.Millisecond)
		defer cancel()
		fndlagSequenceError(t, showLag(ctx, slow(), &bytes.Buffer{}), fndlagSequenceStopped)
		// One slow connection and a calm one at the same time, as from two terminals.
		var wg sync.WaitGroup
		var out [2]bytes.Buffer
		for i, f := range []*fndlagSequenceNet{fndlagSequenceCalm(), slow()} {
			wg.Go(func() {
				if err := showLag(t.Context(), f, &out[i]); err != nil {
					t.Errorf("run %d: %v", i, err)
				}
			})
		}
		wg.Wait()
		for i, want := range []string{fndlagSequenceLittle, "Ping rose by 400 ms. " + fndlagSequenceBeyond} {
			if got := fndlagSequenceResult(out[i].String()); len(got) != 4 || got[3] != want {
				t.Errorf("run %d: %q, want the verdict %q", i, got, want)
			}
		}
	})
}

// fndlagSequenceStart runs a command that only reads results, and returns what it printed.
func fndlagSequenceStart(t *testing.T, args ...string) (string, error) {
	t.Helper()
	f, err := os.CreateTemp(t.TempDir(), "stdout")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	old := os.Stdout
	os.Stdout = f
	defer func() { os.Stdout = old }()
	failed := start(args)
	b, err := os.ReadFile(f.Name())
	if err != nil {
		t.Fatal(err)
	}
	return string(b), failed
}

func fndlagSequenceStore(t *testing.T, dir string) (*store, func()) {
	t.Helper()
	s, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	return s, unlock
}

func fndlagSequenceRead(t *testing.T, path string) (r results) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(b, &r)
	}
	if err != nil {
		t.Fatalf("%s: %v\n%s", path, err, b)
	}
	return r
}

func fndlagSequenceFiles(t *testing.T, dir string) (names []string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func fndlagSequenceZone(t *testing.T, name string) {
	t.Helper()
	zone, err := time.LoadLocation(name)
	if err != nil {
		t.Fatal(err)
	}
	old := time.Local
	time.Local = zone
	t.Cleanup(func() { time.Local = old })
}

func TestSequence_fndlagExports(t *testing.T) {
	// The made-up clock starts at midnight, January 1, 2000 UTC.
	with := func(name string, f func(t *testing.T, dir, file string)) {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f(t, filepath.Join(t.TempDir(), "results"), filepath.Join(t.TempDir(), "out.json"))
			})
		})
	}
	with("twice while the finder is running", func(t *testing.T, dir, file string) {
		s, unlock := fndlagSequenceStore(t, dir)
		defer unlock()
		h := at(time.Now())
		var before results
		for i := 1; i <= 2; i++ {
			time.Sleep(time.Minute)
			s.now(hour{At: h, Watched: ms(i * 60_000), Rounds: 30 * i}, nil)
			out, err := fndlagSequenceStart(t, "export", "-dir", dir, "-o", file)
			if err != nil || out != "Wrote "+file+"\n" {
				t.Fatalf("export %d: %v, printed %q", i, err, out)
			}
			r := fndlagSequenceRead(t, file)
			if r.App != "speedtest-finder" || r.Version != 1 || r.Made != h+ms(i*60_000) || len(r.Hours) != 1 || r.Hours[0].Rounds != 30*i {
				t.Errorf("export %d: %+v", i, r)
			}
			if r.ID == "" || i == 2 && r.ID != before.ID {
				t.Errorf("export %d: id %q after %q; the page needs it to replace the older one", i, r.ID, before.ID)
			}
			before = r
		}
		if got := fndlagSequenceFiles(t, filepath.Dir(file)); !slices.Equal(got, []string{"out.json"}) {
			t.Errorf("files left: %v", got)
		}
		if got := fndlagSequenceFiles(t, dir); !slices.Equal(got, []string{"lock", nowName, logName}) {
			t.Errorf("exporting changed the running finder's folder: %v", got)
		}
	})
	with("over what an interrupted export left", func(t *testing.T, dir, file string) {
		s, unlock := fndlagSequenceStore(t, dir)
		s.hour(hour{At: at(time.Now()), Watched: 60_000, Rounds: 30})
		unlock()
		if err := os.WriteFile(file+".new", bytes.Repeat([]byte("x"), 5000), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := fndlagSequenceStart(t, "export", "-dir", dir, "-o", file); err != nil {
			t.Fatal(err)
		}
		if r := fndlagSequenceRead(t, file); len(r.Hours) != 1 || r.Hours[0].Rounds != 30 {
			t.Errorf("%+v", r)
		}
		if got := fndlagSequenceFiles(t, filepath.Dir(file)); !slices.Equal(got, []string{"out.json"}) {
			t.Errorf("files left: %v", got)
		}
	})
	with("until the results are 90 days old", func(t *testing.T, dir, file string) {
		s, unlock := fndlagSequenceStore(t, dir)
		s.hour(hour{At: at(time.Now()), Watched: 60_000, Rounds: 30})
		unlock()
		time.Sleep(89 * 24 * time.Hour)
		if _, err := fndlagSequenceStart(t, "export", "-dir", dir, "-o", file); err != nil {
			t.Fatalf("after 89 days: %v", err)
		}
		kept, _ := os.ReadFile(file)
		time.Sleep(3 * 24 * time.Hour)
		out, err := fndlagSequenceStart(t, "export", "-dir", dir, "-o", file)
		fndlagSequenceError(t, err, "nothing recorded yet")
		if b, _ := os.ReadFile(file); out != "" || len(kept) == 0 || !bytes.Equal(b, kept) {
			t.Errorf("printed %q; the earlier export went from %s to %s", out, kept, b)
		}
	})
	with("printed, after a failure that prints nothing", func(t *testing.T, dir, _ string) {
		out, err := fndlagSequenceStart(t, "export", "-dir", dir, "-o", "-")
		fndlagSequenceError(t, err, "nothing recorded yet")
		if _, gone := os.Stat(dir); out != "" || !os.IsNotExist(gone) {
			t.Errorf("printed %q, which would end up in the file; folder: %v", out, gone)
		}
		s, unlock := fndlagSequenceStore(t, dir)
		defer unlock()
		s.hour(hour{At: at(time.Now()), Watched: 60_000, Rounds: 30})
		t.Chdir(t.TempDir())
		out, err = fndlagSequenceStart(t, "export", "-dir", dir, "-o", "-")
		var r results
		if bad := json.Unmarshal([]byte(out), &r); err != nil || bad != nil || len(r.Hours) != 1 || strings.Count(out, "\n") != 1 || !strings.HasSuffix(out, "\n") {
			t.Errorf("%v, %v: printed %q, want one line of JSON", err, bad, out)
		}
		if got := fndlagSequenceFiles(t, "."); len(got) != 0 {
			t.Errorf("printing also wrote %v", got)
		}
	})
	with("into a folder that is gone, then the usual file", func(t *testing.T, dir, file string) {
		s, unlock := fndlagSequenceStore(t, dir)
		defer unlock()
		s.hour(hour{At: at(time.Now()), Watched: 60_000, Rounds: 30})
		t.Chdir(filepath.Dir(file))
		out, err := fndlagSequenceStart(t, "export", "-dir", dir, "-o", filepath.Join("gone", "out.json"))
		if !os.IsNotExist(err) || out != "" {
			t.Errorf("error %v, printed %q", err, out)
		}
		out, err = fndlagSequenceStart(t, "export", "-dir", dir)
		if err != nil || out != "Wrote finder-results.json\n" {
			t.Errorf("error %v, printed %q", err, out)
		}
		if got := fndlagSequenceFiles(t, "."); !slices.Equal(got, []string{"finder-results.json"}) {
			t.Errorf("files: %v", got)
		}
	})
	with("not at all after a bad option", func(t *testing.T, dir, file string) {
		s, unlock := fndlagSequenceStore(t, dir)
		defer unlock()
		s.hour(hour{At: at(time.Now()), Watched: 60_000, Rounds: 30})
		for _, c := range []struct{ arg, want string }{
			{"again", `unexpected argument "again"`},
			{"-days=0", "-days must be at least 1"},
			{"-site=example.com", `"example.com" isn't a web address`},
		} {
			_, err := fndlagSequenceStart(t, "export", "-dir", dir, "-o", file, c.arg)
			if err == nil || err.Error() != c.want {
				t.Errorf("%s: error %v, want %q", c.arg, err, c.want)
			}
			if _, err := os.Stat(file); !os.IsNotExist(err) {
				t.Errorf("%s: exported anyway", c.arg)
			}
		}
	})
}

func TestSequence_fndlagFailedExportLeavesNothing(t *testing.T) {
	dir, file := t.TempDir(), filepath.Join(t.TempDir(), "out.json")
	s, unlock := fndlagSequenceStore(t, dir)
	defer unlock()
	s.hour(hour{At: at(time.Now()), Watched: 60_000, Rounds: 30})
	if err := os.Mkdir(file, 0o700); err != nil { // a folder has that name
		t.Fatal(err)
	}
	if _, err := fndlagSequenceStart(t, "export", "-dir", dir, "-o", file); err == nil {
		t.Error("no error")
	}
	if got := fndlagSequenceFiles(t, filepath.Dir(file)); !slices.Equal(got, []string{"out.json"}) {
		t.Errorf("files left: %v", got)
	}
}

func TestSequence_fndlagReports(t *testing.T) {
	const nothing = "Nothing recorded in this period. Start watching with: finder run\n\nThis home isn't paired with a site.\nVersion that made this report: development build.\n"
	// has checks for whole lines.
	has := func(t *testing.T, out string, want ...string) {
		t.Helper()
		lines := strings.Split(out, "\n")
		for _, w := range want {
			if !slices.Contains(lines, w) {
				t.Errorf("no line %q in:\n%s", w, out)
			}
		}
	}
	t.Run("before the first start", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "never")
		out, err := fndlagSequenceStart(t, "report", "-dir", dir)
		if _, gone := os.Stat(dir); err != nil || out != nothing || !os.IsNotExist(gone) {
			t.Errorf("error %v, printed %q, folder: %v", err, out, gone)
		}
	})
	t.Run("an outage under way, then over", func(t *testing.T) {
		fndlagSequenceZone(t, "UTC")
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			s, unlock := fndlagSequenceStore(t, dir)
			defer unlock()
			h := at(time.Now())
			time.Sleep(10 * time.Minute)
			o := outage{Start: h + 480_000, End: h + 600_000, Fault: onLine}
			s.now(hour{At: h, Watched: 600_000, Rounds: 300}, &o)
			out, err := fndlagSequenceStart(t, "report", "-dir", dir)
			if err != nil {
				t.Fatal(err)
			}
			has(t, out, "Watched for 10 min since Sat Jan 1.", "Sat Jan 1 00:08:00   2 min        Modem, line or provider")
			// It ends, but now.json still has the shorter version.
			o.End = h + 630_000
			s.outage(o)
			if out, err = fndlagSequenceStart(t, "report", "-dir", dir); err != nil {
				t.Fatal(err)
			}
			has(t, out, "Modem, line or provider              1   2 min 30 s", "Sat Jan 1 00:08:00   2 min 30 s   Modem, line or provider")
		})
	})
	t.Run("the days pass", func(t *testing.T) {
		fndlagSequenceZone(t, "UTC")
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			s, unlock := fndlagSequenceStore(t, dir)
			defer unlock()
			s.hour(hour{At: at(time.Now()), Watched: 3_600_000, Rounds: 1800})
			time.Sleep(24*time.Hour + 30*time.Minute) // the end of that hour is still within a day
			out, err := fndlagSequenceStart(t, "report", "-dir", dir, "-days=1")
			if err != nil {
				t.Fatal(err)
			}
			has(t, out, "Watched for 1 h since Sat Jan 1.", "No outages.")
			time.Sleep(time.Hour)
			if out, err = fndlagSequenceStart(t, "report", "-dir", dir, "-days=1"); err != nil || !strings.HasPrefix(out, nothingYet) { // it has the store open, so it runs
				t.Errorf("a day and a half later: %v, %q", err, out)
			}
			// The option must not stick.
			if out, err = fndlagSequenceStart(t, "report", "-dir", dir); err != nil {
				t.Fatal(err)
			}
			has(t, out, "Watched for 1 h since Sat Jan 1.")
		})
	})
	t.Run("the clock was set back", func(t *testing.T) {
		fndlagSequenceZone(t, "UTC")
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			s, unlock := fndlagSequenceStore(t, dir)
			defer unlock()
			later := at(time.Now().Add(48 * time.Hour))
			s.hour(hour{At: later, Watched: 3_600_000, Rounds: 1800})
			s.outage(outage{Start: later + 1000, End: later + 4000, Fault: beyond})
			out, err := fndlagSequenceStart(t, "report", "-dir", dir)
			if err != nil {
				t.Fatal(err)
			}
			has(t, out, "Watched for 1 h since Mon Jan 3.", "Mon Jan 3 00:00:01   3 s          Provider's network or beyond")
		})
	})
	for _, c := range []struct {
		name   string
		change time.Time // when New York's clocks changed
		want   []string
	}{
		{"clocks go forward", time.Date(2000, 4, 2, 7, 0, 0, 0, time.UTC),
			[]string{"Watched for 2 h since Sun Apr 2.", "Sun Apr 2 03:00:30   10 s         At home", "Sun Apr 2 01:59:30   1 min        Modem, line or provider"}},
		{"clocks go back", time.Date(2000, 10, 29, 6, 0, 0, 0, time.UTC),
			[]string{"Watched for 2 h since Sun Oct 29.", "Sun Oct 29 01:00:30  10 s         At home", "Sun Oct 29 01:59:30  1 min        Modem, line or provider"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			fndlagSequenceZone(t, "America/New_York")
			dir := t.TempDir()
			synctest.Test(t, func(t *testing.T) {
				time.Sleep(time.Until(c.change.Add(time.Hour)))
				s, unlock := fndlagSequenceStore(t, dir)
				defer unlock()
				m := at(c.change)
				s.hour(hour{At: m - 3_600_000, Watched: 3_600_000, Rounds: 1800})
				s.hour(hour{At: m, Watched: 3_600_000, Rounds: 1800})
				s.outage(outage{Start: m - 30_000, End: m + 30_000, Fault: onLine})
				s.outage(outage{Start: m + 30_000, End: m + 40_000, Fault: atHome})
				out, err := fndlagSequenceStart(t, "report", "-dir", dir)
				if err != nil {
					t.Fatal(err)
				}
				has(t, out, c.want...)
				if first, second := strings.Index(out, c.want[1]), strings.Index(out, c.want[2]); first > second {
					t.Errorf("the newest isn't first, though the clock on the wall says otherwise:\n%s", out)
				}
			})
		})
	}
}

func TestSequence_fndlagWithoutACommand(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "results")
	t.Setenv("FINDER_DIR", dir)
	help, err := fndlagSequenceStart(t)
	if err != nil || !strings.HasPrefix(help, "Finds out whose fault it is") || strings.Count(help, "finder lag ") != 1 || !strings.Contains(help, "-days") {
		t.Errorf("error %v, printed %q", err, help)
	}
	out, err := fndlagSequenceStart(t, "stop")
	fndlagSequenceError(t, err, `unknown command "stop"`)
	if out != help {
		t.Errorf("an unknown command printed %q, want the help", out)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Errorf("asking for help touched the results folder: %v", err)
	}
}

func TestSequence_fndlagHelpWithoutAHome(t *testing.T) {
	for _, name := range []string{"FINDER_DIR", "HOME", "XDG_CONFIG_HOME", "AppData"} {
		t.Setenv(name, "")
	}
	if out, err := fndlagSequenceStart(t); err != nil || !strings.HasPrefix(out, "Finds out whose fault it is") {
		t.Errorf("error %v, printed %q", err, out)
	}
}
