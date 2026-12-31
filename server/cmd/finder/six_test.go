package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// sixNet is a home connection with IPv6. The cut "four" stops IPv4, "nofour" also takes its
// address away, and "six" stops IPv6.
type sixNet struct {
	*fakeNet
	none bool // no IPv6 at all
}

func (f sixNet) network() network {
	n := f.fakeNet.network()
	if f.cut("nofour") && !n.offline {
		n.six, n.router, n.offline = true, netip.MustParseAddr("fe80::1%en0"), f.none
	}
	return n
}

func (f sixNet) six(bool) (has, ok bool) {
	has = !f.none && !f.cut("unplugged")
	_, ok = f.answer(has && !f.cut("home", "line", "beyond", "six"), 9*time.Millisecond)
	return has, ok
}

func (f sixNet) public(i int, second bool) (time.Duration, bool) {
	if f.cut("four") || f.cut("nofour") && f.cut("six") {
		return f.answer(false, 0)
	}
	return f.fakeNet.public(i, second)
}

type notesSaid struct {
	notes
	said []string
}

func (n *notesSaid) say(format string, args ...any) {
	n.said = append(n.said, fmt.Sprintf(format, args...))
}

func watchSix(t *testing.T, f sixNet, length time.Duration, cuts ...cut) (n notesSaid) {
	synctest.Test(t, func(t *testing.T) {
		f.fakeNet = &fakeNet{start: time.Now(), cuts: cuts}
		ctx, cancel := context.WithTimeout(t.Context(), length)
		defer cancel()
		newWatcher(f, &n, false).run(ctx)
		time.Sleep(2 * slowWait)
	})
	return n
}

func TestTellsIPv4FromIPv6(t *testing.T) {
	const from, to, end = 20 * time.Minute, 40 * time.Minute, 90 * time.Minute
	for _, c := range []struct {
		name string
		net  sixNet
		cuts []cut
		want []fault
	}{
		{"both work", sixNet{}, nil, nil},
		{"IPv6 stops", sixNet{}, []cut{{"six", from, to}}, []fault{noSix}},
		{"IPv4 stops", sixNet{}, []cut{{"four", from, to}}, []fault{noFour}},
		{"IPv4 loses its address", sixNet{}, []cut{{"nofour", from, to}}, []fault{noFour}},
		{"both stop at the line", sixNet{}, []cut{{"line", from, to}}, []fault{onLine}},
		{"IPv4 loses its address and IPv6 stops", sixNet{}, []cut{{"nofour", from, to}, {"six", from, to}}, []fault{atHome}},
		{"there is no IPv6", sixNet{none: true}, nil, nil},
		{"there is no IPv6, and IPv4 stops", sixNet{none: true}, []cut{{"four", from, to}}, []fault{beyond}},
	} {
		t.Run(c.name, func(t *testing.T) {
			n := watchSix(t, c.net, end, c.cuts...)
			var got []fault
			for _, o := range n.outages {
				got = append(got, o.Fault)
				if long := (o.End - o.Start).dur(); (long - (to - from)).Abs() > slowChecks+5*time.Second {
					t.Errorf("%s lasted %s", o.Fault, long)
				}
			}
			if !slices.Equal(got, c.want) {
				t.Errorf("%v, want %v", got, c.want)
			}
			checks := 0
			for _, h := range n.hours {
				checks += h.Six
				if h.OnlySix > 0 {
					t.Error("counted as a connection with only IPv6")
				}
			}
			if c.net.none != (checks == 0) {
				t.Errorf("IPv6 was checked %d times", checks)
			}
		})
	}
}

func TestWatchesConnectionWithOnlyIPv6(t *testing.T) {
	const always = 24 * time.Hour
	rounds := func(n notesSaid) (all, six int) {
		for _, h := range n.hours {
			all, six = all+h.Rounds, six+h.OnlySix
		}
		return all, six
	}
	n := watchSix(t, sixNet{}, 2*time.Hour, cut{"nofour", 0, always})
	if all, six := rounds(n); len(n.outages) > 0 || all < 3500 || six != all || !slices.Equal(n.said, []string{onlySix}) {
		t.Errorf("%d rounds, %d over IPv6: %+v, %q", all, six, n.outages, n.said)
	}
	if n = watchSix(t, sixNet{}, 2*time.Hour, cut{"nofour", 0, always}, cut{"line", time.Hour, 80 * time.Minute}); len(n.outages) != 1 || n.outages[0].Fault != onLine {
		t.Errorf("%+v", n.outages)
	}
	// IPv4 that is slow to come, or comes later, is no trouble.
	for _, late := range []time.Duration{10 * time.Second, 30 * time.Minute} {
		n = watchSix(t, sixNet{}, 2*time.Hour, cut{"nofour", 0, late})
		if all, six := rounds(n); len(n.outages) > 0 || (six > 0) != (late > time.Minute) || six > all/2 {
			t.Errorf("%s: %d rounds, %d over IPv6: %+v", late, all, six, n.outages)
		}
	}
}

func TestBrokenIPv6DoesNotStopSpeedTests(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := sixNet{fakeNet: &fakeNet{start: time.Now(), cuts: []cut{{"six", 0, time.Hour}}}}
		w := newWatcher(f, &notes{}, false)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Minute)
		defer cancel()
		w.woke, w.lastRun = clock(), clock()
		for range 200 {
			w.round(ctx, clock())
			time.Sleep(every)
		}
		if w.slow[2].down == nil || !w.well() {
			t.Errorf("down %v, well %t", w.slow[2].down, w.well())
		}
		time.Sleep(2 * slowWait)
	})
}

func TestWaysOut(t *testing.T) {
	dial := func(own string) func(string, string) (net.Conn, error) {
		return func(network, _ string) (net.Conn, error) {
			a := netip.MustParseAddr(own)
			if network == "udp4" && !a.Is4() || network == "udp6" && !a.Is6() {
				return nil, errors.New("no route")
			}
			return fromAddress{own: net.UDPAddrFromAddrPort(netip.AddrPortFrom(a, 5))}, nil
		}
	}
	for own, want := range map[string][2]bool{
		"192.168.1.5":          {true, false},
		"2606:4700::5":         {false, true},
		"fe80::5%en0":          {false, false}, // a VPN that only catches IPv6
		"fd00::5":              {false, false},
		"2002:c000:204::5":     {false, false},
		"2001:0:53aa:64c::5":   {false, false},
		"2001:4860:4860::8888": {false, true},
	} {
		_, four := wayOut(dial(own))
		_, six := wayOut6(dial(own))
		if got := [2]bool{four, six}; got != want {
			t.Errorf("%s: %v, want %v", own, got, want)
		}
	}
}

type fromAddress struct {
	net.Conn
	own net.Addr
}

func (f fromAddress) LocalAddr() net.Addr { return f.own }
func (fromAddress) Close() error          { return nil }

func TestReadsIPv6Pings(t *testing.T) {
	const id = 0x12345678
	inside := func(kind byte, id uint32) []byte {
		b := append([]byte{kind, 0, 0, 0, 0, 0, 0, 0}, make([]byte, 40)...)
		b[8], b[8+6] = 0x60, 58
		return append(b, request6(id)...)
	}
	answer := request6(id)
	answer[0] = icmp6Reply
	other := slices.Clone(answer)
	binary.BigEndian.PutUint32(other[4:], id+1)
	for _, c := range []struct {
		name    string
		b       []byte
		expired bool
		err     error
	}{
		{"reply", answer, false, nil},
		{"someone else's", other, false, errNotForUs},
		{"our own question", request6(id), false, errNotForUs},
		{"ran out of steps", inside(icmp6Expired, id), true, nil},
		{"unreachable", inside(icmp6Unreachable, id), false, errNoReply},
		{"someone else's ran out", inside(icmp6Expired, id+1), false, errNotForUs},
		{"nothing", nil, false, errNotForUs},
	} {
		if expired, err := parse6(c.b, id); expired != c.expired || err != c.err {
			t.Errorf("%s: %t, %v", c.name, expired, err)
		}
		for n := range c.b {
			parse6(c.b[:n], id) // cut short, it must not crash
		}
	}
}

func TestPingsOverIPv6(t *testing.T) {
	here := netip.MustParseAddr("::1")
	l, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skip("this computer has no IPv6")
	}
	defer l.Close()
	r, err := ping(here, plentySize, pingWait)
	if errors.Is(err, errForbidden) {
		t.Skip(err)
	}
	if err != nil || r.expired || r.from != here || r.rtt <= 0 {
		t.Errorf("%+v, %v", r, err)
	}
	if _, ok := ask(here, true, netip.MustParseAddrPort(l.Addr().String()).Port()); !ok {
		t.Error("no answer")
	}
}

func TestReportOnIPv6(t *testing.T) {
	now := time.Now()
	ago := func(d time.Duration) ms { return at(now.Add(-d)) }
	h := hour{At: ago(2 * time.Hour), Watched: ms(time.Hour.Milliseconds()), Rounds: 1800, Router: 1800, Provider: 1800, Six: 180}
	text := func(r results) string {
		var b strings.Builder
		report(&b, r, 30, now)
		return b.String()
	}
	broken := outage{Start: ago(2 * time.Hour), End: ago(time.Hour), Fault: noSix}
	if s := text(results{Hours: []hour{h}, Outages: []outage{broken}}); !strings.Contains(s, "No outages.") || !strings.Contains(s, "IPv6 failed 1 time while IPv4 worked, for 1 h in total.") {
		t.Error(s)
	}
	if s := text(results{Hours: []hour{h}}); !strings.Contains(s, "IPv6 was checked too") {
		t.Error(s)
	}
	broken.Fault = noFour
	if s := text(results{Hours: []hour{h}, Outages: []outage{broken}}); !strings.Contains(s, "IPv4 only, IPv6 worked") || strings.Contains(s, "No outages") {
		t.Error(s)
	}
	h.Six, h.OnlySix = 0, 1800
	if s := text(results{Hours: []hour{h}}); !strings.Contains(s, "only has IPv6") || strings.Contains(s, "checked too") {
		t.Error(s)
	}
}

// "Start watching" would be wrong advice while a finder is running.
func TestReportKnowsThatAFinderRuns(t *testing.T) {
	dir := t.TempDir()
	say := func() string {
		out, _, code := runGapsFndreport(t, dir, "report")
		if code != 0 {
			t.Fatal(out)
		}
		return out
	}
	if s := say(); !strings.Contains(s, "Start watching with: finder run") {
		t.Error(s)
	}
	unlock, err := lock(filepath.Join(dir, "lock"))
	if err != nil {
		t.Fatal(err)
	}
	if s := say(); !strings.Contains(s, nothingYet) || strings.Contains(s, "Start watching") {
		t.Error(s)
	}
	unlock()
	if s := say(); !strings.Contains(s, "Start watching with: finder run") {
		t.Error(s)
	}
	if _, err := os.Stat(filepath.Join(dir, nowName)); err == nil {
		t.Error("the report wrote something")
	}
}

func TestIPv6AloneIsNoAlertNorLiveOutage(t *testing.T) {
	p := &pairSender{}
	p.going([]*outage{{Start: 1, Fault: noSix}, {Start: 2, Fault: noFour}, nil})
	if len(p.open) != 1 || p.open[0].Fault != unclear || !p.open[0].is(outage{Start: 2, Fault: noFour}) {
		t.Errorf("%+v", p.open)
	}
	a := &alerts{on: true, dir: t.TempDir(), say: t.Logf}
	j := &alerting{journal: &notes{}, alerts: a, w: &watcher{}}
	j.now(hour{}, &outage{Start: 1, End: at(time.Now()), Fault: noSix})
	j.outage(outage{Start: 1, End: at(time.Now()), Fault: noSix})
	if len(a.q.Going)+len(a.q.Ready)+len(a.q.Held) > 0 {
		t.Errorf("%+v", a.q)
	}
	j.outage(outage{Start: 1, End: at(time.Now()), Fault: noFour})
	if len(a.q.Ready) != 1 || !strings.HasPrefix(a.q.Ready[0].tell(time.Now(), false), "IPv4 didn't work") {
		t.Errorf("%+v", a.q)
	}
}
