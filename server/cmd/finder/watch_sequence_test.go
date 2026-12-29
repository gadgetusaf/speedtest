package main

import (
	"context"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
	_ "time/tzdata" // daylight saving must not depend on this computer
)

// fndwatchSequenceState is how the connection is at one moment.
type fndwatchSequenceState struct {
	offline, vpn               bool
	addr                       netip.Addr
	router, provider, internet bool
	pingsBlocked               bool // the internet can only be reached by connecting
	at                         int  // where the provider can be found
	lookup, site               bool
}

// fndwatchSequenceNet answers at once, as its state says, and notes what it was asked when.
type fndwatchSequenceNet struct {
	mu       sync.Mutex
	state    fndwatchSequenceState
	base     time.Time
	asked    map[string][]float64
	inPublic func(second bool)        // runs before a ping to the internet is answered
	hangs    map[string]chan struct{} // what doesn't answer until this is closed
}

func (n *fndwatchSequenceNet) ask(what string) fndwatchSequenceState {
	n.mu.Lock()
	n.asked[what] = append(n.asked[what], time.Since(n.base).Seconds())
	s, hang := n.state, n.hangs[what]
	n.mu.Unlock()
	if hang != nil {
		<-hang
	}
	return s
}
func (n *fndwatchSequenceNet) set(change func(*fndwatchSequenceState)) {
	n.mu.Lock()
	defer n.mu.Unlock()
	change(&n.state)
}
func (n *fndwatchSequenceNet) when(what string) []float64 {
	n.mu.Lock()
	defer n.mu.Unlock()
	return slices.Clone(n.asked[what])
}

func (n *fndwatchSequenceNet) network() network {
	s := n.ask("network")
	return network{offline: s.offline, router: s.addr, vpn: s.vpn}
}
func (n *fndwatchSequenceNet) router(a netip.Addr, _ bool) (time.Duration, bool) {
	return time.Millisecond, n.ask("router").router && a.IsValid()
}
func (n *fndwatchSequenceNet) step(at int) (time.Duration, bool) {
	return 5 * time.Millisecond, n.ask(fmt.Sprint("step ", at)).provider
}
func (n *fndwatchSequenceNet) public(_ int, second bool) (time.Duration, bool) {
	what := "first"
	if second {
		what = "second"
	}
	s := n.ask(what)
	if n.inPublic != nil {
		n.inPublic(second)
	}
	return 10 * time.Millisecond, s.internet && (second || !s.pingsBlocked)
}
func (n *fndwatchSequenceNet) findProvider(netip.Addr) int { return n.ask("find").at }
func (n *fndwatchSequenceNet) lookup() bool                { return n.ask("lookup").lookup }
func (n *fndwatchSequenceNet) site() bool                  { return n.ask("site").site }

// fndwatchSequenceRig drives a watcher round by round. It is the journal too. All
// times are seconds since the start, which is ten past midnight.
type fndwatchSequenceRig struct {
	t                          *testing.T
	base                       time.Time
	ahead                      time.Duration // how much the clock given to rounds is ahead
	net                        *fndwatchSequenceNet
	w                          *watcher
	all, outages, hours, saves []string
	says                       []string
}

func (r *fndwatchSequenceRig) since(m ms) float64 { return m.time().Sub(r.base).Seconds() }
func (r *fndwatchSequenceRig) describe(o outage) string {
	s := fmt.Sprintf("%s %g-%g", string(o.Fault), r.since(o.Start), r.since(o.End))
	if o.Offline {
		s += " offline"
	}
	if o.VPN {
		s += " vpn"
	}
	return s
}
func (r *fndwatchSequenceRig) outage(o outage) {
	r.outages = append(r.outages, r.describe(o))
	r.all = append(r.all, "outage")
}
func (r *fndwatchSequenceRig) hour(h hour) {
	r.hours = append(r.hours, fmt.Sprintf("%s: %d rounds, %gs", h.At.time().UTC().Format("15:04"), h.Rounds, h.Watched.dur().Seconds()))
	r.all = append(r.all, "hour")
}
func (r *fndwatchSequenceRig) now(_ hour, open ...*outage) {
	s := fmt.Sprintf("%g:", time.Since(r.base).Seconds())
	for _, o := range open {
		s += " " + r.describe(*o)
	}
	r.saves = append(r.saves, s)
}
func (r *fndwatchSequenceRig) say(f string, args ...any) {
	r.says = append(r.says, fmt.Sprintf(f, args...))
}

func (r *fndwatchSequenceRig) round(at float64) {
	r.t.Helper()
	wait := time.Until(r.base.Add(seconds(at)))
	if wait < 0 {
		r.t.Fatalf("the test asks for a round at %g s, %v too late", at, -wait)
	}
	time.Sleep(wait)
	r.w.round(r.t.Context(), clock().Add(r.ahead))
	synctest.Wait() // what it started beside the pings has its answer now
}

func (r *fndwatchSequenceRig) rounds(from, to, step float64) {
	r.t.Helper()
	for at := from; at <= to; at += step {
		r.round(at)
	}
}

// warm watches a good connection until second 58, so that every step is known.
func (r *fndwatchSequenceRig) warm() { r.t.Helper(); r.rounds(0, 58, 2) }

func (r *fndwatchSequenceRig) same(what string, got, want any) {
	r.t.Helper()
	if g, w := fmt.Sprintf("%q", got), fmt.Sprintf("%q", want); g != w {
		r.t.Errorf("%s:\n got %s\nwant %s", what, g, w)
	}
}
func (r *fndwatchSequenceRig) times(what string, want ...float64) {
	r.t.Helper()
	if got := r.net.when(what); !slices.Equal(got, want) {
		r.t.Errorf("%q was asked at %v, want %v", what, got, want)
	}
}

func fndwatchSequenceTest(t *testing.T, f func(*fndwatchSequenceRig)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		time.Sleep(10 * time.Minute) // away from the full hour
		base := clock()
		n := &fndwatchSequenceNet{base: base, asked: map[string][]float64{}, hangs: map[string]chan struct{}{}}
		n.state = fndwatchSequenceState{addr: netip.MustParseAddr("192.168.1.1"), router: true, provider: true, internet: true, at: 3, lookup: true, site: true}
		r := &fndwatchSequenceRig{t: t, base: base, net: n}
		r.w = newWatcher(n, r, true)
		r.w.woke, r.w.lastRun = base, base
		f(r)
	})
}

func fndwatchSequenceLine(s *fndwatchSequenceState) { s.provider, s.internet = false, false }
func fndwatchSequenceHome(s *fndwatchSequenceState) {
	s.router, s.provider, s.internet = false, false, false
}
func fndwatchSequenceWell(s *fndwatchSequenceState) {
	s.offline, s.vpn, s.router, s.provider, s.internet = false, false, true, true, true
}

// The real loop, stopped at different moments.
func TestSequenceStopping_fndwatch(t *testing.T) {
	for _, c := range []struct {
		name          string
		breaks, stops float64 // 0 for never, and for before it starts
		order         []string
		outages       []string
		hours         []string
	}{
		{"before it starts", 0, 0, nil, nil, nil},
		{"between rounds", 0, 9, []string{"hour"}, nil, []string{"00:00: 5 rounds, 8s"}},
		// Saving the hour deletes the copy of the outage kept for power cuts, so the outage goes first.
		{"in an outage", 9.5, 14.5, []string{"outage", "hour"}, []string{"outside 9-14"}, []string{"00:00: 10 rounds, 14s"}},
		{"after one lost ping", 9.5, 10.5, []string{"hour"}, nil, []string{"00:00: 5 rounds, 8s"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
				ctx, cancel := context.WithCancel(r.t.Context())
				defer cancel()
				if c.stops == 0 {
					cancel()
				} else {
					time.AfterFunc(seconds(c.stops), cancel)
				}
				if c.breaks > 0 {
					time.AfterFunc(seconds(c.breaks), func() { r.net.set(fndwatchSequenceLine) })
				}
				r.w.run(ctx)
				if took := time.Since(r.base).Seconds(); took != c.stops {
					r.t.Errorf("returned after %g s, want %g", took, c.stops)
				}
				if c.stops == 0 {
					r.times("network")
				}
				r.same("journal", r.all, c.order)
				r.same("outages", r.outages, c.outages)
				r.same("hours", r.hours, c.hours)
			})
		})
	}
}

// Every 2 seconds; every second in an outage and until it is online. A suspicious
// round looks at the network twice.
func TestSequencePace_fndwatch(t *testing.T) {
	for _, c := range []struct {
		name         string
		breaks, back float64
		stops        float64
		want         []float64
	}{
		{"outage", 9.5, 14.5, 20, []float64{0, 2, 4, 6, 8, 10, 11, 11, 12, 13, 14, 15, 17, 19}},
		{"started without a network", 0, 2.5, 7, []float64{0, 1, 1, 2, 2, 3, 4, 6}},
	} {
		t.Run(c.name, func(t *testing.T) {
			fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
				gone := func() { r.net.set(func(s *fndwatchSequenceState) { s.offline = true }) }
				if c.breaks == 0 {
					gone()
				} else {
					time.AfterFunc(seconds(c.breaks), gone)
				}
				time.AfterFunc(seconds(c.back), func() { r.net.set(fndwatchSequenceWell) })
				ctx, cancel := context.WithTimeout(r.t.Context(), seconds(c.stops))
				defer cancel()
				r.w.run(ctx)
				r.times("network", c.want...)
			})
		})
	}
}

// The second try comes a second after the first, however soon that failed.
func TestSequenceSecondTry_fndwatch(t *testing.T) {
	for _, slow := range []float64{0, 1} {
		t.Run(fmt.Sprintf("ping fails after %gs", slow), func(t *testing.T) {
			fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
				r.warm()
				r.net.set(fndwatchSequenceLine)
				r.net.inPublic = func(second bool) {
					if !second {
						time.Sleep(seconds(slow))
					}
				}
				r.round(60)
				r.times("second", 61, 61, 61)
			})
		})
	}
}

// Short pauses are watched time. Long ones, or a changed clock, start afresh.
func TestSequenceGaps_fndwatch(t *testing.T) {
	for _, c := range []struct {
		jump time.Duration
		want []string
	}{
		{9 * time.Second, []string{"00:00: 4 rounds, 13s"}},
		{11 * time.Second, []string{"00:00: 3 rounds, 4s", "00:00: 1 rounds, 0s"}},
		{-9 * time.Second, []string{"00:00: 4 rounds, 4s"}},
		{-11 * time.Second, []string{"00:00: 3 rounds, 4s", "00:00: 1 rounds, 0s"}},
	} {
		t.Run(c.jump.String(), func(t *testing.T) {
			fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
				r.rounds(0, 4, 2)
				r.w.round(r.t.Context(), r.base.Add(4*time.Second+c.jump))
				r.w.stop(r.w.lastRun)
				r.same("hours", r.hours, c.want)
				r.same("outages", r.outages, []string{})
			})
		})
	}
}

func TestSequenceClockSetBackInOutage_fndwatch(t *testing.T) {
	for _, c := range []struct {
		name string
		at   float64 // what the clock says in the round after
		want string
	}{
		{"an hour", 63 - 3600, "line 59-62"}, // ends where it was last seen
		{"a few seconds", 54, "line 59-59"},  // but never before it began
	} {
		t.Run(c.name, func(t *testing.T) {
			fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
				r.warm()
				r.net.set(fndwatchSequenceLine)
				r.rounds(60, 62, 1)
				r.net.set(fndwatchSequenceWell)
				r.w.round(r.t.Context(), r.base.Add(seconds(c.at)))
				r.same("outages", r.outages, []string{c.want})
			})
		})
	}
}

func TestSequenceSavesAfterClockSetBack_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.ahead = -time.Hour
		r.saves = nil
		r.rounds(60, 240, 2)
		if len(r.saves) < 3 {
			r.t.Errorf("saved %d times in the 3 minutes after the clock was set back, want about one a minute: %q", len(r.saves), r.saves)
		}
	})
}

func TestSequenceClockSetBackInARound_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.ahead = time.Hour // rounds start by the old clock; what is read later is an hour less
		r.warm()
		r.net.set(fndwatchSequenceLine)
		r.round(60)
		if took := time.Since(r.base) - time.Minute; took > asleep {
			r.t.Errorf("one round took %v, want about a second", took)
		}
	})
}

// After waking there is a minute to get online. From then on it is an outage of its own.
func TestSequenceStillOutAfterSleep_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(fndwatchSequenceLine)
		r.rounds(60, 61, 1)
		r.rounds(3600, 3659, 1)
		r.same("outages in the first minute awake", r.outages, []string{"line 59-61"})
		r.rounds(3660, 3661, 1)
		r.net.set(fndwatchSequenceWell)
		r.round(3662)
		r.same("outages", r.outages, []string{"line 59-61", "line 3660-3661.5"})
	})
}

// A sleeping laptop wakes for moments without using Wi-Fi.
func TestSequenceShortWakes_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(func(s *fndwatchSequenceState) { s.offline = true })
		for wake := 900.0; wake <= 4500; wake += 900 {
			r.rounds(wake, wake+44, 1)
		}
		r.w.stop(r.w.lastRun)
		r.same("outages", r.outages, []string{})
		r.same("hours", r.hours, []string{"00:00: 30 rounds, 58s"})
	})
}

func TestSequenceSleepAfterALostPing_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(fndwatchSequenceLine)
		r.net.inPublic = func(bool) { time.Sleep(time.Hour) }
		r.round(60)
		r.net.inPublic = nil
		r.times("second") // never: the first try says nothing any more
		r.net.set(fndwatchSequenceWell)
		r.round(3700)
		r.w.stop(r.w.lastRun)
		r.same("outages", r.outages, []string{})
		r.same("hours", r.hours, []string{"00:00: 30 rounds, 58s", "01:00: 1 rounds, 0s"})
	})
}

func TestSequenceSleepInTheSecondTry_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(fndwatchSequenceLine)
		r.net.inPublic = func(second bool) {
			if second {
				time.Sleep(time.Hour)
			}
		}
		r.round(60)
		r.net.inPublic = nil
		r.net.set(fndwatchSequenceWell)
		r.round(3700)
		r.same("outages", r.outages, []string{})
		r.same("messages", r.says, []string{})
	})
}

func TestSequenceSiteDownAcrossSleep_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm() // the site answered at 0, 22 and 44, and is next asked at 66
		r.net.set(func(s *fndwatchSequenceState) { s.site = false })
		r.rounds(60, 80, 2)
		r.rounds(4000, 4004, 2)
		r.net.set(func(s *fndwatchSequenceState) { s.site = true })
		r.rounds(4006, 4008, 2)
		r.same("outages", r.outages, []string{"site 55-80", "site 4000-4005"})
	})
}

// One failure before and one after an interruption don't add up to an outage.
func TestSequenceForgetsFailedLookup_fndwatch(t *testing.T) {
	for _, c := range []struct {
		name   string
		breaks bool
		again  float64
		want   []string
	}{
		{"asleep in between", false, 4000, nil},
		{"internet out in between", true, 70, []string{"line 67-69"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
				r.warm()
				r.net.set(func(s *fndwatchSequenceState) { s.lookup = false })
				r.rounds(60, 66, 2)
				if c.breaks {
					r.net.set(fndwatchSequenceLine)
					r.round(68)
					r.net.set(fndwatchSequenceWell)
				}
				r.round(c.again)
				r.net.set(func(s *fndwatchSequenceState) { s.lookup = true })
				r.rounds(c.again+2, c.again+6, 2)
				r.times("lookup", 0, 22, 44, 66, c.again, c.again+2)
				r.same("outages", r.outages, c.want)
			})
		})
	}
}

func TestSequenceFlapping_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		for at := 60.0; at < 68; at += 4 {
			r.net.set(fndwatchSequenceLine)
			r.round(at)
			r.net.set(fndwatchSequenceWell)
			r.round(at + 2)
		}
		r.same("outages", r.outages, []string{"line 59-61", "line 63-65"})
	})
}

// Connecting is enough to end an outage, on a network that has begun to block pings.
func TestSequenceBackWithoutPings_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(fndwatchSequenceLine)
		r.round(60)
		r.net.set(fndwatchSequenceWell)
		r.net.set(func(s *fndwatchSequenceState) { s.pingsBlocked = true })
		r.rounds(61, 121, 2)
		r.w.stop(r.w.lastRun)
		r.same("outages", r.outages, []string{"line 59-60.5"})
	})
}

// What was seen most often in an outage decides, not what was seen first or last.
func TestSequenceChangingBlame_fndwatch(t *testing.T) {
	unplugged := func(s *fndwatchSequenceState) { s.offline = true }
	throughVPN := func(s *fndwatchSequenceState) { fndwatchSequenceLine(s); s.vpn = true }
	for _, c := range []struct {
		name string
		seen [3]func(*fndwatchSequenceState)
		want string
	}{
		{"home, line, line", [3]func(*fndwatchSequenceState){fndwatchSequenceHome, fndwatchSequenceLine, fndwatchSequenceLine}, "line 59-66"},
		{"unplugged, line, line", [3]func(*fndwatchSequenceState){unplugged, fndwatchSequenceLine, fndwatchSequenceLine}, "line 59-66"},
		{"unplugged, unplugged, line", [3]func(*fndwatchSequenceState){unplugged, unplugged, fndwatchSequenceLine}, "home 59-66 offline"},
		{"line, VPN, line", [3]func(*fndwatchSequenceState){fndwatchSequenceLine, throughVPN, fndwatchSequenceLine}, "line 59-66 vpn"},
	} {
		t.Run(c.name, func(t *testing.T) {
			fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
				r.warm()
				for i, change := range c.seen {
					r.net.set(fndwatchSequenceWell)
					r.net.set(change)
					r.round(60 + float64(i))
				}
				r.net.set(fndwatchSequenceWell)
				r.round(70)
				r.same("outages", r.outages, []string{c.want})
			})
		})
	}
}

func TestSequenceSaysEachOutageOnce_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(fndwatchSequenceHome)
		r.round(60)
		r.net.set(func(s *fndwatchSequenceState) { s.router = true })
		r.rounds(61, 65, 1)
		r.net.set(fndwatchSequenceWell)
		r.round(66)
		r.net.set(fndwatchSequenceLine)
		r.rounds(68, 70, 1)
		r.same("messages", r.says, []string{
			"The internet stopped answering. The problem is at home: this computer's Wi-Fi or cable, or the router.",
			"The internet stopped answering. Your router works, but the provider doesn't answer: the modem, the line or the provider.",
		})
	})
}

// For power cuts: at once when an outage begins or ends, else once a minute. The first
// lost ping is at 60, and the second try confirms it at 61.
func TestSequenceSaves_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(fndwatchSequenceLine)
		r.rounds(60, 130, 1)
		r.net.set(fndwatchSequenceWell)
		r.rounds(132, 194, 2)
		r.same("saved", r.saves, []string{"0:", "61: line 59-60", "120: line 59-120", "132:", "192:"})
	})
}

func TestSequenceSavesLookupOutage_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(func(s *fndwatchSequenceState) { s.lookup = false })
		r.rounds(60, 600, 2)
		if !strings.Contains(strings.Join(r.saves, "\n"), " dns 55-") {
			r.t.Errorf("9 minutes without lookups, but only this was saved: %q", r.saves)
		}
	})
}

// When the internet goes too, the site's outage ends exactly where the bigger one begins.
func TestSequenceInternetFollowsSite_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(func(s *fndwatchSequenceState) { s.site = false })
		r.rounds(60, 78, 2)
		r.net.set(fndwatchSequenceLine)
		r.round(80)
		r.net.set(func(s *fndwatchSequenceState) { fndwatchSequenceWell(s); s.site = true })
		r.rounds(82, 90, 2)
		r.same("outages", r.outages, []string{"site 55-79", "line 79-81"})
	})
}

// What is known of one router says nothing of the next, which may ignore pings.
func TestSequenceOtherRouter_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(func(s *fndwatchSequenceState) {
			s.addr, s.router, s.at = netip.MustParseAddr("10.0.0.1"), false, 0
		})
		r.rounds(60, 62, 2)
		r.net.set(fndwatchSequenceLine)
		r.round(64)
		r.net.set(func(s *fndwatchSequenceState) { s.internet = true })
		r.round(66)
		r.w.stop(r.w.lastRun)
		r.same("outages", r.outages, []string{"unclear 63-65"})
		// Pings are only compared on one network, so the hour is saved in two parts.
		r.same("hours", r.hours, []string{"00:00: 30 rounds, 58s", "00:00: 4 rounds, 8s"})
	})
}

func TestSequenceRouterNotFoundForAMoment_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		home := r.w.routerAddr
		r.net.set(func(s *fndwatchSequenceState) { s.addr = netip.Addr{} })
		r.rounds(60, 62, 2)
		r.net.set(func(s *fndwatchSequenceState) { s.addr = home })
		r.round(64)
		r.net.set(fndwatchSequenceHome)
		r.round(66)
		r.net.set(fndwatchSequenceWell)
		r.round(68)
		r.w.stop(r.w.lastRun)
		r.same("outages", r.outages, []string{"home 65-67"})
		r.same("hours", r.hours, []string{"00:00: 35 rounds, 68s"})
	})
}

func TestSequenceOldProviderOnNewNetwork_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.rounds(0, 600, 2) // the last round starts a search
		r.net.set(func(s *fndwatchSequenceState) { s.addr, s.at = netip.MustParseAddr("10.0.0.1"), 0 })
		r.rounds(602, 640, 2)
		r.net.set(fndwatchSequenceLine)
		r.round(642)
		r.net.set(fndwatchSequenceWell)
		r.round(644)
		// No provider can be found here, so it can't be told apart from the line.
		r.same("outages", r.outages, []string{"outside 641-643"})
	})
}

// A provider found elsewhere must prove itself again before it is evidence.
func TestSequenceProviderMoves_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		cut := func(at float64) {
			r.net.set(fndwatchSequenceLine)
			r.round(at)
			r.net.set(fndwatchSequenceWell)
			r.round(at + 2)
		}
		r.rounds(0, 598, 2)
		r.net.set(func(s *fndwatchSequenceState) { s.at = 4 })
		r.rounds(600, 604, 2)
		r.times("step 4", 604)
		cut(606)
		r.rounds(610, 640, 2)
		cut(642)
		r.same("outages", r.outages, []string{"outside 605-607", "line 641-643"})
	})
}

func TestSequenceProviderNotFoundAgain_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.rounds(0, 598, 2)
		r.net.set(func(s *fndwatchSequenceState) { s.at = 0 })
		r.rounds(600, 620, 2)
		r.net.set(fndwatchSequenceLine)
		r.round(622)
		r.net.set(fndwatchSequenceWell)
		r.round(624)
		r.same("outages", r.outages, []string{"line 621-623"})
	})
}

// Every ten minutes, and at once after an outage or sleep, as the way out may have changed.
func TestSequenceLooksForProviderAgain_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.rounds(0, 1300, 2)
		r.net.set(fndwatchSequenceLine)
		r.round(1302)
		r.net.set(fndwatchSequenceWell)
		r.rounds(1304, 1310, 2)
		r.rounds(1370, 1376, 2)
		r.times("find", 0, 600, 1200, 1304, 1370)
	})
}

func TestSequenceProviderSearchHangs_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		hang := make(chan struct{})
		r.net.hangs["find"] = hang
		r.rounds(0, 1800, 2)
		r.times("find", 0) // one is enough
		r.times("step 3")
		close(hang)
		r.rounds(1802, 1804, 2)
		r.times("step 3", 1804)
		r.w.stop(r.w.lastRun)
		r.same("hours", r.hours, []string{"00:00: 903 rounds, 1804s"})
	})
}

// Through a VPN the provider can't be seen, but it is still there afterwards.
func TestSequenceVPNComesAndGoes_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(func(s *fndwatchSequenceState) { s.vpn, s.provider = true, false })
		before := len(r.net.when("step 3"))
		r.rounds(60, 1300, 2)
		if n := len(r.net.when("step 3")) - before; n != 0 {
			r.t.Errorf("asked the provider %d times through the VPN", n)
		}
		r.times("find", 0)
		r.net.set(fndwatchSequenceWell)
		r.round(1302)
		r.times("find", 0, 1302)
		r.net.set(fndwatchSequenceLine)
		r.round(1304)
		r.net.set(fndwatchSequenceWell)
		r.round(1306)
		r.same("outages", r.outages, []string{"line 1303-1305"})
	})
}

func TestSequenceOneFailedLookup_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.rounds(0, 20, 2)
		r.net.set(func(s *fndwatchSequenceState) { s.lookup = false })
		r.round(22)
		r.net.set(func(s *fndwatchSequenceState) { s.lookup = true })
		r.rounds(24, 60, 2)
		r.times("lookup", 0, 22, 24, 46) // again at once, then at the usual pace
		r.same("outages", r.outages, []string{})
		r.same("messages", r.says, []string{})
	})
}

// Lookups and the site break together and are repaired one after the other.
func TestSequenceLookupsAndSiteOverlap_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.rounds(0, 20, 2)
		r.net.set(func(s *fndwatchSequenceState) { s.lookup, s.site = false, false })
		r.rounds(22, 30, 2)
		r.net.set(func(s *fndwatchSequenceState) { s.lookup = true })
		r.rounds(32, 40, 2)
		r.net.set(func(s *fndwatchSequenceState) { s.site = true })
		r.rounds(42, 50, 2)
		r.same("outages", r.outages, []string{"dns 11-31", "site 11-41"})
		r.same("messages", r.says, []string{
			"The internet works, but looking up website names (DNS) doesn't.",
			"The internet works, but your site doesn't answer.",
		})
	})
}

func TestSequenceLookupsNeverWorked_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.net.set(func(s *fndwatchSequenceState) { s.lookup = false })
		r.rounds(0, 10, 2)
		r.net.set(func(s *fndwatchSequenceState) { s.lookup = true })
		r.rounds(12, 14, 2)
		r.same("outages", r.outages, []string{"dns 0-11"})
	})
}

func TestSequenceLookupHangs_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		hang := make(chan struct{})
		defer close(hang)
		r.net.hangs["lookup"] = hang
		r.rounds(0, 90, 2)
		r.times("lookup", 0)
		r.times("site", 0, 22, 44, 66, 88) // isn't held up
		r.w.stop(r.w.lastRun)
		r.same("hours", r.hours, []string{"00:00: 46 rounds, 90s"})
	})
}

// Lookups mean nothing without the internet, and are checked first thing after it.
func TestSequenceLookupsWaitForInternet_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.net.set(fndwatchSequenceLine)
		r.round(60)
		r.net.set(fndwatchSequenceWell)
		r.rounds(62, 64, 2)
		r.net.set(fndwatchSequenceLine)
		r.rounds(66, 90, 1)
		r.net.set(fndwatchSequenceWell)
		r.round(92)
		r.times("lookup", 0, 22, 44, 62, 92)
	})
}

func TestSequenceOutageOverTheHour_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.rounds(2980, 2994, 2) // one o'clock is at 3000
		r.net.set(fndwatchSequenceLine)
		r.rounds(2996, 3003, 1)
		r.net.set(fndwatchSequenceWell)
		r.round(3004)
		r.w.stop(r.w.lastRun)
		r.same("outages", r.outages, []string{"outside 2995-3003.5"})
		r.same("hours", r.hours, []string{"00:00: 12 rounds, 19s", "01:00: 5 rounds, 5s"})
	})
}

// When the clocks change, the hours stay apart and no time is missing or watched twice.
func TestSequenceDaylightSaving_fndwatch(t *testing.T) {
	zone, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name   string
		change time.Time
		want   []string
	}{
		{"an hour repeats", time.Date(2026, 11, 1, 6, 0, 0, 0, time.UTC), []string{"05:00: 3 rounds, 4s", "06:00: 3 rounds, 6s"}},
		{"an hour is skipped", time.Date(2026, 3, 8, 7, 0, 0, 0, time.UTC), []string{"06:00: 3 rounds, 4s", "07:00: 3 rounds, 6s"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
				for s := -5; s <= 5; s += 2 {
					r.w.round(r.t.Context(), c.change.Add(time.Duration(s)*time.Second).In(zone))
				}
				r.w.stop(r.w.lastRun)
				r.same("hours", r.hours, c.want)
			})
		})
	}
}

// Pings in an outage are the outage's, and would look like lost ones besides.
func TestSequenceOutageIsNoLoss_fndwatch(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.rounds(0, 8, 2)
		r.net.set(fndwatchSequenceLine)
		r.rounds(10, 12, 1)
		r.net.set(fndwatchSequenceWell)
		r.rounds(14, 22, 2)
		h := r.w.summary()
		if h.Rounds != 13 || h.Lost != 0 || h.Steps[0] != [3]int{9, 0, 0} || h.Steps[2] != [3]int{9, 0, 0} {
			r.t.Errorf("want 13 rounds, none lost, and 9 of 9 pings answered outside the outage and its end: %+v", h)
		}
	})
}
