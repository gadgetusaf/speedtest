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
