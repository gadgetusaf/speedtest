package main

import (
	"net/netip"
	"strings"
	"testing"
	"time"
)

func TestTestsTheSpeedAfterAnOutage(t *testing.T) {
	const day = 24 * time.Hour
	after := func(h *home) (n int) {
		for _, r := range h.results().Tests {
			if r.After && !r.Again {
				n++
			}
		}
		return n
	}
	for _, c := range []struct {
		name string
		cuts []cut
		want int
	}{
		{"a long one", []cut{{"line", 30 * time.Hour, 30*time.Hour + 10*time.Minute}}, 1},
		{"a short one", []cut{{"line", 30 * time.Hour, 30*time.Hour + time.Minute}}, 0},
		{"this computer's cable", []cut{{"unplugged", 30 * time.Hour, 30*time.Hour + 10*time.Minute}}, 0},
		{"only name lookups", []cut{{"dns", 30 * time.Hour, 30*time.Hour + 10*time.Minute}}, 0},
		{"a line that breaks every hour", []cut{
			{"line", 30 * time.Hour, 30*time.Hour + 5*time.Minute}, {"line", 31 * time.Hour, 31*time.Hour + 5*time.Minute},
			{"line", 32 * time.Hour, 32*time.Hour + 5*time.Minute}}, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			inHomes(t, func(t *testing.T) {
				h := &home{t: t, perDay: 1, seed: 5, net: &fakeNet{cuts: c.cuts}}
				h.live(2 * day)
				if got := after(h); got != c.want {
					t.Errorf("%d tests after an outage, want %d: %+v", got, c.want, h.results().Tests)
				}
				for _, r := range h.results().Tests {
					if wait := r.At.time().Sub(h.begun) - 30*time.Hour; r.After && (wait < settleFirst || wait > 5*time.Hour) {
						t.Errorf("tested %s after it", wait)
					}
				}
			})
		})
	}
}

func TestSaysHowFastItWasAfterOutages(t *testing.T) {
	tests := make([]speedTest, 6)
	if s := afterText(tests); s != "" {
		t.Error(s)
	}
	tests[2].After = true
	if s := afterText(tests); s != "After outages it tested 1 time, and the speed was never low twice in a row." {
		t.Error(s)
	}
	tests[3] = speedTest{After: true, Again: true, Low: true}
	if s := afterText(tests); !strings.Contains(s, "In 1 of them the speed was under 80% of usual") {
		t.Error(s)
	}
	if s := afterText(tests[:5]); s != "" {
		t.Errorf("too early to tell: %s", s)
	}
}

func TestSpotsASecondRouter(t *testing.T) {
	for _, c := range []struct {
		name, steps, second string
		shared              bool
	}{
		{"one router", "192.168.1.1 203.0.113.1 198.51.100.1", "", false},
		{"two routers", "192.168.1.1 192.168.0.1 203.0.113.1", "192.168.0.1", false},
		{"a shared address", "192.168.1.1 100.64.0.1 203.0.113.1", "", true},
		{"both", "192.168.1.1 192.168.0.1 100.64.0.1", "192.168.0.1", true},
		{"a silent step", "192.168.1.1 - 100.70.0.1", "", true},
		{"private addresses deep in the provider's network", "192.168.1.1 203.0.113.1 10.0.0.1", "", false},
		{"private, but not right after the router", "192.168.1.1 - 10.0.0.1", "", false},
		{"the same router twice", "192.168.1.1 192.168.1.1 203.0.113.1", "", false},
		{"nobody", "- - -", "", false},
	} {
		var steps []netip.Addr
		for _, s := range strings.Fields(c.steps) {
			a, _ := netip.ParseAddr(s)
			steps = append(steps, a)
		}
		second, shared := readSteps(netip.MustParseAddr("192.168.1.1"), steps)
		want, _ := netip.ParseAddr(c.second)
		if second != want || shared != c.shared {
			t.Errorf("%s: %s, %t", c.name, second, shared)
		}
	}
}
