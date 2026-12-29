package main

import (
	"context"
	"fmt"
	"net/netip"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

var (
	fndwatchRulesHome  = netip.MustParseAddr("192.168.1.1")
	fndwatchRulesOther = netip.MustParseAddr("10.0.0.1")
)

// fndwatchRulesNet answers at once with whatever its fields say, and notes who was asked.
type fndwatchRulesNet struct {
	net        network
	publicDown bool
	routerDown bool
	stepDown   bool
	public1    func(i int, second bool) (time.Duration, bool) // instead of publicDown
	provider   func(netip.Addr) int
	lookupOK   func() bool
	siteOK     func() bool

	mu    sync.Mutex
	calls []string
}

func (f *fndwatchRulesNet) note(format string, args ...any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, fmt.Sprintf(format, args...))
}

// asked returns the sorted calls since the last time, and forgets them.
func (f *fndwatchRulesNet) asked() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := f.calls
	f.calls = nil
	slices.Sort(c)
	return strings.Join(c, ", ")
}
func (f *fndwatchRulesNet) network() network { return f.net }
func (f *fndwatchRulesNet) router(a netip.Addr, second bool) (time.Duration, bool) {
	f.note("router %s %t", a, second)
	return 3 * time.Millisecond, !f.routerDown
}
func (f *fndwatchRulesNet) step(n int) (time.Duration, bool) {
	f.note("step %d", n)
	return 8 * time.Millisecond, !f.stepDown
}
func (f *fndwatchRulesNet) public(i int, second bool) (time.Duration, bool) {
	f.note("public %d %t", i, second)
	if f.public1 != nil {
		return f.public1(i, second)
	}
	return 15 * time.Millisecond, !f.publicDown
}
func (f *fndwatchRulesNet) findProvider(a netip.Addr) int {
	f.note("find %s", a)
	if f.provider != nil {
		return f.provider(a)
	}
	return 0
}
func (f *fndwatchRulesNet) lookup() bool {
	f.note("lookup")
	return f.lookupOK == nil || f.lookupOK()
}
func (f *fndwatchRulesNet) site() bool {
	f.note("site")
	return f.siteOK == nil || f.siteOK()
}

type fndwatchRulesSave struct {
	at   float64
	down string // the outage's fault, start and end, if there is one
}

type fndwatchRulesRig struct {
	*fndwatchRulesNet
	w       *watcher
	t0      time.Time
	outages []outage
	hours   []hour
	saves   []fndwatchRulesSave
	said    []string
}

func (r *fndwatchRulesRig) since(m ms) float64 { return m.time().Sub(r.t0).Seconds() }
func (r *fndwatchRulesRig) show(o outage) string {
	return fmt.Sprintf("%s %g-%g", string(o.Fault), r.since(o.Start), r.since(o.End))
}
func (r *fndwatchRulesRig) all() string {
	var s []string
	for _, o := range r.outages {
		s = append(s, r.show(o))
	}
	return strings.Join(s, ", ")
}
func (r *fndwatchRulesRig) outage(o outage) { r.outages = append(r.outages, o) }
func (r *fndwatchRulesRig) hour(h hour)     { r.hours = append(r.hours, h) }
func (r *fndwatchRulesRig) now(_ hour, open ...*outage) {
	s := fndwatchRulesSave{at: time.Since(r.t0).Seconds()}
	for _, o := range open {
		s.down += r.show(*o)
	}
	r.saves = append(r.saves, s)
}
func (r *fndwatchRulesRig) say(format string, args ...any) {
	r.said = append(r.said, fmt.Sprintf(format, args...))
}

// round runs one round that begins this many seconds after the start.
func (r *fndwatchRulesRig) round(t *testing.T, second float64) {
	t.Helper()
	when := r.t0.Add(time.Duration(second * float64(time.Second)))
	if time.Now().After(when) {
		t.Fatalf("round at %g s is too late: it is %s", second, time.Since(r.t0))
	}
	time.Sleep(time.Until(when))
	r.w.round(t.Context(), clock())
}

// rounds runs them two seconds apart, both ends included.
func (r *fndwatchRulesRig) rounds(t *testing.T, from, to float64) {
	t.Helper()
	for s := from; s <= to; s += 2 {
		r.round(t, s)
	}
}

// fndwatchRulesRun gives a watcher that has just started, on the hour, on a fake clock.
func fndwatchRulesRun(t *testing.T, name string, site bool, f func(t *testing.T, r *fndwatchRulesRig)) {
	t.Run(name, func(t *testing.T) { fndwatchRulesBubble(t, site, f) })
}

func fndwatchRulesBubble(t *testing.T, site bool, f func(t *testing.T, r *fndwatchRulesRig)) {
	synctest.Test(t, func(t *testing.T) {
		r := &fndwatchRulesRig{fndwatchRulesNet: &fndwatchRulesNet{net: network{router: fndwatchRulesHome}}, t0: clock()}
		r.w = newWatcher(r, r, site)
		r.w.woke, r.w.lastRun = r.t0, r.t0
		f(t, r)
	})
}

func fndwatchRulesHabit(tries string) (h habit) {
	for _, c := range tries {
		h.add(c == '+')
	}
	return h
}

func fndwatchRulesEq[T any](t *testing.T, what string, got, want T) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s: got %v, want %v", what, got, want)
	}
}

func TestRulesHabit_fndwatch(t *testing.T) {
	yes, no := strings.Repeat("+", 64), strings.Repeat("-", 64)
	for _, c := range []struct {
		name, tries      string
		reliable, silent bool
	}{
		{"nine of ten is reliable", "-" + yes[:9], true, false},
		{"57 of 64 is just under nine tenths", no[:7] + yes[:57], false, false},
		{"tries before the last 64 are forgotten", no + no[:6] + yes[:58], true, false},
		{"an answer ten tries ago is not silence", "+" + no[:9], false, false},
		{"an answer eleven tries ago is", "+" + no[:10], false, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := fndwatchRulesHabit(c.tries)
			fndwatchRulesEq(t, c.tries+" reliable", h.reliable(), c.reliable)
			fndwatchRulesEq(t, c.tries+" silent", h.silent(), c.silent)
		})
	}
}

func TestRulesCloseOutage_fndwatch(t *testing.T) {
	start := time.UnixMilli(1_000_000)
	for _, c := range []struct {
		name string
		o    open
		end  int64
		want outage
	}{
		{"most checks decide, not the first or last step", open{votes: map[fault]int{atHome: 2, onLine: 3, beyond: 1}}, 1_005_000,
			outage{Start: 1_000_000, End: 1_005_000, Fault: onLine}},
		{"no network is only noted when home is blamed", open{offline: true, vpn: true, votes: map[fault]int{atHome: 1, pastHome: 2}}, 1_005_000,
			outage{Start: 1_000_000, End: 1_005_000, Fault: pastHome, VPN: true}},
		{"never ends before it began", open{votes: map[fault]int{siteDown: 1}}, 999_000,
			outage{Start: 1_000_000, End: 1_000_000, Fault: siteDown}},
	} {
		t.Run(c.name, func(t *testing.T) {
			c.o.start = start
			fndwatchRulesEq(t, "outage", c.o.close(time.UnixMilli(c.end)), c.want)
		})
	}
}

func TestRulesBlame_fndwatch(t *testing.T) {
	const good, poor = "++++++++++", "--++++++++"
	for _, c := range []struct {
		name             string
		router, provider string
		s                seen
		want             fault
	}{
		{"the provider answers though a reliable router is silent", good, good, seen{provider: true}, beyond},
		{"an answer from a provider that often ignores pings proves nothing", good, poor, seen{router: true, provider: true}, pastHome},
		{"a VPN hides a provider that used to be reliable", good, good, seen{net: network{vpn: true}, router: true}, pastHome},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := &watcher{providerAt: 2, router: fndwatchRulesHabit(c.router), provider: fndwatchRulesHabit(c.provider)}
			fndwatchRulesEq(t, "blamed", w.blame(c.s), c.want)
		})
	}
}

func TestRulesWhoseTurn_fndwatch(t *testing.T) {
	silent := strings.Repeat("-", 10)
	for _, c := range []struct {
		name     string
		publics  [3]string
		from, to int
		want     []int
	}{
		{"nine failures aren't enough to skip one", [3]string{"+", silent[:9], "+"}, 60, 65, []int{0, 1, 2, 0, 1, 2}},
		// One round in twenty still asks it, to notice if it answers again.
		{"a silent one is skipped but tried now and then", [3]string{"+", silent, "+"}, 57, 66, []int{0, 2, 2, 0, 1, 2, 0, 2, 2, 0}},
		{"all silent: they take turns", [3]string{silent, silent, silent}, 63, 66, []int{0, 1, 2, 0}},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := &watcher{}
			for i, p := range c.publics {
				w.publics[i] = fndwatchRulesHabit(p)
			}
			var got []int
			for w.turn = c.from; w.turn <= c.to; w.turn++ {
				got = append(got, w.whose())
			}
			fndwatchRulesEq(t, "asked", got, c.want)
		})
	}
}

func TestRulesLook_fndwatch(t *testing.T) {
	for _, c := range []struct {
		name       string
		net        network
		providerAt int
		second     bool
		want       string
	}{
		{"nobody is asked without a network", network{offline: true, router: fndwatchRulesHome}, 2, true, ""},
		{"a second look asks all three", network{router: fndwatchRulesHome}, 2, true, "public 0 true, public 1 true, public 2 true, router 192.168.1.1 true, step 2"},
		{"a VPN hides the provider", network{router: fndwatchRulesHome, vpn: true}, 2, false, "public 1 false, router 192.168.1.1 false"},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := &fndwatchRulesNet{net: c.net}
			w := newWatcher(f, nil, false)
			w.turn, w.providerAt = 1, c.providerAt
			w.look(c.second)
			fndwatchRulesEq(t, "asked", f.asked(), c.want)
		})
	}
	t.Run("one of three answers is enough, and the fastest counts", func(t *testing.T) {
		f := &fndwatchRulesNet{net: network{router: fndwatchRulesHome}}
		f.public1 = func(i int, _ bool) (time.Duration, bool) {
			return []time.Duration{time.Millisecond, 40 * time.Millisecond, 20 * time.Millisecond}[i], i != 0
		}
		s := newWatcher(f, nil, false).look(true)
		if !s.public || s.rtt != 20*time.Millisecond {
			t.Errorf("got %t after %s, want an answer after 20ms", s.public, s.rtt)
		}
	})
}

func TestRulesRounds_fndwatch(t *testing.T) {
	fndwatchRulesRun(t, "getting online may take just under a minute", false, func(t *testing.T, r *fndwatchRulesRig) {
		r.publicDown = true
		r.rounds(t, 0, 58)
		r.round(t, 59.999)
		if r.w.down != nil || r.w.cur.Rounds != 0 {
			t.Errorf("before a minute: outage %v, %d rounds counted", r.w.down, r.w.cur.Rounds)
		}
		r.round(t, 62)
		r.w.stop(r.t0.Add(70 * time.Second))
		fndwatchRulesEq(t, "outages", r.all(), "outside 61-70")
	})
	fndwatchRulesRun(t, "a minute without internet after starting is an outage", false, func(t *testing.T, r *fndwatchRulesRig) {
		r.publicDown = true
		r.rounds(t, 0, 60)
		if r.w.down == nil {
			t.Error("no outage at exactly one minute")
		}
	})
	for _, c := range []struct {
		name    string
		gap     time.Duration
		watched ms
		hours   int
	}{
		{"a gap of 10 s is watched", 10 * time.Second, 12_000, 0},
		{"a longer one is sleep", 10*time.Second + time.Millisecond, 0, 1},
		{"a clock set back a little adds nothing", -10 * time.Second, 2000, 0},
		{"a clock set back more starts afresh", -10*time.Second - time.Millisecond, 0, 1},
	} {
		fndwatchRulesRun(t, c.name, false, func(t *testing.T, r *fndwatchRulesRig) {
			time.Sleep(20 * time.Second) // stay in this hour when going back
			start := clock()
			r.w.woke, r.w.lastRun = start, start
			r.w.round(t.Context(), start)
			r.w.round(t.Context(), start.Add(2*time.Second))
			r.w.round(t.Context(), start.Add(2*time.Second+c.gap))
			fndwatchRulesEq(t, "ms watched in the current hour", r.w.cur.Watched, c.watched)
			fndwatchRulesEq(t, "hours finished", len(r.hours), c.hours)
		})
	}
	fndwatchRulesRun(t, "a lost ping gets one second, then everyone is asked", false, func(t *testing.T, r *fndwatchRulesRig) {
		r.rounds(t, 0, 4)
		r.public1 = func(_ int, second bool) (time.Duration, bool) {
			fndwatchRulesEq(t, fmt.Sprintf("time of asking, second=%t", second), time.Since(r.t0), map[bool]time.Duration{false: 6 * time.Second, true: 7 * time.Second}[second])
			return time.Millisecond, second
		}
		r.round(t, 6)
		fndwatchRulesEq(t, "outage", r.w.down == nil, true)
		fndwatchRulesEq(t, "lost", r.w.cur.Lost, 1)
		fndwatchRulesEq(t, "rounds", r.w.cur.Rounds, 4)
	})
	fndwatchRulesRun(t, "stopping while a lost ping is checked is no outage", false, func(t *testing.T, r *fndwatchRulesRig) {
		r.rounds(t, 0, 4)
		r.publicDown = true
		ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
		defer cancel()
		r.w.round(ctx, clock())
		fndwatchRulesEq(t, "time", time.Since(r.t0), 4500*time.Millisecond)
		r.w.stop(r.w.lastRun)
		fndwatchRulesEq(t, "outages", r.all(), "")
	})
	t.Run("falling asleep during the second try is no outage", func(t *testing.T) {
		fndwatchRulesBubble(t, false, func(t *testing.T, r *fndwatchRulesRig) {
			r.rounds(t, 0, 4)
			r.public1 = func(_ int, second bool) (time.Duration, bool) {
				if second {
					time.Sleep(time.Hour)
				}
				return 0, false
			}
			r.round(t, 6)
			r.public1 = nil
			r.round(t, 3610)
			fndwatchRulesEq(t, "outages", r.all(), "")
		})
	})
	fndwatchRulesRun(t, "nine failures in a row are loss, the tenth is a service that ignores pings", false, func(t *testing.T, r *fndwatchRulesRig) {
		r.rounds(t, 0, 4) // one answer from each
		r.public1 = func(i int, second bool) (time.Duration, bool) { return time.Millisecond, i != 1 || second }
		r.rounds(t, 6, 6+2*3*9-2)
		fndwatchRulesEq(t, "lost after nine", r.w.cur.Lost, 9)
		r.rounds(t, 60, 60+2*3*5)
		fndwatchRulesEq(t, "lost after more", r.w.cur.Lost, 9)
	})
	fndwatchRulesRun(t, "hours are cut on the hour, and count what could be checked", false, func(t *testing.T, r *fndwatchRulesRig) {
		r.provider = func(netip.Addr) int { return 2 }
		r.rounds(t, 0, 38) // the provider is asked from the third round, the router from the first
		r.net.vpn = true
		r.rounds(t, 40, 44)
		r.net.vpn = false
		for s := 54.0; s < 3600; s += 10 {
			r.round(t, s)
		}
		fndwatchRulesEq(t, "hours before the hour is over", len(r.hours), 0)
		r.round(t, 3600)
		if len(r.hours) != 1 {
			t.Fatalf("got %d hours, want 1", len(r.hours))
		}
		h := r.hours[0]
		rounds := 23 + 355
		// Ten answers must come first; the provider's step is known from the second round's end.
		want := hour{At: at(r.t0), Watched: 3_594_000, Rounds: rounds, Router: rounds - 10, Provider: rounds - 12 - 3, VPN: 3,
			RouterPing: 3, ProviderPing: 8, InternetPing: 15,
			Steps: tally{{rounds, 0, 0}, {rounds - 2 - 3, 0, 0}, {rounds, 0, 0}}}
		fndwatchRulesEq(t, "hour", h, want)
		fndwatchRulesEq(t, "next hour", r.w.cur.At, at(r.t0.Add(time.Hour)))
	})
}

func TestRulesSavingAndSaying_fndwatch(t *testing.T) {
	fndwatchRulesRun(t, "saves once a minute, and at once when an outage begins or ends", false, func(t *testing.T, r *fndwatchRulesRig) {
		r.rounds(t, 0, 64)
		r.publicDown = true
		r.rounds(t, 66, 70)
		r.publicDown = false
		r.rounds(t, 72, 132)
		// The round at 66 takes a second, for the second try.
		fndwatchRulesEq(t, "saves", r.saves, []fndwatchRulesSave{{0, ""}, {60, ""}, {67, "outside 65-66"}, {72, ""}, {132, ""}})
	})
	fndwatchRulesRun(t, "an outage is announced once, even if the blame moves", false, func(t *testing.T, r *fndwatchRulesRig) {
		r.net.vpn = true
		r.rounds(t, 0, 20)
		r.publicDown = true
		r.rounds(t, 22, 24)
		r.routerDown = true
		r.rounds(t, 26, 30)
		r.publicDown = false
		r.round(t, 32)
		fndwatchRulesEq(t, "said", r.said, []string{"The internet stopped answering. Your router works. The problem is after it, and may be the VPN."})
		fndwatchRulesEq(t, "outages", r.all(), "home 21-31")
	})
}

func TestRulesPace_fndwatch(t *testing.T) {
	for _, c := range []struct {
		name   string
		public func(s float64) (time.Duration, bool)
		want   []float64
	}{
		{"every 2 s from start to start, however long the pings take", func(float64) (time.Duration, bool) { return 700 * time.Millisecond, true }, []float64{0, 2, 4, 6, 8}},
		{"at once after a round that took longer", func(s float64) (time.Duration, bool) {
			if s == 2 {
				return 3 * time.Second, true
			}
			return 0, true
		}, []float64{0, 2, 5, 7, 9}},
		{"every second while getting online", func(s float64) (time.Duration, bool) { return 0, s >= 3 }, []float64{0, 1, 2, 3, 4, 6, 8}},
		{"every second in an outage", func(s float64) (time.Duration, bool) { return 0, s < 2 || s >= 6 }, []float64{0, 2, 3, 4, 5, 6, 8}},
	} {
		fndwatchRulesRun(t, c.name, false, func(t *testing.T, r *fndwatchRulesRig) {
			var got []float64
			r.public1 = func(i int, second bool) (time.Duration, bool) {
				s := time.Since(r.t0).Seconds()
				r.mu.Lock()
				if !slices.Contains(got, s) {
					got = append(got, s)
				}
				r.mu.Unlock()
				d, ok := c.public(s)
				time.Sleep(d)
				return d, ok
			}
			ctx, cancel := context.WithTimeout(t.Context(), 9500*time.Millisecond)
			defer cancel()
			r.w.run(ctx)
			fndwatchRulesEq(t, "seconds with pings", got, c.want)
		})
	}
}

func TestRulesProvider_fndwatch(t *testing.T) {
	fndwatchRulesRun(t, "looked for every 10 minutes and after an outage, but not in a VPN", false, func(t *testing.T, r *fndwatchRulesRig) {
		var asked []float64
		r.provider = func(netip.Addr) int { asked = append(asked, time.Since(r.t0).Seconds()); return 2 }
		r.net.vpn = true
		r.rounds(t, 0, 8)
		r.net.vpn = false
		r.rounds(t, 10, 612)
		r.publicDown = true
		r.rounds(t, 614, 618)
		r.publicDown = false
		r.rounds(t, 620, 640)
		synctest.Wait()
		fndwatchRulesEq(t, "searched at", asked, []float64{10, 610, 620})
	})
	for _, c := range []struct {
		name  string
		found int
		at    int
		tries int // remembered
	}{
		{"not found this once: it is kept", 0, 2, 10},
		{"found where it was: it is kept", 2, 2, 10},
		{"found elsewhere: it must prove itself again", 4, 4, 0},
	} {
		fndwatchRulesRun(t, c.name, false, func(t *testing.T, r *fndwatchRulesRig) {
			r.w.providerAt, r.w.provider = 2, fndwatchRulesHabit("++++++++++")
			r.w.discovering = make(chan int, 1)
			r.w.discovering <- c.found
			r.w.discover(clock(), r.net)
			fndwatchRulesEq(t, "steps away", r.w.providerAt, c.at)
			fndwatchRulesEq(t, "tries remembered", r.w.provider.n, c.tries)
		})
	}
	fndwatchRulesRun(t, "a new router starts afresh", false, func(t *testing.T, r *fndwatchRulesRig) {
		r.provider = func(a netip.Addr) int { return map[netip.Addr]int{fndwatchRulesHome: 2}[a] }
		r.rounds(t, 0, 40)
		if !r.w.router.reliable() || !r.w.provider.reliable() {
			t.Fatal("the first router and provider aren't trusted yet")
		}
		r.net.router = fndwatchRulesOther
		r.publicDown, r.routerDown = true, true
		r.round(t, 42)
		fndwatchRulesEq(t, "steps to the provider", r.w.providerAt, 0)
		fndwatchRulesEq(t, "hours finished", len(r.hours), 1)
		r.w.stop(clock())
		// Nothing is known about this router, so it can't be blamed.
		fndwatchRulesEq(t, "outages", r.all(), "unclear 41-43")
	})
	t.Run("a search begun at the old router says nothing about the new one", func(t *testing.T) {
		fndwatchRulesBubble(t, false, func(t *testing.T, r *fndwatchRulesRig) {
			r.provider = func(a netip.Addr) int { return map[netip.Addr]int{fndwatchRulesHome: 2}[a] }
			r.round(t, 0)
			r.net.router = fndwatchRulesOther // where step 2 is a second router at home
			r.rounds(t, 2, 40)
			r.publicDown = true
			r.rounds(t, 42, 46)
			r.w.stop(clock())
			fndwatchRulesEq(t, "outages", r.all(), "outside 41-46")
		})
	})
}

func TestRulesSlowChecks_fndwatch(t *testing.T) {
	times := func(r *fndwatchRulesRig, ok func(s float64) bool) (*[]float64, func() bool) {
		var asked []float64
		return &asked, func() bool {
			s := time.Since(r.t0).Seconds()
			r.mu.Lock()
			defer r.mu.Unlock()
			asked = append(asked, s)
			return ok(s)
		}
	}
	const dns = "The internet works, but looking up website names (DNS) doesn't."
	fndwatchRulesRun(t, "failing lookups are repeated at once and timed between checks", false, func(t *testing.T, r *fndwatchRulesRig) {
		var asked *[]float64
		asked, r.lookupOK = times(r, func(s float64) bool { return s < 10 || s >= 30 })
		r.rounds(t, 0, 54)
		synctest.Wait()
		// Each answer is read a round later, and 20 s of rest follow a good one.
		fndwatchRulesEq(t, "asked at", *asked, []float64{0, 22, 24, 26, 28, 30, 52})
		fndwatchRulesEq(t, "outages", r.all(), "dns 11-29")
		fndwatchRulesEq(t, "said", r.said, []string{dns})
	})
	fndwatchRulesRun(t, "one failed lookup is no outage", false, func(t *testing.T, r *fndwatchRulesRig) {
		_, r.lookupOK = times(r, func(s float64) bool { return s != 22 && s != 46 })
		r.rounds(t, 0, 80)
		fndwatchRulesEq(t, "outages", r.all(), "")
		fndwatchRulesEq(t, "said", len(r.said), 0)
	})
	fndwatchRulesRun(t, "a site that never worked is down from the first visit", true, func(t *testing.T, r *fndwatchRulesRig) {
		_, r.siteOK = times(r, func(s float64) bool { return false })
		r.rounds(t, 0, 10)
		r.w.stop(r.w.lastRun)
		fndwatchRulesEq(t, "outages", r.all(), "site 0-10")
		fndwatchRulesEq(t, "said", r.said, []string{"The internet works, but your site doesn't answer."})
	})
	fndwatchRulesRun(t, "the internet failing ends a lookup outage and forgets the answer under way", false, func(t *testing.T, r *fndwatchRulesRig) {
		_, r.lookupOK = times(r, func(s float64) bool { return s >= 12 })
		r.rounds(t, 0, 10)
		r.publicDown = true
		r.rounds(t, 12, 14)
		r.publicDown = false
		r.rounds(t, 16, 60)
		r.w.stop(r.w.lastRun)
		fndwatchRulesEq(t, "outages", r.all(), "dns 0-11, outside 11-15")
	})
}

func TestRulesNumbers_fndwatch(t *testing.T) {
	t.Run("pings are rounded to a hundredth of a ms", func(t *testing.T) {
		for d, want := range map[time.Duration]float64{
			0: 0, 4999 * time.Nanosecond: 0, 5 * time.Microsecond: 0.01,
			12_344_999 * time.Nanosecond: 12.34, 12_345 * time.Microsecond: 12.35, 999_995 * time.Microsecond: 1000,
		} {
			fndwatchRulesEq(t, d.String(), millis(d), want)
		}
	})
	t.Run("the typical ping is the middle one, and the pings keep their order", func(t *testing.T) {
		v := []float64{100, 9, 20}
		fndwatchRulesEq(t, "of 100, 9, 20", median(v), 20.0)
		fndwatchRulesEq(t, "the list", v, []float64{100, 9, 20})
		fndwatchRulesBubble(t, false, func(t *testing.T, r *fndwatchRulesRig) {
			fndwatchRulesEq(t, "of none", median(nil), 0.0)
		})
	})
}
