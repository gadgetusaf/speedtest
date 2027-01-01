package main

import (
	"testing"
	"time"
)

func pacer(t *testing.T, most, each int64, now time.Time) *tester {
	x := &tester{dir: t.TempDir(), b: &beside{}, perDay: 4, luck: func() float64 { return 0.5 }, say: func(string, ...any) {}, most: most}
	x.load()
	if each > 0 {
		x.b.past.add(speedTest{At: at(now.Add(-time.Hour)), Down: 1, Up: 1, Data: each})
	}
	return x
}

func TestTheMonthsDataLasts(t *testing.T) {
	// A fast line with the limit from the README: without a pace, it was used up in a week.
	inHomes(t, func(t *testing.T) {
		h := &home{t: t, calm: true, perDay: 4, seed: 3, net: &fakeNet{}, most: 20e9, speed: constant(280, 280)} // 700 MB each
		time.Sleep(31 * 24 * time.Hour)                                                                          // February 1, 2000
		h.live(29 * 24 * time.Hour)
		n := len(h.tests)
		if n < 18 || n > 28 || h.saidAny("used up") {
			t.Errorf("%d tests, said %q", n, h.said)
		}
		for i, a := range h.tests[1:] {
			if gap := a - h.tests[i]; gap > 4*24*time.Hour {
				t.Errorf("%s without a test", gap)
			}
		}
		if last := h.tests[n-1]; last < 24*24*time.Hour {
			t.Errorf("the last after %s", last)
		}
	})
}

func TestPace(t *testing.T) {
	now := time.Date(2026, 6, 1, 0, 0, 0, 0, time.Local)
	for name, c := range map[string]struct {
		most, each int64
		gap        time.Duration
		next       bool
	}{
		"no limit":                {0, 1e9, 6 * time.Hour, false},
		"nothing known yet":       {20e9, 0, 6 * time.Hour, false},
		"more than enough":        {20e9, 50e6, 6 * time.Hour, false},
		"a test a day and a half": {23e9, 1e9, 36 * time.Hour, false}, // 1 used, 2 kept
		"no room for one":         {2e9, 1e9, 6 * time.Hour, true},
	} {
		x := pacer(t, c.most, c.each, now.Add(time.Hour)) // the test was at midnight, in this month
		gap, next := x.pace(now)
		if gap != c.gap || next.IsZero() == c.next {
			t.Errorf("%s: %s, %s", name, gap, next)
		}
	}
	// An outage may still use what was kept.
	x := pacer(t, 2.4e9, 1e9, now.Add(time.Hour))
	if _, ok := x.left(now); !ok {
		t.Error("nothing is kept for a test after an outage")
	}
	x.usual(now)
	if next := x.plan.Next.time(); next.Month() != time.July || next.Day() != 1 {
		t.Errorf("the next is on %s", next)
	}
	// That is no clock set back, but another limit counts at once.
	was := x.plan.Next
	if x.tick(t.Context(), now.Add(time.Minute)); x.plan.Next != was {
		t.Errorf("planned anew for %s", x.plan.Next.time())
	}
	x.most = 100e9
	if x.tick(t.Context(), now.Add(2*time.Minute)); x.plan.Next.time().Sub(now) > time.Hour {
		t.Errorf("with a new limit: %s", x.plan.Next.time())
	}
	x.usual(now)
	if x.tick(t.Context(), now.Add(-2*time.Hour)); x.plan.Next.time().Sub(now) > 0 {
		t.Errorf("the clock was set back: %s", x.plan.Next.time())
	}
}
