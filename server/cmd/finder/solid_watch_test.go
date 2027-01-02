package main

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

// watchOn runs a watcher on a made-up clock that `start` sets, and hands it back as it was at the end.
func watchOn(t *testing.T, length time.Duration, start func(now time.Time) prober, prepare func(*watcher)) (w *watcher, n notesSaid) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		w = newWatcher(start(time.Now()), &n, false)
		if prepare != nil {
			prepare(w)
		}
		ctx, cancel := context.WithTimeout(t.Context(), length)
		defer cancel()
		w.run(ctx)
		time.Sleep(2 * longWait)
		synctest.Wait()
	})
	return w, n
}

// A silent second look takes as long as a short restart, so one alone is none.
func TestAMomentWithoutTheRouterIsNoRestart(t *testing.T) {
	for _, gone := range []float64{1, 2, 3} {
		for _, shift := range []float64{0, 0.4, 0.8, 1.2, 1.6} {
			from := 600 + shift
			_, n := watchOn(t, 20*time.Minute, func(now time.Time) prober {
				return waitNet{&fakeNet{start: now, cuts: []cut{{"home", seconds(from), seconds(from + gone)}, {"line", seconds(from), seconds(from + 120)}}}}
			}, nil)
			if len(n.outages) != 1 || n.outages[0].Fault != onLine {
				t.Errorf("router gone for %v s at %v, line for 2 minutes: %+v", gone, from, n.outages)
			}
		}
	}
}

// Checks without a network are over at once, and those of a dead line take seconds.
func TestTheFaultThatTookLongestIsBlamed(t *testing.T) {
	type part struct {
		what string
		long float64
	}
	for _, c := range []struct {
		parts []part
		want  fault
	}{
		{[]part{{"line", 120}, {"unplugged", 70}, {"line", 60}}, onLine},
		{[]part{{"line", 180}, {"unplugged", 90}, {"line", 60}}, onLine},
		{[]part{{"unplugged", 120}, {"line", 330}}, onLine},
		{[]part{{"line", 60}, {"unplugged", 180}, {"line", 60}}, atHome},
	} {
		var cuts []cut
		at := 600.0
		for _, p := range c.parts {
			cuts = append(cuts, cut{p.what, seconds(at), seconds(at + p.long)})
			at += p.long
		}
		_, n := watchOn(t, 30*time.Minute, func(now time.Time) prober { return waitNet{&fakeNet{start: now, cuts: cuts}} }, nil)
		if len(n.outages) != 1 || n.outages[0].Fault != c.want || n.outages[0].Offline != (c.want == atHome) {
			t.Errorf("%v: %+v, want %s", c.parts, n.outages, c.want)
		}
	}
}

// queueNet is a home in which every step answers, with a queue at one place on the way.
type queueNet struct {
	lateNet
	place string // home, line or beyond
}

func (q queueNet) wait(usual time.Duration, places ...string) (time.Duration, bool) {
	if slices.Contains(places, q.place) {
		usual += q.delay(time.Since(q.start))
	}
	time.Sleep(min(usual, pingWait))
	return usual, usual <= pingWait
}
func (q queueNet) router(netip.Addr, bool) (time.Duration, bool) {
	return q.wait(3*time.Millisecond, "home")
}
func (q queueNet) step(int) (time.Duration, bool) {
	return q.wait(8*time.Millisecond, "home", "line")
}

func TestAQueueOfOverASecondIsPlacedRight(t *testing.T) {
	for place, want := range map[string]string{"home": "1 at home", "line": "1 on the line to your provider", "beyond": "1 in the provider's network or beyond"} {
		for _, wait := range []time.Duration{950 * time.Millisecond, 1500 * time.Millisecond, 2500 * time.Millisecond} {
			_, n := watchOn(t, 3*time.Hour, func(now time.Time) prober {
				q := queueNet{lateNet{&fakeNet{start: now}, func(at time.Duration) time.Duration {
					if at > 80*time.Minute && at < 90*time.Minute {
						return wait
					}
					return 20 * time.Millisecond
				}}, place}
				q.pings(t)
				return q
			}, nil)
			if got := strings.Join(troubles(n.hours, n.hours), "\n"); !strings.Contains(got, want) || !strings.Contains(got, "In none of") || len(n.outages) > 0 {
				t.Errorf("a queue of %v, %s: %+v\n%s", wait, place, n.outages, got)
			}
		}
	}
}

func TestIPv6BackBeforeIPv4DropsNothing(t *testing.T) {
	const pulled = 4000.0
	six := func(cuts ...cut) func(time.Time) prober {
		return func(now time.Time) prober { return sixNet{fakeNet: &fakeNet{start: now, cuts: cuts}} }
	}
	off := func(o outage, from, to float64) float64 {
		return max((o.End-o.Start).dur().Seconds()-(to-from), (to-from)-(o.End-o.Start).dur().Seconds())
	}
	// The router breaks soon after, which only one that is known can be blamed for.
	w, n := watchOn(t, seconds(pulled+60), six(cut{"unplugged", seconds(pulled), seconds(pulled + 10)}, cut{"nofour", seconds(pulled), seconds(pulled + 16)}, cut{"home", seconds(pulled + 30), seconds(pulled + 40)}), nil)
	if len(n.outages) != 2 || n.outages[0].Fault != atHome || n.outages[1].Fault != atHome || off(n.outages[0], 0, 16) > 2 {
		t.Errorf("IPv4 came 6 s later: %+v", n.outages)
	}
	if w.router.n < 64 || len(w.times.past[0]) == 0 {
		t.Errorf("the router's habit is from %d pings, and %d hours are remembered", w.router.n, len(w.times.past[0]))
	}
	for _, h := range n.hours {
		if h.OnlySix > 0 {
			t.Errorf("it counted %d rounds as a connection with only IPv6", h.OnlySix)
		}
	}
	// Where IPv4 doesn't come back, the wait for it is no outage.
	w, n = watchOn(t, seconds(pulled+120), six(cut{"unplugged", seconds(pulled), seconds(pulled + 10)}, cut{"nofour", seconds(pulled), 24 * time.Hour}), nil)
	if len(n.outages) != 1 || off(n.outages[0], 0, 10) > 2 || !w.six {
		t.Errorf("IPv4 is gone for good: %+v, over IPv6: %t", n.outages, w.six)
	}
}

// otherNet has another router from some moment on, as when a laptop joins a phone.
type otherNet struct {
	*fakeNet
	since time.Duration
}

func (o otherNet) network() network {
	n := o.fakeNet.network()
	if time.Since(o.start) >= o.since {
		n.router = netip.MustParseAddr("172.20.10.1")
	}
	return n
}

func TestAnotherNetworkDoesntBringTheLineBack(t *testing.T) {
	const m = time.Minute
	for since, want := range map[time.Duration]bool{20 * m: false, 24 * time.Hour: true} {
		b := &beside{}
		_, n := watchOn(t, 30*m, func(now time.Time) prober {
			return otherNet{&fakeNet{start: now, cuts: []cut{{"line", 10 * m, 20 * m}, {"unplugged", 20 * m, 20*m + 5*time.Second}}}, since}
		}, func(w *watcher) { w.beside = b })
		if len(n.outages) != 1 || n.outages[0].Fault != onLine {
			t.Errorf("%+v", n.outages)
		}
		if got := b.back.Load() != 0; got != want {
			t.Errorf("another router since %v: a speed test follows: %t, want %t", since, got, want)
		}
	}
}

// nearNet has a router that answers for the first public service itself.
type nearNet struct {
	*fakeNet
	asked *int // pings to that one
}

func (nearNet) near() (near, far [len(publicServices)]bool) {
	return [len(publicServices)]bool{true}, [len(publicServices)]bool{false, true, true}
}
func (f nearNet) public(i int, second bool) (time.Duration, bool) {
	if i == 0 {
		*f.asked++
		return f.answer(!f.cut("home"), time.Millisecond)
	}
	return f.fakeNet.public(i, second)
}

func TestAServiceAnsweredAtHomeDoesntHideAnOutage(t *testing.T) {
	const m = time.Minute
	asked := 0
	_, n := watchOn(t, 3*time.Hour, func(now time.Time) prober {
		return nearNet{&fakeNet{start: now, cuts: []cut{{"line", 30 * m, 150 * m}}}, &asked}
	}, nil)
	if len(n.outages) != 1 || n.outages[0].Fault != onLine || ((n.outages[0].End-n.outages[0].Start).dur()-120*m).Abs() > 5*time.Second {
		t.Errorf("%+v", n.outages)
	}
	if asked > 2 || strings.Count(strings.Join(n.said, "\n"), "answers for 1.1.1.1 (Cloudflare) itself") != 1 {
		t.Errorf("it was asked %d times, and the log says %q", asked, n.said)
	}
	asked = 0
	synctest.Test(t, func(t *testing.T) {
		if err := showLag(t.Context(), nearNet{&fakeNet{start: time.Now()}, &asked}, io.Discard); err != nil || asked > 0 {
			t.Errorf("lag: %v, and it was asked %d times", err, asked)
		}
	})
}

func TestCheckNamesAServiceAnsweredAtHome(t *testing.T) {
	was := publicServices
	t.Cleanup(func() { publicServices = was })
	publicServices[0] = netip.MustParseAddr("127.0.0.1") // it first sends one real ping
	asked := 0
	out := printed(t, func() {
		if err := check(nearNet{&fakeNet{start: time.Now()}, &asked}, false); err != nil {
			t.Skip(err)
		}
	})
	if asked > 0 || !strings.Contains(out, "Cloudflare     something in your home answers for 127.0.0.1 itself") || !strings.Contains(out, "2 of 2 services answer") {
		t.Errorf("asked %d times:\n%s", asked, out)
	}
}

func TestFindsServicesAnsweredAtHome(t *testing.T) {
	all := [len(publicServices)]netip.Addr{netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("127.0.0.2"), netip.MustParseAddr("127.0.0.3")}
	was, was6, ping, dial := publicServices, publicServices6, sendPing, connect
	t.Cleanup(func() { publicServices, publicServices6, sendPing, connect = was, was6, ping, dial; aim.Store(0) })
	// On some computers, a program of their own answers for all of these addresses.
	connect = func(string, string, time.Duration) (net.Conn, error) { return nil, syscall.ECONNREFUSED }
	publicServices, publicServices6 = all, [len(publicServices)]netip.Addr{}
	yes, no := true, false
	for _, c := range []struct {
		name      string
		at        [3]int // how many steps away each answers; 0 is never, and -1 isn't even heard of on the way
		silent    int    // the step that says nothing
		near, far [3]bool
		aim       int32
	}{
		{"all are far", [3]int{9, 9, 9}, 0, [3]bool{}, [3]bool{yes, yes, yes}, 0},
		{"the router has one", [3]int{1, 9, 9}, 0, [3]bool{yes, no, no}, [3]bool{no, yes, yes}, 1},
		{"a second router has one", [3]int{2, 9, 9}, 0, [3]bool{yes, no, no}, [3]bool{no, yes, yes}, 1},
		{"and the provider's first step is silent", [3]int{1, 9, 9}, 2, [3]bool{yes, no, no}, [3]bool{}, 1},
		{"a virtual machine, where everything seems near", [3]int{1, 1, 1}, 0, [3]bool{}, [3]bool{}, 0},
		{"the same, and one is blocked", [3]int{1, 1, -1}, 0, [3]bool{}, [3]bool{}, 0},
		{"the line is down as it looks", [3]int{1, 0, 0}, 2, [3]bool{}, [3]bool{}, 0},
	} {
		aim.Store(0)
		sendPing = func(a netip.Addr, n int, _ time.Duration) (reply, error) {
			at := c.at[slices.Index(all[:], a)]
			switch {
			case at > 0 && n >= at:
				return reply{from: a, rtt: time.Millisecond}, nil
			case n == c.silent || n > 9 || at < 0:
				return reply{}, errNoReply
			}
			return reply{from: netip.MustParseAddr("192.168.1.1"), rtt: time.Millisecond, expired: true}, nil
		}
		synctest.Test(t, func(t *testing.T) {
			near, far := (realProber{}).near()
			if near != c.near || far != c.far || aim.Load() != c.aim {
				t.Errorf("%s: near %v, far %v, and it follows the way to number %d", c.name, near, far, aim.Load())
			}
		})
	}
}

// tunnelNet connects to a VPN that hides the router and lets nothing else through.
type tunnelNet struct {
	*fakeNet
	since time.Duration
}

func (v tunnelNet) network() network {
	n := v.fakeNet.network()
	if time.Since(v.start) >= v.since {
		n.router, n.vpn = netip.Addr{}, true
	}
	return n
}
func (v tunnelNet) router(a netip.Addr, second bool) (time.Duration, bool) {
	if !a.IsValid() {
		return 0, false
	}
	return v.fakeNet.router(a, second)
}

func TestAVPNThatHidesTheRouterIsntHome(t *testing.T) {
	// Right after it connects, when the router still counts as one that always answers.
	_, n := watchOn(t, 12*time.Minute, func(now time.Time) prober {
		return tunnelNet{&fakeNet{start: now, cuts: []cut{{"beyond", 604 * time.Second, 664 * time.Second}}}, 600 * time.Second}
	}, nil)
	if len(n.outages) != 1 || n.outages[0].Fault != unclear || !n.outages[0].VPN {
		t.Fatalf("%+v", n.outages)
	}
	for _, text := range []string{explain(unclear, true), (&alertEvent{Outage: n.outages[0]}).tell(time.Now(), false)} {
		if !strings.Contains(text, "VPN") || strings.Contains(text, "pings") {
			t.Error(text)
		}
	}
}

// besideNet has a VPN from the start, with the router still to be seen. When the router goes, so
// does the way through it, and only the VPN's is left.
type besideNet struct{ *fakeNet }

func (v besideNet) network() network {
	n := v.fakeNet.network()
	n.vpn = true
	if v.cut("home") {
		n.router = netip.Addr{}
	}
	return n
}
func (v besideNet) router(a netip.Addr, second bool) (time.Duration, bool) {
	if !a.IsValid() {
		return 0, false
	}
	return v.fakeNet.router(a, second)
}

func TestARouterThatGoesWhileAVPNStaysIsHome(t *testing.T) {
	_, n := watchOn(t, 40*time.Minute, func(now time.Time) prober {
		return besideNet{&fakeNet{start: now, cuts: []cut{{"home", 10 * time.Minute, 30 * time.Minute}}}}
	}, nil)
	if len(n.outages) != 1 || n.outages[0].Fault != atHome {
		t.Fatalf("%+v", n.outages)
	}
}

func TestKnowsLinuxVPNsByTheirFiles(t *testing.T) {
	dir := t.TempDir()
	for name, files := range map[string]map[string]string{
		"wg0": {"uevent": "DEVTYPE=wireguard\nINTERFACE=wg0\nIFINDEX=5\n"}, "tun0": {"uevent": "INTERFACE=tun0\n", "tun_flags": "0x1001\n"},
		"ppp0": {"uevent": "DEVTYPE=ppp\n"}, "wwan0": {"uevent": "DEVTYPE=wwan\n"}, "eth0": {"uevent": "INTERFACE=eth0\n"}, "clat": {"uevent": "", "tun_flags": "0x1001\n"},
	} {
		if err := os.MkdirAll(filepath.Join(dir, name), 0o755); err != nil {
			t.Fatal(err)
		}
		for file, text := range files {
			os.WriteFile(filepath.Join(dir, name, file), []byte(text), 0o644)
		}
		if got, want := linuxVPN(dir, name), name == "wg0" || name == "tun0"; got != want {
			t.Errorf("%s: %t", name, got)
		}
	}
	if linuxVPN(dir, "") || linuxVPN(dir, "../wg0") || linuxVPN(dir, "none") {
		t.Error("a name that isn't there")
	}
}

func TestASignInPageSaysNothingAboutTheSite(t *testing.T) {
	hello := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "sign in") })
	quiet := func(s *httptest.Server) *httptest.Server {
		s.Config.ErrorLog = log.New(io.Discard, "", 0)
		t.Cleanup(s.Close)
		return s
	}
	page, plain := quiet(httptest.NewUnstartedServer(hello)), quiet(httptest.NewUnstartedServer(hello))
	page.StartTLS()
	plain.Start()
	was, roots := secureService, trusted
	t.Cleanup(func() { secureService, trusted = was, roots; provenAt.Store(0) })
	for _, c := range []struct {
		name    string
		service *httptest.Server
		genuine bool
		known   bool
	}{
		{"the page answers for everyone", page, false, false},
		{"and without encryption", plain, false, false},
		{"only the site's certificate is wrong", page, true, true},
	} {
		provenAt.Store(0)
		if trusted = nil; c.genuine {
			trusted = x509.NewCertPool()
			trusted.AddCert(page.Certificate())
		}
		secureService = func(int) string { return c.service.Listener.Addr().String() }
		if ok, known := (realProber{page.URL}).visit(); ok || known != c.known {
			t.Errorf("%s: ok %t, known %t", c.name, ok, known)
		}
		// Where nothing at all answers, the site is as down as ever.
		secureService = func(int) string { return "127.0.0.1:1" }
		if c.genuine {
			secureService = func(int) string { t.Error("it asked again at once"); return "127.0.0.1:1" }
		}
		if ok, known := (realProber{page.URL}).visit(); ok || !known {
			t.Errorf("%s, then nobody: ok %t, known %t", c.name, ok, known)
		}
	}
}

// An outage that was cut off is told although the site stays down, which shows that the internet works.
func TestABrokenSiteHoldsNoOutageBack(t *testing.T) {
	const m, h = time.Minute, time.Hour
	for _, long := range []time.Duration{h, 25 * h} {
		p := &phone{}
		alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 50 * m}, {"site", 50 * m, 50*m + long}}}, p, alertSettings{After: two}, 50*m-time.Second, long+h)
		all := strings.Join(p.messages, "\n")
		if len(p.at) == 0 || p.at[0] > 52*m || !strings.Contains(p.messages[0], "The internet was out") || strings.Count(all, "The internet was out") != 1 || !strings.Contains(all, "Your site is back") {
			t.Errorf("site down for %v: at %v\n%s", long, p.at, all)
		}
	}
}

func TestTwoShortOutagesAreNotOneLong(t *testing.T) {
	const m, s = time.Minute, time.Second
	p := &phone{}
	alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 20*m + 20*s}, {"line", 23 * m, 23*m + 20*s}}}, p, alertSettings{After: two}, 20*m+19*s, 20*m)
	wantMessages(t, p)
}

func TestWhatWaitsAfterACutIsDecidedOneByOne(t *testing.T) {
	o := func(f fault) *outage { return &outage{Start: 1_000_000, End: 2_000_000, Fault: f} }
	left := func(calls int, cut bool, held fault, open ...*outage) bool {
		a := &alerts{on: true, dir: t.TempDir(), say: t.Logf, settings: alertSettings{After: two}}
		a.q.hold(&alertEvent{Outage: *o(held), Key: 1_000_000})
		j := &alerting{journal: &notes{}, alerts: a, w: &watcher{cut: cut}}
		for range calls {
			j.now(hour{}, open...)
		}
		return len(a.q.Ready) == 0 && len(a.q.Held) == 1
	}
	late := func(f fault) *outage { return &outage{Start: 9_000_000, End: 9_100_000, Fault: f} }
	for _, c := range []struct {
		name  string
		held  fault
		calls int
		cut   bool
		open  []*outage
		want  bool
	}{
		{"the internet works", onLine, 1, false, nil, false},
		{"it works, and the site is down", onLine, 1, false, []*outage{late(siteDown)}, false},
		{"lookups need time to fail again", lookups, cutWaits - 1, false, nil, true},
		{"and had it", lookups, cutWaits, false, nil, false},
		{"lookups work while the site is down", lookups, cutWaits, false, []*outage{late(siteDown)}, false},
		{"the site can't be seen without lookups", siteDown, 20, false, []*outage{late(lookups)}, true},
		{"nor without the internet", siteDown, 20, false, []*outage{late(onLine)}, true},
		{"only an outage was taken back", onLine, 20, true, nil, true},
	} {
		if got := left(c.calls, c.cut, c.held, c.open...); got != c.want {
			t.Errorf("%s: still waiting is %t", c.name, got)
		}
	}
}

// Nobody knows yet whether the internet works when the finder takes back what was only falling asleep.
func TestFallingAsleepReleasesNothing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cuts := []bool{}
		f := &fakeNet{start: time.Now()}
		j := &cutNotes{cuts: &cuts}
		w := newWatcher(f, j, false)
		j.w = w
		w.woke, w.lastRun = clock(), clock()
		for range 60 {
			w.round(t.Context(), clock())
			time.Sleep(every)
		}
		f.cuts = []cut{{"unplugged", time.Since(f.start), time.Since(f.start) + time.Hour}}
		w.round(t.Context(), clock())
		cuts = cuts[:0]
		time.Sleep(time.Hour)
		f.cuts = nil
		w.round(t.Context(), clock())
		if len(cuts) < 2 || !cuts[0] || cuts[len(cuts)-1] || w.cut {
			t.Errorf("calls of now() as if cut off: %v", cuts)
		}
		time.Sleep(2 * slowWait)
	})
}

type cutNotes struct {
	notes
	w    *watcher
	cuts *[]bool
}

func (n *cutNotes) now(hour, ...*outage) { *n.cuts = append(*n.cuts, n.w.cut) }

func TestARestartKeepsWhatWasKnownAboutTheCause(t *testing.T) {
	const m = time.Minute
	for what, want := range map[string]string{"beyond": "Your line to the provider worked", "home": "The problem was at home"} {
		p := &phone{}
		alertRun(t, &fakeNet{cuts: []cut{{what, 20 * m, 80 * m}}}, p, alertSettings{After: two}, 50*m, 5*m, 60*m)
		wantMessages(t, p, "(1 h). "+want)
	}
	for _, c := range []struct{ before, now, want outage }{
		{outage{Fault: pastHome}, outage{Fault: onLine}, outage{Fault: onLine}},
		{outage{Fault: onLine}, outage{Fault: atHome, Offline: true}, outage{Fault: atHome, Offline: true}},
		{outage{Fault: pastHome, VPN: true}, outage{Fault: unclear}, outage{Fault: pastHome, VPN: true}},
		{outage{Fault: atHome, Offline: true}, outage{Fault: unclear}, outage{Fault: unclear}}, // it has a network now
		{outage{Fault: noFour}, outage{Fault: unclear}, outage{Fault: unclear}},
	} {
		q := alertQueue{}
		q.hold(&alertEvent{Outage: c.before})
		e := q.find(c.now)
		b, _ := json.Marshal(e) // it is saved every minute, and read after the next restart
		e = &alertEvent{}
		json.Unmarshal(b, e)
		if e.update(c.now); e.Outage != c.want {
			t.Errorf("%+v, then %+v: %+v", c.before, c.now, e.Outage)
		}
	}
	e := &alertEvent{Outage: outage{Fault: onLine}} // without a restart, a changed verdict counts
	if e.update(outage{Fault: unclear}); e.Outage.Fault != unclear {
		t.Errorf("%+v", e.Outage)
	}
}

func TestAlertsNameTheTimeZone(t *testing.T) {
	zone, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	was := time.Local
	time.Local = zone
	t.Cleanup(func() { time.Local = was })
	tell := func(e alertEvent, from, to time.Time, going bool) string {
		e.Outage.Start, e.Outage.End = at(from), at(to)
		return e.tell(to.Local(), going)
	}
	winter := time.Date(2027, 1, 12, 19, 10, 0, 0, time.UTC)
	back := time.Date(2027, 11, 7, 5, 50, 0, 0, time.UTC)
	for _, c := range []struct{ got, want string }{
		{tell(alertEvent{}, winter, winter.Add(15*time.Minute), false), "from 14:10 to 14:25 EST (15 min)"},
		{tell(alertEvent{}, back, back.Add(20*time.Minute), false), "from 01:50 EDT to 01:10 EST (20 min)"},
		{tell(alertEvent{Cut: true}, winter, winter.Add(15*time.Minute), false), "from 14:10 until at least 14:25 EST, when"},
		{tell(alertEvent{Outage: outage{Fault: siteDown}}, winter, winter.Add(time.Hour), true), "down since 14:10 EST."},
		{(&slowSpell{Since: at(winter)}).tell(winter.Local()), "slow at 14:10 EST:"},
		{(&slowSpell{Since: at(winter), Told: true, Back: at(winter.Add(time.Hour))}).tell(winter.Local()), "up at 15:10 EST. It was low since 14:10 EST."},
	} {
		if !strings.Contains(c.got, c.want) {
			t.Errorf("%q, want %q", c.got, c.want)
		}
	}
}
