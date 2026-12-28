package main

import (
	"context"
	"fmt"
	"net/netip"
	"testing"
	"testing/synctest"
	"time"
)

type cut struct {
	what     string // home, unplugged, line, beyond, dns, site, one
	from, to time.Duration
}

// fakeNet is a home connection on a made-up clock.
type fakeNet struct {
	start          time.Time
	cuts           []cut
	vpn            bool
	routerIgnores  bool
	noProvider     bool // nothing recognizable answers
	providerSilent bool // it was found once, but rarely answers
	blip           func(i int, t time.Duration) bool
}

func (f *fakeNet) cut(whats ...string) bool {
	t := time.Since(f.start)
	for _, c := range f.cuts {
		for _, w := range whats {
			if c.what == w && t >= c.from && t < c.to {
				return true
			}
		}
	}
	return false
}

func (f *fakeNet) answer(ok bool, rtt time.Duration) (time.Duration, bool) {
	if !ok || f.cut("unplugged") {
		if !f.cut("unplugged") {
			time.Sleep(pingWait)
		}
		return 0, false
	}
	time.Sleep(rtt)
	return rtt, true
}
func (f *fakeNet) network() network {
	return network{offline: f.cut("unplugged"), router: netip.MustParseAddr("192.168.1.1"), vpn: f.vpn}
}
func (f *fakeNet) router(netip.Addr, bool) (time.Duration, bool) {
	return f.answer(!f.routerIgnores && !f.cut("home"), 3*time.Millisecond)
}
func (f *fakeNet) step(int) bool {
	_, ok := f.answer(!f.providerSilent && !f.cut("home", "line"), 8*time.Millisecond)
	return ok
}
func (f *fakeNet) public(i int, second bool) (time.Duration, bool) {
	lost := f.blip != nil && !second && f.blip(i, time.Since(f.start))
	return f.answer(!lost && !f.cut("home", "line", "beyond") && !(i == 0 && f.cut("one")), 15*time.Millisecond)
}
func (f *fakeNet) findProvider(netip.Addr) int {
	if _, ok := f.answer(!f.noProvider && !f.cut("home", "line"), 8*time.Millisecond); !ok {
		return 0
	}
	return 3
}
func (f *fakeNet) lookup() bool {
	if f.cut("home", "line", "beyond", "dns", "unplugged") {
		time.Sleep(slowWait)
		return false
	}
	time.Sleep(20 * time.Millisecond)
	return true
}
func (f *fakeNet) site() bool {
	time.Sleep(50 * time.Millisecond)
	return !f.cut("home", "line", "beyond", "site", "unplugged")
}

type notes struct {
	outages []outage
	hours   []hour
}

func (n *notes) outage(o outage)    { n.outages = append(n.outages, o) }
func (n *notes) hour(h hour)        { n.hours = append(n.hours, h) }
func (n *notes) now(hour, *outage)  {}
func (n *notes) say(string, ...any) {}

func watch(t *testing.T, f *fakeNet, length time.Duration) (n notes) {
	synctest.Test(t, func(t *testing.T) {
		f.start = time.Now()
		ctx, cancel := context.WithTimeout(t.Context(), length)
		defer cancel()
		newWatcher(f, &n, true).run(ctx)
		time.Sleep(2 * slowWait) // lookups under way finish by themselves
	})
	return n
}

func seconds(s float64) time.Duration { return time.Duration(s * float64(time.Second)) }

func TestBlamesTheRightStep(t *testing.T) {
	const at = 600.0
	for _, c := range []struct {
		name string
		net  fakeNet
		cut  string
		want fault
	}{
		{"router dies", fakeNet{}, "home", atHome},
		{"cable pulled", fakeNet{}, "unplugged", atHome},
		{"line breaks", fakeNet{}, "line", onLine},
		{"provider's network breaks", fakeNet{}, "beyond", beyond},
		{"router ignores pings, router dies", fakeNet{routerIgnores: true}, "home", unclear},
		{"router ignores pings, line breaks", fakeNet{routerIgnores: true}, "line", unclear},
		{"router ignores pings, beyond breaks", fakeNet{routerIgnores: true}, "beyond", beyond},
		{"router ignores pings, cable pulled", fakeNet{routerIgnores: true}, "unplugged", atHome},
		{"no provider, line breaks", fakeNet{noProvider: true}, "line", pastHome},
		{"silent provider, beyond breaks", fakeNet{providerSilent: true}, "beyond", pastHome},
		{"silent provider, router dies", fakeNet{providerSilent: true}, "home", atHome},
		{"VPN, line breaks", fakeNet{vpn: true}, "line", pastHome},
		{"VPN, router dies", fakeNet{vpn: true}, "home", atHome},
	} {
		for _, length := range []float64{3, 10, 60, 600} {
			for _, shift := range []float64{0, 0.3, 0.9, 1.4, 1.9} {
				t.Run(fmt.Sprintf("%s/%gs+%g", c.name, length, shift), func(t *testing.T) {
					t.Parallel()
					f := c.net
					f.cuts = []cut{{c.cut, seconds(at + shift), seconds(at + shift + length)}}
					n := watch(t, &f, 30*time.Minute)
					if len(n.outages) != 1 {
						t.Fatalf("got %d outages: %+v", len(n.outages), n.outages)
					}
					o := n.outages[0]
					if o.Fault != c.want {
						t.Errorf("blamed %s, want %s", o.Fault, c.want)
					}
					if o.Offline != (c.cut == "unplugged") || o.VPN != f.vpn {
						t.Errorf("wrong notes: %+v", o)
					}
					started := o.Start.time().Sub(f.start).Seconds() - at - shift
					ended := o.End.time().Sub(f.start).Seconds() - at - shift - length
					if max(started, -started, ended, -ended, ended-started, started-ended) > 2 {
						t.Errorf("began %+.2f s and ended %+.2f s off", started, ended)
					}
				})
			}
		}
	}
}

func TestRaisesNoFalseAlarm(t *testing.T) {
	quiet := map[string]*fakeNet{
		"a calm day":              {},
		"one service down":        {cuts: []cut{{"one", time.Hour, 5 * time.Hour}}},
		"router ignores pings":    {routerIgnores: true},
		"provider ignores pings":  {providerSilent: true},
		"every tenth ping lost":   {blip: func(_ int, t time.Duration) bool { return int(t.Seconds())/2%10 == 0 }},
		"gone for half a second":  {cuts: []cut{{"line", seconds(3600), seconds(3600.5)}, {"unplugged", seconds(7200), seconds(7200.5)}}},
		"slow to start, then on":  {cuts: []cut{{"unplugged", 0, 45 * time.Second}}},
		"slow to start, no reply": {cuts: []cut{{"home", 0, 45 * time.Second}}},
	}
	for name, f := range quiet {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			n := watch(t, f, 24*time.Hour)
			if len(n.outages) > 0 {
				t.Errorf("false alarms: %+v", n.outages)
			}
			var sum hour
			for _, h := range n.hours {
				sum = join(sum, h)
			}
			if watched := sum.Watched.dur(); watched < 24*time.Hour-2*time.Minute || watched > 24*time.Hour {
				t.Errorf("says it watched for %s", watched)
			}
			if f.blip != nil && (sum.Lost < sum.Rounds/12 || sum.Lost > sum.Rounds/8) {
				t.Errorf("%d of %d pings lost", sum.Lost, sum.Rounds)
			}
		})
	}
}

func TestStartingWithoutInternet(t *testing.T) {
	n := watch(t, &fakeNet{cuts: []cut{{"line", 0, 5 * time.Minute}}}, 10*time.Minute)
	if len(n.outages) != 1 || (n.outages[0].End-n.outages[0].Start).dur().Round(10*time.Second) != 4*time.Minute {
		t.Errorf("want one outage, counted from a minute after starting: %+v", n.outages)
	}
}

func TestLookupsAndSite(t *testing.T) {
	n := watch(t, &fakeNet{cuts: []cut{
		{"dns", 10 * time.Minute, 15 * time.Minute},
		{"site", 20 * time.Minute, 25 * time.Minute},
		// The site can't be blamed while the internet is out.
		{"site", 40 * time.Minute, 50 * time.Minute},
		{"line", 42 * time.Minute, 44 * time.Minute},
	}}, time.Hour)
	want := []fault{lookups, siteDown, siteDown, onLine, siteDown}
	if len(n.outages) != len(want) {
		t.Fatalf("got %+v", n.outages)
	}
	for i, o := range n.outages {
		if o.Fault != want[i] {
			t.Errorf("outage %d: %s, want %s", i, o.Fault, want[i])
		}
	}
	for _, o := range n.outages[:2] {
		if d := (o.End - o.Start).dur(); d < 4*time.Minute+30*time.Second || d > 5*time.Minute+30*time.Second {
			t.Errorf("%s lasted %s", o.Fault, d)
		}
	}
}

// The clock jumps, as it does when a computer sleeps.
func TestSleep(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var n notes
		f := &fakeNet{start: time.Now()}
		w := newWatcher(f, &n, false)
		w.woke, w.lastRun = clock(), clock()
		round := func() { w.round(t.Context(), clock()) }
		for range 60 {
			round()
			time.Sleep(every)
		}
		time.Sleep(time.Hour)
		// Wi-Fi takes half a minute to come back.
		f.cuts = []cut{{"unplugged", time.Since(f.start), time.Since(f.start) + 30*time.Second}}
		for range 60 {
			round()
			time.Sleep(every)
		}
		// Asleep in the middle of an outage: it ends where it was last seen.
		f.cuts = []cut{{"line", time.Since(f.start), time.Since(f.start) + 2*time.Hour}}
		began := at(clock())
		for range 10 {
			round()
			time.Sleep(everyDown)
		}
		time.Sleep(3 * time.Hour)
		round()
		w.stop(clock())
		time.Sleep(2 * slowWait)
		if len(n.outages) != 1 || n.outages[0].Fault != onLine || (n.outages[0].End-began).dur() > 30*time.Second {
			t.Errorf("got %+v", n.outages)
		}
		var watched ms
		for _, h := range n.hours {
			watched += h.Watched
		}
		if watched.dur() > 5*time.Minute {
			t.Errorf("sleep counted as watched: %s", watched.dur())
		}
	})
}
