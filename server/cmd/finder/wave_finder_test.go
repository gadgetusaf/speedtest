package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// pingsAnswer replaces all pings until the test ends.
func pingsAnswer(t *testing.T, r reply, err error) {
	was := sendPing
	t.Cleanup(func() { sendPing = was })
	sendPing = func(netip.Addr, int, time.Duration) (reply, error) { return r, err }
}

// A router that blocks this computer often refuses connections instead of dropping them.
func TestARefusalIsNoInternet(t *testing.T) {
	pingsAnswer(t, reply{}, errNoReply)
	here := netip.MustParseAddr("127.0.0.1")
	open, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer open.Close()
	closed, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closed.Close()
	port := func(l net.Listener) uint16 { return uint16(l.Addr().(*net.TCPAddr).Port) }
	if _, ok := askService(here, true, port(open)); !ok {
		t.Error("connected, but that is no answer")
	}
	if _, ok := askService(here, true, port(closed)); ok {
		t.Error("a service that refuses counts as working internet")
	}
	if _, ok := ask(here, true, port(closed)); !ok {
		t.Error("a router that refuses is there")
	}
	if c, err := net.Dial("tcp4", "127.0.0.1:443"); err == nil {
		c.Close()
		t.Skip("something listens on port 443 here")
	}
	was := publicServices
	t.Cleanup(func() { publicServices = was })
	publicServices = [3]netip.Addr{here, here, here}
	if _, ok := (realProber{}).public(0, true); ok {
		t.Error("public takes a refusal for an answer")
	}
}

func TestOnlyTheProviderAnswersForIt(t *testing.T) {
	for from, want := range map[string]bool{
		"203.0.113.1": true, "100.64.0.1": true, // providers use these inside
		"192.168.0.1": false, "10.0.0.1": false, "169.254.1.1": false, "fe80::1": false, "fd00::1": false,
	} {
		pingsAnswer(t, reply{from: netip.MustParseAddr(from), rtt: time.Millisecond, expired: true}, nil)
		if _, ok := (realProber{}).step(2); ok != want {
			t.Errorf("%s answers at the provider's step: %t, want %t", from, ok, want)
		}
	}
	// The service itself, wherever it is.
	pingsAnswer(t, reply{from: netip.MustParseAddr("10.0.0.1"), rtt: time.Millisecond}, nil)
	if _, ok := (realProber{}).step(2); !ok {
		t.Error("the service's own answer doesn't count")
	}
	home := netip.MustParsePrefix("2001:db8:1:100::/56")
	if outside(netip.MustParseAddr("2001:db8:1:1ff::1"), home) || !outside(netip.MustParseAddr("2001:db8:1:200::1"), home) {
		t.Error("the home's own IPv6 range")
	}
}

// namedSite is a site whose name has to be looked up.
type namedSite struct{ *fakeNet }

func (n namedSite) visit() (ok, known bool) {
	if n.cut("dns") {
		time.Sleep(2 * slowWait)
		return false, false
	}
	return n.site(), true
}

func TestFailedLookupsDontBlameTheSite(t *testing.T) {
	const m = time.Minute
	for _, c := range []struct {
		name string
		cuts []cut
		want []fault
	}{
		{"only lookups fail", []cut{{"dns", 10 * m, 15 * m}}, []fault{lookups}},
		{"the site is down", []cut{{"site", 10 * m, 15 * m}}, []fault{siteDown}},
		{"lookups fail while it is down", []cut{{"site", 10 * m, 30 * m}, {"dns", 15 * m, 20 * m}}, []fault{siteDown, lookups, siteDown}},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var n notes
				f := &fakeNet{start: time.Now(), cuts: c.cuts}
				ctx, cancel := context.WithTimeout(t.Context(), 40*m)
				defer cancel()
				newWatcher(namedSite{f}, &n, true).run(ctx)
				time.Sleep(3 * slowWait)
				var got []fault
				for _, o := range n.outages {
					got = append(got, o.Fault)
					if o.Fault != siteDown {
						continue
					}
					// None of the time without lookups counts as the site's.
					from, to := o.Start.time().Sub(f.start), o.End.time().Sub(f.start)
					if len(c.want) > 1 && from < 20*m && to > 15*m+slowChecks {
						t.Errorf("the site was down from %s to %s", from, to)
					}
				}
				if fmt.Sprint(got) != fmt.Sprint(c.want) {
					t.Errorf("%q, want %q", got, c.want)
				}
			})
		})
	}
}

func TestVisitKnowsWhenOnlyTheNameFails(t *testing.T) {
	// This one says for every name that there is none.
	says, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer says.Close()
	go func() {
		b := make([]byte, 1500)
		for {
			n, from, err := says.ReadFromUDP(b)
			if err != nil {
				return
			}
			b[2], b[3] = b[2]|0x80, 0x83
			says.WriteToUDP(b[:n], from)
		}
	}()
	good := func(context.Context, string, string) (net.Conn, error) {
		return net.DialUDP("udp4", nil, says.LocalAddr().(*net.UDPAddr))
	}
	bad := func(context.Context, string, string) (net.Conn, error) { return nil, errors.New("no name server") }
	wasOurs, wasSystem := resolver, net.DefaultResolver
	t.Cleanup(func() { resolver, net.DefaultResolver = wasOurs, wasSystem })
	for _, c := range []struct {
		name          string
		site, others  dialer
		url           string
		ok, wantKnown bool
	}{
		{"no lookups work", bad, bad, "http://site.example/", false, false},
		{"only the site's name fails", bad, good, "http://site.example/", false, true},
		{"the site's name is gone", good, good, "http://site.example/", false, true},
		{"it has no name, and is down", bad, bad, "http://127.0.0.1:1/", false, true},
	} {
		net.DefaultResolver, resolver = newResolver(c.site), newResolver(c.others)
		if ok, known := (realProber{c.url}).visit(); ok != c.ok || known != c.wantKnown {
			t.Errorf("%s: works %t, known %t", c.name, ok, known)
		}
	}
}

// After a power cut the computer can be up before the router, which then needs a while for the line.
func TestPowerCutIsAtHome(t *testing.T) {
	const m, s = time.Minute, time.Second
	for _, c := range []struct {
		name    string
		cuts    []cut
		ignores bool
		want    fault
	}{
		{"the router answers after 40 seconds", []cut{{"home", 0, 40 * s}, {"line", 40 * s, 4 * m}}, false, atHome},
		{"no network until then", []cut{{"unplugged", 0, 40 * s}, {"line", 40 * s, 4 * m}}, false, atHome},
		{"the router takes over a minute", []cut{{"home", 0, 80 * s}, {"line", 80 * s, 4 * m}}, false, atHome},
		{"only this computer started, and the line is down", []cut{{"unplugged", 0, 15 * s}, {"line", 0, 4 * m}}, false, pastHome},
		{"only the finder started", []cut{{"line", 0, 4 * m}}, false, pastHome},
		{"the line stays down for long after it", []cut{{"home", 0, 40 * s}, {"line", 40 * s, 8 * m}}, false, pastHome},
		{"a router that never answers", []cut{{"line", 0, 4 * m}}, true, unclear},
		{"it worked in between", []cut{{"home", 0, 40 * s}, {"line", 50 * s, 3 * m}}, false, pastHome},
	} {
		t.Run(c.name, func(t *testing.T) {
			n := watch(t, &fakeNet{cuts: c.cuts, routerIgnores: c.ignores, noProvider: true}, 20*m)
			if len(n.outages) != 1 || n.outages[0].Fault != c.want {
				t.Errorf("%+v, want one: %s", n.outages, c.want)
			}
		})
	}
}

// A laptop's Wi-Fi that needs a while after sleep is no router that restarts.
func TestWakingIsNoPowerCut(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var n notes
		f := &fakeNet{start: time.Now(), noProvider: true}
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Minute)
		defer cancel()
		w := newWatcher(f, &n, false)
		w.woke, w.lastRun, w.began = clock(), clock(), clock()
		time.Sleep(time.Hour)
		now := time.Since(f.start)
		f.cuts = []cut{{"unplugged", now, now + 40*time.Second}, {"line", now, now + 4*time.Minute}}
		for time.Since(f.start) < now+5*time.Minute {
			w.round(ctx, clock())
			time.Sleep(everyDown)
		}
		w.stop(clock())
		time.Sleep(2 * slowWait)
		if len(n.outages) != 1 || n.outages[0].Fault != pastHome {
			t.Errorf("%+v", n.outages)
		}
	})
}

func TestPromisesNoTestWithoutData(t *testing.T) {
	now := time.Date(2026, 6, 15, 12, 0, 0, 0, time.Local)
	for name, c := range map[string]struct {
		most  int64
		after bool
	}{"used up": {1e9, false}, "too little for one": {1.5e9, false}, "enough": {3e9, true}, "no limit": {0, true}} {
		x := pacer(t, c.most, 1e9, now)
		var said []string
		x.say = func(f string, a ...any) { said = append(said, fmt.Sprintf(f, a...)) }
		x.usual(now)
		next := x.plan.Next
		x.b.back.Store(int64(at(now)))
		x.follow(now)
		promised := strings.Contains(strings.Join(said, "\n"), "within about half an hour")
		if len(said) != 1 || promised != c.after || x.plan.After != c.after || (x.plan.Next == next) == c.after {
			t.Errorf("%s: %q, plan %+v", name, said, x.plan)
		}
	}
}

func TestIdlePingsAreSpreadOut(t *testing.T) {
	for _, c := range []struct {
		name   string
		ping   time.Duration
		hiccup time.Duration // from the first ping on, pings take longer
		count  int
		long   time.Duration
	}{
		{"a usual line", 20 * time.Millisecond, 0, 50, 5 * time.Second},
		{"a hiccup of a second", 20 * time.Millisecond, time.Second, 50, 5 * time.Second},
		{"a slow link", time.Second, 0, 10, 10300 * time.Millisecond},
		{"in between", 170 * time.Millisecond, 0, 25, 5 * time.Second},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var mu sync.Mutex
				var asked []time.Time
				var loads time.Time
				f := &fakeSite{down: 50, up: 50, ping: c.ping}
				f.odd = func(_ http.ResponseWriter, _ *http.Request, what string) bool {
					mu.Lock()
					defer mu.Unlock()
					if what == "GET /0123abcd/download" && loads.IsZero() {
						loads = time.Now()
					}
					if what == "GET /0123abcd" && loads.IsZero() {
						asked = append(asked, time.Now())
						if time.Since(asked[0]) < c.hiccup {
							time.Sleep(50 * time.Millisecond)
						}
					}
					return false
				}
				r, _, _, err := measure(t.Context(), "http://x.example", 0, f.dial(t))
				if err != nil {
					t.Fatal(err)
				}
				if n := len(asked) - 1; n != c.count { // the first opens the connection
					t.Errorf("%d pings, want %d", n, c.count)
				}
				if took := loads.Sub(asked[1]); (took - c.long).Abs() > 200*time.Millisecond {
					t.Errorf("they took %s, want %s", took, c.long)
				}
				if want := millis(c.ping); r.Ping < want-1 || r.Ping > want+1 || r.Jitter > 1 {
					t.Errorf("ping %v, jitter %v", r.Ping, r.Jitter)
				}
			})
		})
	}
}

// A change to one of them alone would make their results differ.
func TestIdlePingsLikeThePage(t *testing.T) {
	for _, c := range []struct {
		file, name string
		want       int
	}{
		{"index.ts", "PINGS", idlePings}, {"ping.ts", "EVERY_MS", int(idleEvery.Milliseconds())},
		{"ping.ts", "FEWEST", idleFewest}, {"ping.ts", "RECORD_MS", int(idleRest.Milliseconds())},
	} {
		b, err := os.ReadFile("../../../engine/" + c.file)
		if err != nil {
			t.Skip("needs the source")
		}
		m := regexp.MustCompile(`const ` + c.name + ` = (\d+);`).FindSubmatch(b)
		if m == nil || string(m[1]) != fmt.Sprint(c.want) {
			t.Errorf("%s is %q on the page and %d here", c.name, m, c.want)
		}
	}
}
