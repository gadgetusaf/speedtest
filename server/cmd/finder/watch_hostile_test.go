package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"math/rand/v2"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

var (
	fndwatchHostileRouterA = netip.MustParseAddr("192.168.1.1")
	fndwatchHostileRouterB = netip.MustParseAddr("10.0.0.1")
)

// fndwatchHostileProbe answers everything at once, unless a test says otherwise.
type fndwatchHostileProbe struct {
	net          network
	noRouter     bool // the router doesn't answer
	noStep       bool
	down         bool // the line is cut
	stepAtHome   bool // the step asked for is on this side of the line
	onPublic     func(i int, second bool) (time.Duration, bool)
	onFind       func(router netip.Addr) int
	onLookup     func() bool
	onSite       func() bool
	mu           sync.Mutex
	asked        map[string]int
	stepsAskedAt []int
}

func (p *fndwatchHostileProbe) note(what string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.asked[what]++
}

func (p *fndwatchHostileProbe) count(what string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.asked[what]
}

func (p *fndwatchHostileProbe) network() network { return p.net }

func (p *fndwatchHostileProbe) router(a netip.Addr, _ bool) (time.Duration, bool) {
	p.note("router")
	return 3 * time.Millisecond, a.IsValid() && !p.noRouter
}

func (p *fndwatchHostileProbe) public(i int, second bool) (time.Duration, bool) {
	p.note("public")
	if second {
		p.note("second")
	}
	if p.onPublic != nil {
		return p.onPublic(i, second)
	}
	return 15 * time.Millisecond, !p.down
}

func (p *fndwatchHostileProbe) step(n int) (time.Duration, bool) {
	p.note("step")
	p.mu.Lock()
	defer p.mu.Unlock()
	p.stepsAskedAt = append(p.stepsAskedAt, n)
	return 8 * time.Millisecond, !p.noStep && (!p.down || p.stepAtHome)
}

func (p *fndwatchHostileProbe) findProvider(r netip.Addr) int {
	p.note("find")
	if p.onFind != nil {
		return p.onFind(r)
	}
	return 3
}

func (p *fndwatchHostileProbe) lookup() bool {
	p.note("lookup")
	return p.onLookup == nil || p.onLookup()
}

func (p *fndwatchHostileProbe) site() bool {
	p.note("site")
	return p.onSite == nil || p.onSite()
}

type fndwatchHostileSaved struct {
	hour   hour
	outage *outage // the first, if there is one
}

type fndwatchHostileJournal struct {
	outages []outage
	hours   []hour
	nows    []fndwatchHostileSaved
	said    []string
}

func (j *fndwatchHostileJournal) outage(o outage) { j.outages = append(j.outages, o) }
func (j *fndwatchHostileJournal) hour(h hour)     { j.hours = append(j.hours, h) }
func (j *fndwatchHostileJournal) now(h hour, open ...*outage) {
	j.nows = append(j.nows, fndwatchHostileSaved{h, append(open, nil)[0]})
}
func (j *fndwatchHostileJournal) say(format string, args ...any) {
	j.said = append(j.said, fmt.Sprintf(format, args...))
}

func (j *fndwatchHostileJournal) total() (sum hour) {
	for _, h := range j.hours {
		sum = join(sum, h)
	}
	return sum
}

// fndwatchHostileRig runs rounds one at a time, on a made-up clock that starts at
// the full hour. skew is how far this computer's clock is off.
type fndwatchHostileRig struct {
	*testing.T
	p    *fndwatchHostileProbe
	j    *fndwatchHostileJournal
	w    *watcher
	from time.Time
	skew time.Duration
}

// fndwatchHostileOn runs f with a watcher that has just started.
func fndwatchHostileOn(t *testing.T, name string, hasSite bool, f func(r *fndwatchHostileRig)) {
	t.Run(name, func(t *testing.T) { fndwatchHostileBubble(t, hasSite, f) })
}

func fndwatchHostileBubble(t *testing.T, hasSite bool, f func(r *fndwatchHostileRig)) {
	synctest.Test(t, func(t *testing.T) {
		r := &fndwatchHostileRig{T: t, j: &fndwatchHostileJournal{}, from: clock()}
		r.p = &fndwatchHostileProbe{net: network{router: fndwatchHostileRouterA}, asked: map[string]int{}}
		r.w = newWatcher(r.p, r.j, hasSite)
		r.w.woke, r.w.lastRun = clock(), clock()
		f(r)
	})
}

// round does one, and waits until 2 seconds after its start.
func (r *fndwatchHostileRig) round() {
	start := clock()
	r.w.round(r.Context(), start.Add(r.skew))
	synctest.Wait()
	time.Sleep(start.Add(every).Sub(clock()))
}

func (r *fndwatchHostileRig) rounds(n int) {
	for range n {
		r.round()
	}
}

func (r *fndwatchHostileRig) stop() { r.w.stop(r.w.lastRun) }

// after is a moment this many seconds after the start.
func (r *fndwatchHostileRig) after(s float64) ms {
	return at(r.from) + ms(s*1000)
}

func (r *fndwatchHostileRig) wantOutages(want ...outage) {
	r.Helper()
	if !slices.Equal(r.j.outages, want) {
		r.Errorf("outages:\n got %+v\nwant %+v", r.j.outages, want)
	}
}

func TestHostileNumbers_fndwatch(t *testing.T) {
	t.Run("a habit is the last 64 tries, whatever came before", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(1, 1))
		for try := range 200 {
			var h habit
			var all []bool
			odds := []float64{0, 0.05, 0.5, 0.88, 0.9, 0.92, 1}[try%7]
			for i := range 150 {
				ok := rnd.Float64() < odds
				h.add(ok)
				all = append(all, ok)
				last := all[max(0, len(all)-64):]
				good := 0
				for _, x := range last {
					if x {
						good++
					}
				}
				if want := len(last) >= 10 && float64(good)/float64(len(last)) >= 0.9; h.reliable() != want {
					t.Fatalf("try %d, %d answers of %d: reliable is %v", try, good, i+1, !want)
				}
				if want := !slices.Contains(all[max(0, len(all)-10):], true); h.silent() != want {
					t.Fatalf("try %d, after %d: silent is %v, last ten %v", try, i+1, !want, all[max(0, len(all)-10):])
				}
			}
		}
	})
	t.Run("a median is one of the pings, with as many on each side", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(2, 2))
		odd := []float64{0, math.MaxFloat64, math.SmallestNonzeroFloat64, 1000, 0.01}
		for n := 1; n < 200; n++ {
			v := make([]float64, n)
			for i := range v {
				if v[i] = rnd.Float64() * 100; rnd.IntN(4) == 0 {
					v[i] = odd[rnd.IntN(len(odd))]
				}
			}
			before := slices.Clone(v)
			got := median(v)
			if !slices.Equal(v, before) {
				t.Fatalf("median reordered %v to %v", before, v)
			}
			below, above := 0, 0
			for _, x := range v {
				if x < got {
					below++
				}
				if x > got {
					above++
				}
			}
			if !slices.Contains(v, got) || below > n/2 || above > n/2 {
				t.Fatalf("median of %v is %v: %d below, %d above", v, got, below, above)
			}
		}
	})
	t.Run("extreme pings become plain milliseconds", func(t *testing.T) {
		for d, want := range map[time.Duration]float64{
			0:                        0,
			4 * time.Microsecond:     0,
			6 * time.Microsecond:     0.01,
			1234567:                  1.23,
			-3 * time.Millisecond:    -3,
			1000 * time.Hour:         3.6e9,
			time.Duration(1<<63 - 1): 9223372036854.775,
		} {
			if got := millis(d); got != want {
				t.Errorf("%d ns: %v ms, want %v", int64(d), got, want)
			}
		}
	})
}

func TestHostileClosing_fndwatch(t *testing.T) {
	start := time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC)
	t.Run("the clock went back during an outage", func(t *testing.T) {
		o := open{start: start, votes: map[fault]int{onLine: 1}}
		want := outage{Start: at(start), End: at(start), Fault: onLine}
		if got := o.close(start.Add(-time.Hour)); got != want {
			t.Errorf("got %+v, want %+v", got, want)
		}
	})
	t.Run("the most votes win, the same way each time", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(4, 4))
		all := []fault{siteDown, lookups, unclear, pastHome, beyond, onLine, atHome}
		for range 300 {
			o := open{start: start, votes: map[fault]int{}}
			for _, f := range all {
				if n := rnd.IntN(4); n > 0 {
					o.votes[f] = n
				}
			}
			first := o.close(start).Fault
			for f, n := range o.votes {
				if n > o.votes[first] {
					t.Fatalf("%q won with %d votes: %v, but %q has more", string(first), o.votes[first], o.votes, string(f))
				}
			}
			for range 5 {
				if again := o.close(start).Fault; again != first {
					t.Fatalf("%v: first %q, then %q", o.votes, string(first), string(again))
				}
			}
		}
	})
	t.Run("a moment without network isn't noted on a line that broke", func(t *testing.T) {
		o := open{start: start, votes: map[fault]int{atHome: 1, onLine: 5}, offline: 1}
		if got := o.close(start); got.Offline || got.Fault != onLine {
			t.Errorf("got %+v", got)
		}
	})
}

func TestHostileFormat_fndwatch(t *testing.T) {
	// The page and older files count on these names.
	t.Run("an hour in which nothing could be measured", func(t *testing.T) {
		b, err := json.Marshal(hour{At: 3_600_000, Rounds: 1})
		want := `{"at":3600000,"watched":0,"rounds":1,"lost":0,"router":0,"provider":0,"vpn":0,"routerPing":0,"internetPing":0}`
		if err != nil || string(b) != want {
			t.Errorf("got  %s, %v\nwant %s", b, err, want)
		}
	})
	t.Run("a full hour comes back unchanged", func(t *testing.T) {
		want := hour{At: 1, Watched: 2, Rounds: 3, Lost: 4, Router: 5, Provider: 6, VPN: 7, RouterPing: 8.01, InternetPing: 9.5, ProviderPing: 10.25,
			Steps: tally{{1, 2, 3}, {4, 5, 6}, {7, 8, 9}}}
		b, err := json.Marshal(want)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(b), `"providerPing":10.25,"steps":[[1,2,3],[4,5,6],[7,8,9]]`) {
			t.Errorf("wrong names in %s", b)
		}
		var got hour
		if err := json.Unmarshal(b, &got); err != nil || got != want {
			t.Errorf("got %+v, %v", got, err)
		}
	})
}

func TestHostileBlame_fndwatch(t *testing.T) {
	good, new := habit{}, habit{}
	for range 10 {
		good.add(true)
	}
	for range 9 {
		new.add(true)
	}
	home := network{router: fndwatchHostileRouterA}
	for _, c := range []struct {
		name             string
		router, provider habit
		at               int
		s                seen
		want             fault
	}{
		{"a provider known for too short a time", good, new, 3, seen{net: home, router: true}, pastHome},
		{"a router known for too short a time", new, good, 0, seen{net: home}, unclear},
		{"the router is silent but the provider answers", good, good, 3, seen{net: home, provider: true}, beyond},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := &watcher{router: c.router, provider: c.provider, providerAt: c.at}
			if got := w.blame(c.s); got != c.want {
				t.Errorf("blamed %q, want %q", string(got), string(c.want))
			}
		})
	}
}

func TestHostileClock_fndwatch(t *testing.T) {
	fndwatchHostileOn(t, "ten seconds late is still awake", false, func(r *fndwatchHostileRig) {
		r.rounds(3)
		time.Sleep(8 * time.Second) // 10 since the last round
		r.round()
		r.stop()
		if len(r.j.hours) != 1 || r.j.hours[0].Watched != 14_000 || r.j.hours[0].Rounds != 4 {
			r.Errorf("got %+v, want 14 s in one piece", r.j.hours)
		}
	})
	fndwatchHostileOn(t, "a bit more than ten seconds was sleep", false, func(r *fndwatchHostileRig) {
		r.rounds(3)
		time.Sleep(8*time.Second + time.Millisecond)
		r.round()
		r.stop()
		if sum := r.j.total(); sum.Watched != 4_000 || sum.Rounds != 4 {
			r.Errorf("got %+v, want 4 s watched in 4 rounds", r.j.hours)
		}
	})
	fndwatchHostileOn(t, "set back a little", false, func(r *fndwatchHostileRig) {
		r.rounds(6) // the last at 10 s
		r.skew = -7 * time.Second
		r.rounds(3) // at 5, 7 and 9 s
		r.stop()
		if len(r.j.hours) != 1 || r.j.hours[0].Watched != 14_000 {
			r.Errorf("got %+v, want 10 s and 4 s", r.j.hours)
		}
	})
	fndwatchHostileOn(t, "set back by hours", false, func(r *fndwatchHostileRig) {
		r.rounds(20)
		r.p.down = true
		r.rounds(3) // at 40, 42 and 44 s
		r.p.down = false
		r.skew = -5 * time.Hour
		r.rounds(6)
		r.stop()
		// It ends where it was last seen, and not before it began.
		r.wantOutages(outage{Start: r.after(39), End: r.after(44), Fault: onLine})
		if len(r.j.hours) != 2 || r.j.hours[0].At != r.after(0) || r.j.hours[1].At != r.after(-5*3600) || r.j.hours[1].Watched != 10_000 {
			r.Errorf("got %+v", r.j.hours)
		}
	})
	fndwatchHostileOn(t, "results are still saved each minute after the clock is set back", false, func(r *fndwatchHostileRig) {
		r.rounds(60)
		r.skew = -time.Hour
		before := len(r.j.nows)
		r.rounds(5 * 30) // 5 minutes
		if n := len(r.j.nows) - before; n < 4 {
			r.Errorf("saved %d times in the 5 minutes after the clock was set back", n)
		}
	})
	fndwatchHostileOn(t, "set back while a ping is under way", false, func(r *fndwatchHostileRig) {
		r.rounds(3)
		r.p.down = true
		before := clock()
		// The round began by the old clock, an hour ahead of the new one. The last did too.
		r.w.lastRun = r.w.lastRun.Add(time.Hour)
		r.w.round(r.Context(), before.Add(time.Hour))
		if took := clock().Sub(before); took > 5*time.Second {
			r.Errorf("the round took %s", took)
		}
	})
	fndwatchHostileOn(t, "falling asleep during the first ping", false, func(r *fndwatchHostileRig) {
		r.rounds(20)
		r.p.onPublic = func(int, bool) (time.Duration, bool) { time.Sleep(time.Hour); return 0, false }
		r.round()
		r.p.onPublic = nil
		r.rounds(5)
		r.stop()
		r.wantOutages()
		if n := r.p.count("second"); n != 0 {
			r.Errorf("%d second tries for a ping from before the sleep", n)
		}
	})
	fndwatchHostileOn(t, "falling asleep during the second try", false, func(r *fndwatchHostileRig) {
		r.rounds(20)
		r.p.onPublic = func(_ int, second bool) (time.Duration, bool) {
			if second {
				time.Sleep(time.Hour)
			}
			return 0, false
		}
		r.round()
		r.p.onPublic = nil
		r.rounds(5)
		r.stop()
		r.wantOutages()
	})
	fndwatchHostileOn(t, "no internet for the whole first minute", false, func(r *fndwatchHostileRig) {
		r.p.down = true
		time.Sleep(time.Second)
		r.rounds(35) // at 1 to 69 s
		r.p.down = false
		r.round()
		r.stop()
		r.wantOutages(outage{Start: r.after(60.5), End: r.after(70), Fault: pastHome})
	})
}

func TestHostileStopping_fndwatch(t *testing.T) {
	fndwatchHostileOn(t, "stopped before it began", true, func(r *fndwatchHostileRig) {
		ctx, cancel := context.WithCancel(r.Context())
		cancel()
		r.w.run(ctx)
		if n := len(r.j.hours) + len(r.j.outages) + len(r.j.nows) + len(r.j.said) + len(r.p.asked); n > 0 {
			r.Errorf("journal %+v, probes %v", r.j, r.p.asked)
		}
	})
	fndwatchHostileOn(t, "stopped while a lost ping is in doubt", false, func(r *fndwatchHostileRig) {
		r.rounds(3)
		r.p.down = true
		ctx, cancel := context.WithTimeout(r.Context(), 300*time.Millisecond)
		defer cancel()
		before := clock()
		r.w.round(ctx, before)
		if took := clock().Sub(before); took != 300*time.Millisecond {
			r.Errorf("stopped after %s, want 300ms", took)
		}
		r.stop()
		r.wantOutages()
		if n := r.p.count("second"); n > 0 {
			r.Errorf("%d more pings after it was stopped", n)
		}
	})
	fndwatchHostileOn(t, "stopped twice during an outage", false, func(r *fndwatchHostileRig) {
		r.rounds(20)
		r.p.down = true
		r.rounds(3) // at 40, 42 and 44 s
		r.stop()
		r.stop()
		r.wantOutages(outage{Start: r.after(39), End: r.after(44), Fault: onLine})
		if len(r.j.hours) != 1 {
			r.Errorf("the hour was saved %d times: %+v", len(r.j.hours), r.j.hours)
		}
	})
}

func TestHostileSteps_fndwatch(t *testing.T) {
	fndwatchHostileOn(t, "a provider at a senseless distance", false, func(r *fndwatchHostileRig) {
		r.p.onFind = func(netip.Addr) int { return -4 }
		r.rounds(40)
		r.p.down = true
		r.rounds(3)
		r.stop()
		if len(r.p.stepsAskedAt) > 0 {
			r.Errorf("pinged with steps %v", r.p.stepsAskedAt)
		}
		if len(r.j.outages) != 1 || r.j.outages[0].Fault != pastHome {
			r.Errorf("got %+v, want one after the router", r.j.outages)
		}
	})
	fndwatchHostileOn(t, "a search for the provider that never ends", false, func(r *fndwatchHostileRig) {
		free := make(chan bool)
		defer close(free)
		r.p.onFind = func(netip.Addr) int { <-free; return 3 }
		r.rounds(30 * 25) // 25 minutes, so two more would be due
		r.stop()
		if n := r.p.count("find"); n != 1 {
			r.Errorf("%d searches at once", n)
		}
		if sum := r.j.total(); sum.Rounds != 750 {
			r.Errorf("%d rounds, want 750", sum.Rounds)
		}
	})
	fndwatchHostileOn(t, "the provider isn't found again", false, func(r *fndwatchHostileRig) {
		r.rounds(30)
		r.p.onFind = func(netip.Addr) int { return 0 }
		r.rounds(30 * 11)
		if n := r.p.count("find"); n != 2 {
			r.Fatalf("looked %d times in 12 minutes, want 2", n)
		}
		r.p.down = true
		r.rounds(3)
		r.stop()
		if len(r.j.outages) != 1 || r.j.outages[0].Fault != onLine {
			r.Errorf("got %+v, want the line: the known step still counts", r.j.outages)
		}
	})
	fndwatchHostileOn(t, "the provider moves to a step that is not known yet", false, func(r *fndwatchHostileRig) {
		r.rounds(30)
		r.p.onFind = func(netip.Addr) int { return 5 }
		for r.w.providerAt != 5 {
			if r.round(); clock().Sub(r.from) > 15*time.Minute {
				r.Fatalf("still asks step %d", r.w.providerAt)
			}
		}
		r.p.down = true
		r.rounds(3)
		r.stop()
		// What the old step used to do says nothing about the new one.
		if len(r.j.outages) != 1 || r.j.outages[0].Fault != pastHome {
			r.Errorf("got %+v, want one after the router", r.j.outages)
		}
	})
	fndwatchHostileOn(t, "a provider found on the network before", false, func(r *fndwatchHostileRig) {
		moved := make(chan bool)
		r.p.onFind = func(a netip.Addr) int {
			if a == fndwatchHostileRouterA {
				<-moved
				return 2
			}
			return 0 // here step 2 is a second router at home
		}
		r.rounds(1)
		r.p.net.router = fndwatchHostileRouterB
		r.rounds(1)
		close(moved)
		r.p.stepAtHome = true
		r.rounds(30)
		r.p.down = true
		r.rounds(3)
		r.stop()
		if len(r.j.outages) != 1 || r.j.outages[0].Fault != pastHome {
			r.Errorf("got %+v, want one after the router", r.j.outages)
		}
	})
	fndwatchHostileOn(t, "the router can't be found", false, func(r *fndwatchHostileRig) {
		r.p.net.router = netip.Addr{}
		r.rounds(30)
		r.p.down = true
		r.rounds(3)
		r.stop()
		if len(r.j.outages) != 1 || r.j.outages[0].Fault != unclear {
			r.Errorf("got %+v, want one unclear", r.j.outages)
		}
		if h := r.j.total(); h.Router != 0 || h.RouterPing != 0 || h.Steps[0] != [3]int{} || h.Steps[2][0] != 30 {
			r.Errorf("got %+v, want no pings to a router and 30 to the internet", h)
		}
	})
	fndwatchHostileOn(t, "the router's address is lost with the router", false, func(r *fndwatchHostileRig) {
		r.rounds(30)
		r.p.net.router = netip.Addr{}
		r.p.down = true
		r.rounds(3)
		r.stop()
		if len(r.j.outages) != 1 || r.j.outages[0].Fault != atHome || r.j.outages[0].Offline {
			r.Errorf("got %+v, want one at home", r.j.outages)
		}
	})
	fndwatchHostileOn(t, "two routers that take turns", false, func(r *fndwatchHostileRig) {
		for i := range 40 {
			r.p.net.router = []netip.Addr{fndwatchHostileRouterA, fndwatchHostileRouterB}[i%2]
			r.round()
		}
		r.stop()
		r.wantOutages()
		if h := r.j.total(); h.Rounds != 40 || h.Watched != 78_000 || h.Steps[2][0] > 40 || h.Router != 0 {
			r.Errorf("got %+v, want 40 rounds in 78 s, and neither router known", h)
		}
	})
	fndwatchHostileOn(t, "without a network nothing is pinged", false, func(r *fndwatchHostileRig) {
		r.rounds(20)
		before := r.p.count("public") + r.p.count("router") + r.p.count("step")
		r.p.net = network{offline: true}
		r.rounds(3)
		if n := r.p.count("public") + r.p.count("router") + r.p.count("step") - before; n > 0 {
			r.Errorf("%d pings", n)
		}
		r.p.net = network{router: fndwatchHostileRouterA}
		r.round()
		r.wantOutages(outage{Start: r.after(39), End: r.after(45), Fault: atHome, Offline: true})
	})
	fndwatchHostileOn(t, "the fastest answer counts, in whatever order they come", false, func(r *fndwatchHostileRig) {
		rtts := []time.Duration{30 * time.Millisecond, 0, 20 * time.Millisecond}
		for quick := range 3 {
			r.p.onPublic = func(i int, _ bool) (time.Duration, bool) {
				time.Sleep(time.Duration((i+3-quick)%3) * time.Millisecond)
				return rtts[i], i != 1 // a failure's 0 ms is no answer
			}
			if s := r.w.look(true); !s.public || s.rtt != 20*time.Millisecond {
				r.Errorf("service %d first: %v, %s, want 20ms", quick, s.public, s.rtt)
			}
		}
	})
	t.Run("services that ignore pings get one now and then", func(t *testing.T) {
		for blocked := range 1 << 3 {
			w := &watcher{}
			for i := range w.publics {
				for range 20 {
					w.publics[i].add(blocked>>i&1 == 0)
				}
			}
			var asked [3]int
			for w.turn = 1; w.turn <= 6000; w.turn++ {
				asked[w.whose()]++
			}
			for i, n := range asked {
				silent := blocked>>i&1 == 1
				if n == 0 || silent && blocked != 7 && n > 6000/20 || !silent && n < 6000/4 {
					t.Errorf("silent %03b: service %d asked %d times of 6000", blocked, i, n)
				}
			}
		}
	})
}

func TestHostileSlowChecks_fndwatch(t *testing.T) {
	fndwatchHostileOn(t, "a lookup that never ends", false, func(r *fndwatchHostileRig) {
		free := make(chan bool)
		defer close(free)
		r.p.onLookup = func() bool { <-free; return false }
		r.rounds(100)
		r.stop()
		r.wantOutages()
		if n := r.p.count("lookup"); n != 1 {
			r.Errorf("%d lookups pile up", n)
		}
	})
	fndwatchHostileOn(t, "every other lookup fails", false, func(r *fndwatchHostileRig) {
		n := 0
		r.p.onLookup = func() bool { n++; return n%2 == 0 }
		r.rounds(300)
		r.stop()
		r.wantOutages()
		if n < 40 {
			r.Errorf("only %d lookups in 10 minutes", n)
		}
	})
	fndwatchHostileOn(t, "lookups fail twice in a row", false, func(r *fndwatchHostileRig) {
		n := 0
		// Asked at 0, 22, 24 and 26 s: 20 s after an answer is seen, but at once after a failure.
		r.p.onLookup = func() bool { n++; return n != 2 && n != 3 }
		r.rounds(20)
		r.stop()
		r.wantOutages(outage{Start: r.after(11), End: r.after(25), Fault: lookups})
		if want := []string{"The internet works, but looking up website names (DNS) doesn't."}; !slices.Equal(r.j.said, want) {
			r.Errorf("said %q, want %q", r.j.said, want)
		}
	})
	fndwatchHostileOn(t, "failed lookups on both sides of an outage don't add up", false, func(r *fndwatchHostileRig) {
		n := 0
		r.p.onLookup = func() bool { n++; return n != 2 && n != 3 && n != 4 }
		r.rounds(13) // the failure from 22 s is seen at 24 s, and another try begins
		r.p.down = true
		r.rounds(2) // at 26 and 28 s
		r.p.down = false
		r.rounds(10)
		r.stop()
		if n < 5 {
			r.Fatalf("only %d lookups", n)
		}
		for _, o := range r.j.outages {
			if o.Fault == lookups {
				r.Errorf("blamed lookups: %+v", o)
			}
		}
	})
	fndwatchHostileOn(t, "the internet goes while lookups are out", false, func(r *fndwatchHostileRig) {
		n := 0
		r.p.onLookup = func() bool { n++; return n == 1 }
		r.rounds(20)
		r.p.down = true
		r.rounds(2) // at 40 and 42 s
		r.stop()
		r.wantOutages(
			outage{Start: r.after(11), End: r.after(39), Fault: lookups},
			outage{Start: r.after(39), End: r.after(42), Fault: onLine})
	})
	fndwatchHostileOn(t, "no site was given", false, func(r *fndwatchHostileRig) {
		r.p.onSite = func() bool { return false }
		r.rounds(60)
		r.stop()
		r.wantOutages()
		if n := r.p.count("site"); n > 0 {
			r.Errorf("visited it %d times", n)
		}
	})
}

func TestHostileJournal_fndwatch(t *testing.T) {
	fndwatchHostileOn(t, "an outage whose cause keeps changing is announced once", false, func(r *fndwatchHostileRig) {
		r.rounds(30)
		r.p.down = true
		r.p.net.vpn = true
		for i := range 9 {
			r.p.noRouter = i%3 == 1
			r.p.net.offline = i%3 == 2
			r.round()
		}
		want := []string{"The internet stopped answering. Your router works. The problem is after it, and may be the VPN."}
		if !slices.Equal(r.j.said, want) {
			r.Errorf("said %q, want %q", r.j.said, want)
		}
	})
	fndwatchHostileOn(t, "an outage under way is saved, but goes on", false, func(r *fndwatchHostileRig) {
		r.rounds(20)
		r.p.down = true
		before := len(r.j.nows)
		r.rounds(32) // at 40 to 102 s
		var ends []ms
		for _, n := range r.j.nows[before:] {
			if n.outage == nil || n.outage.Start != r.after(39) || n.outage.Fault != onLine {
				r.Fatalf("saved %+v", n.outage)
			}
			ends = append(ends, n.outage.End)
		}
		if want := []ms{r.after(40), r.after(100)}; !slices.Equal(ends, want) {
			r.Errorf("saved with ends %v, want %v", ends, want)
		}
		r.wantOutages()
		r.p.down = false
		r.round()
		if last := r.j.nows[len(r.j.nows)-1]; last.outage != nil {
			r.Errorf("still saved when it was over: %+v", last.outage)
		}
	})
	fndwatchHostileOn(t, "the folder can't be written for a while", false, func(r *fndwatchHostileRig) {
		dir := filepath.Join(r.TempDir(), "results")
		if err := os.WriteFile(dir, nil, 0o600); err != nil { // a file is in the way
			r.Fatal(err)
		}
		complaints := 0
		r.w.j = &store{dir: dir, pruned: clock(), shown: func(l string) {
			if strings.HasPrefix(l, "Couldn't save results: ") {
				complaints++
			}
		}}
		cut := func() {
			r.rounds(20)
			r.p.down = true
			r.rounds(3)
			r.p.down = false
			r.round()
		}
		cut()
		cut()
		if complaints != 1 {
			r.Errorf("complained %d times, want once", complaints)
		}
		if err := os.Remove(dir); err != nil {
			r.Fatal(err)
		}
		if err := os.Mkdir(dir, 0o700); err != nil {
			r.Fatal(err)
		}
		cut() // rounds from 96 s, down from 136 to 140 s
		r.stop()
		got, err := load(dir, clock())
		if err != nil {
			r.Fatal(err)
		}
		want := []outage{ // those from before are kept until there is room
			{Start: r.after(39), End: r.after(45), Fault: onLine},
			{Start: r.after(87), End: r.after(93), Fault: onLine},
			{Start: r.after(135), End: r.after(141), Fault: onLine},
		}
		if !slices.Equal(got.Outages, want) {
			r.Errorf("saved %+v, want %+v", got.Outages, want)
		}
		if len(got.Hours) != 1 || got.Hours[0].Rounds != 72 {
			r.Errorf("saved %+v, want an hour with all 72 rounds", got.Hours)
		}
	})
}

type fndwatchHostileRound struct {
	at    ms
	up    bool
	awake bool // the round before was at most 10 s earlier, and up
	alone bool // the computer had no network
}

type fndwatchHostileRun struct {
	seed    uint64
	journal fndwatchHostileJournal
	rounds  []fndwatchHostileRound
}

// fndwatchHostileChaos lets everything go wrong at random for a few hours.
func fndwatchHostileChaos(t *testing.T, seed uint64) (run fndwatchHostileRun) {
	run.seed = seed
	fndwatchHostileBubble(t, true, func(r *fndwatchHostileRig) {
		rnd := rand.New(rand.NewPCG(seed, 9))
		chance := func(p float64) bool { return rnd.Float64() < p }
		// The checks run side by side, so each has its own luck. With a shared one, which of them
		// came first would change all that follows.
		luck := func(stream uint64) func(n int) int {
			var mu sync.Mutex
			own := rand.New(rand.NewPCG(seed, stream))
			return func(n int) int {
				mu.Lock()
				defer mu.Unlock()
				return own.IntN(n)
			}
		}
		lookupLuck, siteLuck, findLuck := luck(10), luck(11), luck(12)
		blip := false
		r.p.onPublic = func(i int, second bool) (time.Duration, bool) {
			return time.Duration(i*7+int(seed)) * time.Millisecond, !r.p.down && (second || !blip)
		}
		r.p.onLookup = func() bool { return lookupLuck(10) >= 4 }
		r.p.onSite = func() bool { return siteLuck(10) >= 4 }
		r.p.onFind = func(netip.Addr) int { return findLuck(9) - 2 }
		for range 1500 {
			if chance(0.06) {
				r.p.down = !r.p.down
			}
			blip = chance(0.1)
			r.p.noRouter, r.p.noStep = chance(0.05), chance(0.05)
			r.p.net = network{router: fndwatchHostileRouterA, vpn: chance(0.1), offline: r.p.down && chance(0.2)}
			if chance(0.01) {
				r.p.net.router = fndwatchHostileRouterB
			}
			if chance(0.02) {
				time.Sleep(time.Duration(1+rnd.IntN(4_000_000)) * time.Millisecond)
			} else {
				time.Sleep(time.Duration(rnd.IntN(900)) * time.Millisecond)
			}
			x := fndwatchHostileRound{at: at(clock()), up: !r.p.down, alone: r.p.net.offline}
			if n := len(run.rounds); n > 0 {
				last := run.rounds[n-1]
				x.awake = last.up && x.at-last.at <= 10_000
			}
			run.rounds = append(run.rounds, x)
			r.round()
		}
		r.stop()
		run.journal = *r.j
	})
	return run
}

func TestHostileChaos_fndwatch(t *testing.T) {
	var runs []fndwatchHostileRun
	for seed := range uint64(12) {
		runs = append(runs, fndwatchHostileChaos(t, seed))
	}
	of := func(r fndwatchHostileRun, internet bool) (out []outage) {
		for _, o := range r.journal.outages {
			if internet != (o.Fault == lookups || o.Fault == siteDown) {
				out = append(out, o)
			}
		}
		return out
	}
	each := func(name string, f func(t *testing.T, r fndwatchHostileRun)) {
		t.Run(name, func(t *testing.T) {
			for _, r := range runs {
				if len(of(r, true)) < 10 || len(of(r, false)) < 10 || len(r.journal.hours) < 5 {
					t.Fatalf("seed %d is too calm: %d outages", r.seed, len(r.journal.outages))
				}
				f(t, r)
			}
		})
	}
	each("internet outages end after they start, and before the next", func(t *testing.T, r fndwatchHostileRun) {
		var last ms
		for _, o := range of(r, true) {
			if o.Start < last || o.End < o.Start {
				t.Fatalf("seed %d: %+v after one that ended at %d", r.seed, o, last)
			}
			last = o.End
		}
	})
	each("no outage while the internet answered", func(t *testing.T, r fndwatchHostileRun) {
		for _, o := range of(r, true) {
			for _, x := range r.rounds {
				if x.up && o.Start < x.at && x.at < o.End {
					t.Fatalf("seed %d: %+v, but it answered at %d", r.seed, o, x.at)
				}
			}
		}
	})
	each("no dropout is missed", func(t *testing.T, r fndwatchHostileRun) {
		// Leaving the network a moment before going to sleep is none.
		dozed := func(rounds []fndwatchHostileRound) bool {
			for i, x := range rounds[:len(rounds)-1] {
				if !x.alone || x.at-rounds[0].at >= 5000 {
					return false
				}
				if rounds[i+1].at-x.at > 10_000 {
					return true
				}
			}
			return false
		}
		for i, x := range r.rounds {
			if !x.up && x.awake && !dozed(r.rounds[i:]) && !slices.ContainsFunc(of(r, true), func(o outage) bool { return o.Start <= x.at && x.at <= o.End }) {
				t.Fatalf("seed %d: nothing recorded for %d", r.seed, x.at)
			}
		}
	})
	each("lookups and the site aren't blamed during an internet outage", func(t *testing.T, r fndwatchHostileRun) {
		for _, s := range of(r, false) {
			for _, o := range of(r, true) {
				if s.Start < o.End && o.Start < s.End {
					t.Fatalf("seed %d: %+v overlaps %+v", r.seed, s, o)
				}
			}
		}
	})
	each("no count in an hour exceeds its rounds, nor the time the hour has", func(t *testing.T, r fndwatchHostileRun) {
		sums := map[ms]hour{}
		for _, h := range r.journal.hours {
			if h.At%3_600_000 != 0 || h.Rounds < 1 || min(h.Lost, h.Router, h.Provider, h.VPN) < 0 || max(h.Lost, h.Router, h.Provider+h.VPN) > h.Rounds {
				t.Fatalf("seed %d: %+v", r.seed, h)
			}
			sums[h.At] = join(sums[h.At], h)
		}
		for start, h := range sums {
			// A round may reach back into the hour before by up to 10 s.
			if h.Watched < 0 || h.Watched > 3_610_000 {
				t.Fatalf("seed %d: watched %s of the hour %d", r.seed, h.Watched.dur(), start)
			}
		}
	})
	each("lost and slow pings were sent, and no more often than there were rounds", func(t *testing.T, r fndwatchHostileRun) {
		for _, h := range r.journal.hours {
			for i, s := range h.Steps {
				if min(s[0], s[1], s[2]) < 0 || s[1]+s[2] > s[0] || s[0] > h.Rounds {
					t.Fatalf("seed %d: step %d has %v in %d rounds", r.seed, i, s, h.Rounds)
				}
			}
		}
	})
}
