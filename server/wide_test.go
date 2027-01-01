package main

import (
	"fmt"
	"testing"
	"time"
)

func TestWideIPv6(t *testing.T) {
	noon := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	network := func(i int) string { return fmt.Sprintf("2001:db8:1:%x::/64", i) }
	run := func(g *registry, client string, now time.Time, bytes int64) string {
		id, no := g.begin(client, now)
		if no != nil {
			return no.Reason
		}
		g.countSent(g.tests[id], bytes)
		g.finish(id)
		return ""
	}
	t.Run("at once", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 10, PerHour: 30})
		for i := range maxPerWide + 1 {
			_, no := g.begin(network(i), noon)
			if (no != nil) != (i == maxPerWide) || no != nil && no.Reason != "client_busy" {
				t.Errorf("test %d: %+v", i+1, no)
			}
		}
		if _, no := g.begin("2001:db8:2:1::/64", noon); no != nil {
			t.Errorf("someone else: %+v", no)
		}
	})
	t.Run("an hour", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 2})
		for i := range 2 * widePerHour {
			if got := run(g, network(i), noon, 1); got != "" {
				t.Fatalf("test %d: %q", i+1, got)
			}
		}
		_, no := g.begin(network(99), noon)
		if no == nil || no.Reason != "hourly" || no.RetryAfter != 450 {
			t.Fatalf("got %+v, want hourly and 450 s", no)
		}
		if len(g.buckets) != 2*widePerHour {
			t.Error("the refusal cost something")
		}
		if got := run(g, network(99), noon.Add(450*time.Second), 1); got != "" {
			t.Errorf("after waiting as told: %q", got)
		}
		if g.sweep(noon.Add(3 * time.Hour)); len(g.wide) != 0 {
			t.Error("the /48 is never forgotten")
		}
	})
	t.Run("a day's data", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000, VisitorBytes: 250})
		run(g, network(1), noon, 250)
		if got := run(g, network(2), noon, 1); got != "client_daily" {
			t.Errorf("the same /48: %q", got)
		}
		if got := run(g, "2001:db8:2:1::/64", noon, 1); got != "" {
			t.Errorf("another /48: %q", got)
		}
	})
	t.Run("only public IPv6", func(t *testing.T) {
		for client, want := range map[string]string{network(1): "2001:db8:1::/48", "203.0.113.7": "", "fd00:1:2:3::/64": "", "fe80::/64": "", "unknown": "", "": ""} {
			if got := wideOf(client); got != want {
				t.Errorf("%q: %q, want %q", client, got, want)
			}
		}
	})
}

// One person's /48 mustn't take every place of the other tools either.
func TestWideIPv6ElsewhereToo(t *testing.T) {
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	const other = "2001:db8:2:1::/64"
	network := func(i int) string { return fmt.Sprintf("2001:db8:1:%x::/64", i) }
	// most is how many of these one /48 gets, with a few from each of its networks.
	most := func(each int, open func(client string) bool) (n int) {
		for i := range 300 {
			if open(network(i / each)) {
				n++
			}
		}
		return n
	}
	t.Run("monitors", func(t *testing.T) {
		g := newRegistry(Limits{})
		var ends []func()
		open := func(c string) bool {
			end, ok := g.openMonitor(c)
			if ok {
				ends = append(ends, end)
			}
			return ok
		}
		if n := most(monitorsEach, open); n != wideTimes*monitorsEach || !open(other) || !open("203.0.113.7") {
			t.Errorf("%d for one /48", n)
		}
		for _, end := range ends {
			end()
		}
		if len(g.monitorsBy)+len(g.monitorsNear) != 0 {
			t.Error("addresses are kept")
		}
	})
	t.Run("help", func(t *testing.T) {
		v := newHelpers()
		open := func(c string) bool { _, ok := v.open(c); return ok }
		if n := most(helpConnsTo, open); n != wideTimes*helpConnsTo || !open(other) {
			t.Errorf("%d connections for one /48", n)
		}
		rooms := 0
		join := func(c string) bool {
			rooms++
			m, _ := v.join(fmt.Sprintf("%032x", rooms), c, helperSide, "s", newHelpLine(nil), now)
			return m != nil
		}
		if n := most(maxHelpsEach, join); n != wideTimes*maxHelpsEach || !join(other) {
			t.Errorf("%d rooms for one /48", n)
		}
	})
	t.Run("moves", func(t *testing.T) {
		v := newMovers()
		rooms := 0
		enter := func(c string) bool {
			rooms++
			m, _, _ := v.enter(fmt.Sprintf("%032x", rooms), c, now)
			return m != nil
		}
		if n := most(maxMovesEach, enter); n != wideTimes*maxMovesEach || !enter(other) {
			t.Errorf("%d rooms for one /48", n)
		}
		v = newMovers()
		if n := most(movesPerHour, func(c string) bool { return v.allow(c, now) == 0 }); n != widePerHour*movesPerHour || v.allow(other, now) != 0 {
			t.Errorf("%d tries an hour for one /48", n)
		}
		if v.sweep(now.Add(2 * time.Hour)); len(v.buckets)+len(v.wide) != 0 {
			t.Error("addresses are kept")
		}
	})
	t.Run("links", func(t *testing.T) {
		l, err := openLinks(t.TempDir(), 7)
		if err != nil {
			t.Fatal(err)
		}
		if n := most(linksPerHour, func(c string) bool { return l.allowed(c, now) }); n != widePerHour*linksPerHour || !l.allowed(other, now) {
			t.Errorf("%d an hour for one /48", n)
		}
		kept := map[string]link{}
		for i := range wideTimes * linksHeld {
			code := fmt.Sprint("link", i)
			kept[code], l.held[code], l.near[code] = link{}, network(i), "near"
		}
		l.all = kept
		if !l.enough("new", "near") || l.enough("new", "far") || l.enough("new", "") {
			t.Error("the links that one /48 may have")
		}
	})
}
