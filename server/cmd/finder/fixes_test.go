package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// A router that restarts takes the line down with it, and answers before that is back.
func TestRestartingRouterIsAtHome(t *testing.T) {
	const m, s = time.Minute, time.Second
	for _, c := range []struct {
		name string
		cuts []cut
		want fault
	}{
		{"the router restarts", []cut{{"home", 10 * m, 10*m + 45*s}, {"line", 10*m + 45*s, 12*m + 15*s}}, atHome},
		{"the cable's other end restarts", []cut{{"unplugged", 10 * m, 10*m + 45*s}, {"line", 10*m + 45*s, 12*m + 15*s}}, atHome},
		{"the line stays down for long after it", []cut{{"home", 10 * m, 10*m + 45*s}, {"line", 10*m + 45*s, 17 * m}}, onLine},
		{"a short gap at home, then the line", []cut{{"home", 10 * m, 10*m + 3*s}, {"line", 10*m + 3*s, 12 * m}}, onLine},
		{"the line breaks, and then someone restarts the router", []cut{{"line", 10 * m, 12 * m}, {"home", 12 * m, 12*m + 30*s}, {"line", 12*m + 30*s, 14 * m}}, onLine},
	} {
		t.Run(c.name, func(t *testing.T) {
			n := watch(t, &fakeNet{cuts: c.cuts}, 30*m)
			if len(n.outages) != 1 || n.outages[0].Fault != c.want {
				t.Errorf("%+v, want one: %s", n.outages, c.want)
			}
		})
	}
}

// siteNeedsLookups is a site that can't be reached while names can't be looked up.
type siteNeedsLookups struct{ *fakeNet }

func (s siteNeedsLookups) site() bool {
	if s.cut("dns") {
		time.Sleep(slowWait)
		return false
	}
	return s.fakeNet.site()
}

func TestLookupsAreKeptBesideTheSite(t *testing.T) {
	dir := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		s, unlock, err := openStore(dir, func(string) {})
		if err != nil {
			t.Fatal(err)
		}
		f := &fakeNet{start: time.Now(), cuts: []cut{{"dns", 10 * time.Minute, 15 * time.Minute}}}
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Minute)
		defer cancel()
		newWatcher(siteNeedsLookups{f}, s, true).run(ctx)
		time.Sleep(2 * slowWait)
		unlock()
		r, err := load(dir, time.Now())
		if err != nil || len(r.Outages) != 2 || r.Outages[0].Fault != lookups || r.Outages[1].Fault != siteDown {
			t.Errorf("%+v, %v; want the lookups and the site", r.Outages, err)
		}
	})
}

func TestSameStartIsOneOutagePerCheck(t *testing.T) {
	h := at(noon)
	r := results{Outages: []outage{
		{Start: h, End: h + 9, Fault: siteDown}, {Start: h, End: h + 5, Fault: unclear}, {Start: h, End: h + 7, Fault: onLine}, {Start: h, End: h + 3, Fault: lookups}, {Start: h, End: h + 2, Fault: lookups},
	}}
	r.tidy(noon)
	want := []outage{{Start: h, End: h + 7, Fault: onLine}, {Start: h, End: h + 3, Fault: lookups}, {Start: h, End: h + 9, Fault: siteDown}}
	if !slices.Equal(r.Outages, want) {
		t.Errorf("%+v, want %+v", r.Outages, want)
	}
}

// The log must be on the disk before now.json, the other copy of an hour, is removed.
func TestLogIsOnTheDiskBeforeItsCopyGoes(t *testing.T) {
	was := settle
	defer func() { settle = was }()
	dir := t.TempDir()
	s, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	h := hour{At: at(time.Now().Truncate(time.Hour)), Rounds: 30, Watched: 60_000}
	s.now(h)
	settled := 0
	settle = func(f *os.File) error {
		settled++
		if _, err := os.Stat(filepath.Join(dir, nowName)); err != nil {
			t.Error("now.json was already gone")
		}
		return errors.New("the disk is failing")
	}
	s.hour(h)
	if _, err := os.Stat(filepath.Join(dir, nowName)); err != nil || settled != 1 {
		t.Errorf("waited %d times for the disk; now.json: %v, want it kept", settled, err)
	}
	settle = was
	s.now(hour{}) // tries again
	r, err := load(dir, time.Now())
	if err != nil || len(r.Hours) != 1 || r.Hours[0].Rounds != 30 {
		t.Errorf("%+v, %v; want the hour once", r.Hours, err)
	}
}

func TestInstalledProgramIsLeftAlone(t *testing.T) {
	dir := t.TempDir()
	installed, download := filepath.Join(dir, "Finder.exe"), filepath.Join(dir, "download.exe")
	for _, p := range []string{installed, download} {
		if err := os.WriteFile(p, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	other := filepath.Join(dir, "short~1.exe") // another name for the same file
	if err := os.Link(installed, other); err != nil {
		t.Skip(err)
	}
	for self, refused := range map[string]bool{installed: true, filepath.Join(dir, "FINDER.EXE"): true, other: true, download: false} {
		if err := apart(self, installed); (err != nil) != refused {
			t.Errorf("%s: %v, want refused %t", filepath.Base(self), err, refused)
		}
	}
	if err := apart(download, filepath.Join(dir, "none.exe")); err != nil {
		t.Error(err)
	}
	// Windows must ask before end(), which stops it from starting with the computer.
	b, err := os.ReadFile("install_windows.go")
	if err != nil {
		t.Skip("needs the source")
	}
	_, body, _ := strings.Cut(string(b), "\nfunc allowed() error {")
	body, _, _ = strings.Cut(body, "\n}")
	if !strings.Contains(body, "apart(self, program)") {
		t.Errorf("allowed() on Windows doesn't look at which program is running:\n%s", body)
	}
}

func TestWindowsAdapters(t *testing.T) {
	ip := netip.MustParseAddr
	const cableKind, wifiKind, tunnelKind = 6, 71, 131
	cable := adapter{cableKind, "Intel(R) Ethernet", 4, ip("192.168.1.1"), []netip.Addr{ip("192.168.1.20")}}
	wifi := adapter{wifiKind, "Wi-Fi 6E", 7, ip("192.168.2.1"), []netip.Addr{ip("169.254.0.9"), ip("192.168.2.30")}}
	vpn := adapter{tunnelKind, "WireGuard", 9, ip("10.0.0.1"), []netip.Addr{ip("10.0.0.5")}}
	tap := adapter{cableKind, "TAP-Windows Adapter V9", 11, ip("10.8.0.1"), []netip.Addr{ip("10.8.0.5")}}
	idle := adapter{cableKind, "Hyper-V Virtual Ethernet Adapter", 13, ip("0.0.0.0"), []netip.Addr{ip("172.20.0.1")}}
	for _, c := range []struct {
		name  string
		list  []adapter
		from  string
		iface int
	}{
		{"cable is used, Wi-Fi is listed first", []adapter{wifi, cable}, "192.168.1.20", 4},
		{"Wi-Fi is used, cable is listed first", []adapter{cable, wifi}, "192.168.2.30", 7},
		{"a VPN is used", []adapter{vpn, wifi, cable}, "10.0.0.5", 7},
		{"a VPN that looks like cable is used", []adapter{tap, wifi}, "10.8.0.5", 7},
		{"without a router of its own", []adapter{idle, wifi}, "172.20.0.1", 7},
		{"only a VPN", []adapter{vpn}, "10.0.0.5", 0},
		{"none", nil, "10.0.0.5", 0},
	} {
		router, iface := homeAdapter(c.list, ip(c.from))
		if iface != c.iface || router.IsValid() != (iface > 0) {
			t.Errorf("%s: %s, %d; want %d", c.name, router, iface, c.iface)
		}
	}
	if _, iface := homeAdapter([]adapter{cable, wifi}, netip.Addr{}); iface != 4 {
		t.Errorf("offline: %d, want the first", iface)
	}
}

// vpnLater turns on a VPN that makes every ping much longer.
type vpnLater struct {
	*fakeNet
	on, off time.Duration
}

func (v vpnLater) network() network {
	n := v.fakeNet.network()
	n.vpn = time.Since(v.start) >= v.on && time.Since(v.start) < v.off
	return n
}

func TestVPNIsNotSlow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		v := vpnLater{&fakeNet{start: time.Now()}, 3*time.Hour + 20*time.Minute, 8*time.Hour + 30*time.Minute}
		v.slow = func(f *fakeNet) (add [4]float64) {
			if v.network().vpn {
				add[2] = 90
			}
			if at := time.Since(f.start); at > 10*time.Hour && at < 11*time.Hour { // really slow
				add[2] += 200
			}
			return add
		}
		var n notes
		ctx, cancel := context.WithTimeout(t.Context(), 12*time.Hour)
		defer cancel()
		newWatcher(v, &n, false).run(ctx)
		time.Sleep(2 * slowWait)
		for i, h := range n.hours {
			if late, want := h.Steps[2][2] > h.Steps[2][0]/20, i == 10; late != want {
				t.Errorf("hour %d: %d of %d pings slow", i, h.Steps[2][2], h.Steps[2][0])
			}
		}
		if len(n.outages) != 0 {
			t.Errorf("outages: %+v", n.outages)
		}
	})
}

// A router that drops pings to itself is known from the days before, as on the page.
func TestShortReportTrustsTheSameSteps(t *testing.T) {
	b, err := os.ReadFile("testdata/placing.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name  string
		Hours []tally
		Loss  []place
	}
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	i := slices.IndexFunc(cases, func(c struct {
		Name  string
		Hours []tally
		Loss  []place
	}) bool {
		return c.Name == "what an earlier day shows, today"
	})
	if i < 0 {
		t.Fatal("no such case")
	}
	c := cases[i]
	r := results{Hours: []hour{}}
	for j, s := range c.Hours {
		r.Hours = append(r.Hours, hour{At: at(noon.Add(time.Duration(j-len(c.Hours)) * 25 * time.Hour)), Watched: 3_600_000, Rounds: 1800, Router: 1800, Provider: 1800, Steps: s})
	}
	r.Hours[len(r.Hours)-1].At = at(noon.Add(-time.Hour))
	name := ""
	for _, p := range placeNames {
		if p.place == c.Loss[len(c.Loss)-1] {
			name = p.name
		}
	}
	var out strings.Builder
	report(&out, r, 1, noon)
	if want := "In 1 of 1 hour 1% or more of pings got lost: 1 " + name + "."; !strings.Contains(out.String(), want) {
		t.Errorf("no %q in\n%s", want, &out)
	}
}

func TestLeavingTheNetworkToSleepIsNoOutage(t *testing.T) {
	for _, c := range []struct {
		name string
		what string
		long time.Duration
		want int
	}{
		{"a moment before", "unplugged", 3 * time.Second, 0},
		{"long before", "unplugged", 20 * time.Second, 1},
		{"but the line may break then", "line", 3 * time.Second, 1},
		{"or the router", "home", 3 * time.Second, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			synctest.Test(t, func(t *testing.T) {
				s, unlock, err := openStore(dir, func(string) {})
				if err != nil {
					t.Fatal(err)
				}
				defer unlock()
				f := &fakeNet{start: time.Now(), cuts: []cut{{c.what, 10 * time.Minute, 5 * time.Hour}}} // still so when it wakes
				w := newWatcher(f, s, false)
				w.woke, w.lastRun = clock(), clock()
				for time.Since(f.start) < 10*time.Minute+c.long {
					w.round(t.Context(), clock())
					time.Sleep(everyDown)
				}
				time.Sleep(2 * time.Hour)
				w.round(t.Context(), clock())
				time.Sleep(2 * slowWait)
				if r, err := load(dir, time.Now()); err != nil || len(r.Outages) != c.want {
					t.Errorf("%+v, %v; want %d", r.Outages, err, c.want)
				}
				w.stop(clock())
			})
		})
	}
}

type onlyIPv6 struct {
	*fakeNet
	until time.Duration
}

func (o onlyIPv6) network() network {
	n := o.fakeNet.network()
	n.noIPv4 = n.offline && time.Since(o.start) < o.until
	return n
}

func TestOnlyIPv6IsNoOutage(t *testing.T) {
	run := func(t *testing.T, cuts []cut, until time.Duration) (r notesSaid) {
		synctest.Test(t, func(t *testing.T) {
			o := onlyIPv6{&fakeNet{start: time.Now(), cuts: cuts}, until}
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Hour)
			defer cancel()
			newWatcher(o, &r, false).run(ctx)
			time.Sleep(2 * slowWait)
		})
		return r
	}
	all := []cut{{"unplugged", 0, 4 * time.Hour}}
	if r := run(t, all, 4*time.Hour); len(r.outages)+len(r.hours) != 0 || !slices.Equal(r.said, []string{noIPv4}) {
		t.Errorf("%+v", r)
	}
	// Slow to get IPv4, or losing it later, is something else.
	if r := run(t, []cut{{"unplugged", 0, 30 * time.Second}}, time.Hour); len(r.outages)+len(r.said) != 0 {
		t.Errorf("%+v", r)
	}
	if r := run(t, []cut{{"unplugged", time.Hour, 2 * time.Hour}}, 3*time.Hour); len(r.outages) != 1 || r.outages[0].Fault != atHome {
		t.Errorf("%+v", r)
	}
	// Once the network is gone altogether, that counts from then on.
	if r := run(t, all, 2*time.Hour); len(r.outages) != 1 || (r.outages[0].End-r.outages[0].Start).dur().Round(time.Minute) != time.Hour {
		t.Errorf("%+v", r)
	}
}

type notesSaid struct {
	notes
	said []string
}

func (n *notesSaid) say(format string, args ...any) {
	n.said = append(n.said, fmt.Sprintf(format, args...))
}

func TestTellsNoIPv4FromNoNetwork(t *testing.T) {
	dial := func(works ...string) func(string, string) (net.Conn, error) {
		return func(network, _ string) (net.Conn, error) {
			if !slices.Contains(works, network) {
				return nil, errors.New("no route")
			}
			return net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		}
	}
	if from, ok := wayOut(dial("udp4")); !ok || from != netip.MustParseAddr("127.0.0.1") {
		t.Errorf("%s, %t", from, ok)
	}
	if _, ok := wayOut(dial("udp6")); ok {
		t.Error("a way out over IPv4 without IPv4")
	}
	if got, want := cutOff(dial("udp6")), (network{offline: true, noIPv4: true}); got != want {
		t.Errorf("%+v, want %+v", got, want)
	}
	if got, want := cutOff(dial()), (network{offline: true}); got != want {
		t.Errorf("%+v, want %+v", got, want)
	}
}

// Three short runs, each too short to be sure of a step.
func TestShortRunsDontDoubtTheRouter(t *testing.T) {
	for _, silent := range []bool{false, true} {
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			for range 3 {
				s, unlock, err := openStore(dir, func(string) {})
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
				newWatcher(&fakeNet{start: time.Now(), routerIgnores: silent}, s, false).run(ctx)
				cancel()
				time.Sleep(2 * slowWait)
				unlock()
			}
			r, _ := load(dir, time.Now())
			var out strings.Builder
			report(&out, r, 1, time.Now())
			if doubts := strings.Contains(out.String(), "Your router doesn't answer reliably"); doubts != silent {
				t.Errorf("router silent: %t\n%s", silent, &out)
			}
		})
	}
}

// The installer looks at the lock for a moment, just as the finder starts.
func TestStartsWhileTheInstallerLooks(t *testing.T) {
	dir := t.TempDir()
	unlock, err := lock(filepath.Join(dir, "lock"))
	if err != nil {
		t.Fatal(err)
	}
	time.AfterFunc(70*time.Millisecond, unlock)
	_, done, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	done()
}

func TestSomeoneElsesFolder(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs an ordinary user of Unix")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "lock"), nil, 0o000); err != nil {
		t.Fatal(err)
	}
	if _, _, err := openStore(dir, func(string) {}); err == nil || !strings.Contains(err.Error(), "belongs to someone else") {
		t.Errorf("%v", err)
	}
}

func TestOneInstallAtATime(t *testing.T) {
	path := filepath.Join(t.TempDir(), "install")
	ran := 0
	err := alone(path, func() error {
		ran++
		if err := alone(path, func() error { ran++; return nil }); err == nil || !strings.Contains(err.Error(), "under way") {
			t.Errorf("the second: %v", err)
		}
		return errors.New("its own")
	})
	if ran != 1 || err == nil || err.Error() != "its own" {
		t.Errorf("ran %d times, %v", ran, err)
	}
	if err := alone(path, func() error { ran++; return nil }); err != nil || ran != 2 {
		t.Errorf("afterwards: ran %d times, %v", ran, err)
	}
	b, err := os.ReadFile("install.go")
	if err != nil {
		t.Skip("needs the source")
	}
	for _, name := range []string{"install(site string, more ...string)", "uninstall()"} {
		_, body, _ := strings.Cut(string(b), "\nfunc "+name+" error {")
		body, _, _ = strings.Cut(body, "\n}")
		if !strings.Contains(body, "return alone(turnPath(), ") {
			t.Errorf("%s doesn't wait its turn:\n%s", name, body)
		}
	}
}
