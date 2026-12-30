package main

import (
	"net/http"
	"regexp"
	"testing"
	"testing/synctest"
	"time"
)

var srvlimitsRulesNoon = time.Date(2026, 3, 10, 12, 0, 0, 0, time.UTC)

// srvlimitsRulesBegin starts a test that has to be allowed.
func srvlimitsRulesBegin(t *testing.T, g *registry, client string, now time.Time) string {
	t.Helper()
	id, no := g.begin(client, now)
	if no != nil {
		t.Fatalf("test of %q at %s refused: %+v", client, now.Format(time.RFC3339Nano), *no)
	}
	return id
}

// srvlimitsRulesRefused starts a test that has to be refused, in exactly this way.
func srvlimitsRulesRefused(t *testing.T, g *registry, client string, now time.Time, want refusal) {
	t.Helper()
	id, no := g.begin(client, now)
	if no == nil {
		t.Fatalf("test of %q at %s allowed, want %+v", client, now.Format(time.RFC3339Nano), want)
	}
	if *no != want || id != "" {
		t.Fatalf("test of %q at %s: got id %q, %+v; want no id, %+v", client, now.Format(time.RFC3339Nano), id, *no, want)
	}
}

// srvlimitsRulesSpend starts and finishes n tests.
func srvlimitsRulesSpend(t *testing.T, g *registry, client string, n int, now time.Time) {
	t.Helper()
	for range n {
		g.finish(srvlimitsRulesBegin(t, g, client, now))
	}
}

func TestRulesHourlyWaits_srvlimits(t *testing.T) {
	for _, c := range []struct {
		name          string
		perHour, wait int
	}{
		{"the default, 30 an hour", 30, 120},
		{"uneven waits round up", 7, 515},         // 514.3 s
		{"never told to wait 0 seconds", 7200, 1}, // 0.5 s
	} {
		t.Run(c.name, func(t *testing.T) {
			g := newRegistry(Limits{PerHour: c.perHour})
			now := srvlimitsRulesNoon
			srvlimitsRulesSpend(t, g, "a", c.perHour, now)
			srvlimitsRulesRefused(t, g, "a", now, refusal{"hourly", c.wait})
			srvlimitsRulesSpend(t, g, "a", 1, now.Add(time.Duration(c.wait)*time.Second))
		})
	}
}

func TestRulesAllowance_srvlimits(t *testing.T) {
	now := srvlimitsRulesNoon
	t.Run("asking again while refused costs nothing", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 30})
		srvlimitsRulesSpend(t, g, "a", 30, now)
		for i := range 60 {
			srvlimitsRulesRefused(t, g, "a", now.Add(time.Duration(i)*time.Second), refusal{"hourly", 120 - i})
		}
		srvlimitsRulesSpend(t, g, "a", 1, now.Add(2*time.Minute))
	})
	t.Run("a refill gives one test, not a new hour's worth", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 30})
		srvlimitsRulesSpend(t, g, "a", 30, now)
		srvlimitsRulesSpend(t, g, "a", 1, now.Add(2*time.Minute))
		srvlimitsRulesRefused(t, g, "a", now.Add(2*time.Minute), refusal{"hourly", 120})
	})
	t.Run("staying away for days saves up no more than an hour's worth", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 4})
		srvlimitsRulesSpend(t, g, "a", 1, now)
		later := now.Add(72 * time.Hour)
		srvlimitsRulesSpend(t, g, "a", 4, later)
		srvlimitsRulesRefused(t, g, "a", later, refusal{"hourly", 900})
	})
	t.Run("sweeping gives nothing back early", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 4})
		srvlimitsRulesSpend(t, g, "a", 4, now)
		g.sweep(now.Add(10 * time.Minute))
		srvlimitsRulesRefused(t, g, "a", now.Add(10*time.Minute), refusal{"hourly", 300})
	})
	t.Run("refusals for lack of a place use none of it", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1, PerHour: 2})
		other := srvlimitsRulesBegin(t, g, "b", now)
		for range 5 {
			srvlimitsRulesRefused(t, g, "a", now, refusal{"busy", 30})
		}
		g.finish(other)
		srvlimitsRulesSpend(t, g, "a", 2, now)
		srvlimitsRulesRefused(t, g, "a", now, refusal{"hourly", 1800})
	})
}

func TestRulesPlaces_srvlimits(t *testing.T) {
	now := srvlimitsRulesNoon
	t.Run("a visitor with three running is told to wait 30 seconds", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 30})
		for range 3 {
			srvlimitsRulesBegin(t, g, "a", now)
		}
		srvlimitsRulesRefused(t, g, "a", now, refusal{"client_busy", 30})
		srvlimitsRulesBegin(t, g, "b", now)
	})
	t.Run("no hourly limit also lifts the three at once", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 5})
		for range 5 {
			srvlimitsRulesBegin(t, g, "a", now)
		}
		srvlimitsRulesRefused(t, g, "a", now, refusal{"busy", 30})
	})
	t.Run("zeros mean no limit at all", func(t *testing.T) {
		g := newRegistry(Limits{})
		g.sent.Add(1 << 50)
		for range 200 {
			srvlimitsRulesBegin(t, g, "a", now)
		}
	})
	t.Run("finishing frees a place at once", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		id := srvlimitsRulesBegin(t, g, "a", now)
		srvlimitsRulesRefused(t, g, "b", now, refusal{"busy", 30})
		g.finish(id)
		srvlimitsRulesBegin(t, g, "b", now)
	})
	t.Run("a quiet test keeps its place for five seconds", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		srvlimitsRulesBegin(t, g, "a", now)
		srvlimitsRulesRefused(t, g, "b", now.Add(5*time.Second-1), refusal{"busy", 30})
		srvlimitsRulesBegin(t, g, "b", now.Add(5*time.Second))
	})
	t.Run("every request starts the five seconds again", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		id := srvlimitsRulesBegin(t, g, "a", now)
		if g.find(id, now.Add(4*time.Second)) == nil {
			t.Fatal("test not found after 4 s")
		}
		srvlimitsRulesRefused(t, g, "b", now.Add(8*time.Second), refusal{"busy", 30})
		srvlimitsRulesBegin(t, g, "b", now.Add(9*time.Second))
	})
	t.Run("a stuck transfer holds a place for 25 seconds, no longer", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		id := srvlimitsRulesBegin(t, g, "a", now)
		if _, ok := g.transfer(g.tests[id]); !ok {
			t.Fatal("first transfer refused")
		}
		srvlimitsRulesRefused(t, g, "b", now.Add(25*time.Second-1), refusal{"busy", 30})
		srvlimitsRulesBegin(t, g, "b", now.Add(25*time.Second))
	})
}

// When several limits are reached, the one named decides how long to wait.
func TestRulesWhichRefusal_srvlimits(t *testing.T) {
	now := srvlimitsRulesNoon
	// One visitor has three tests running and none left for the hour.
	setup := func(t *testing.T, maxTests int) (*registry, []string) {
		g := newRegistry(Limits{MaxTests: maxTests, PerHour: 3, DailyBytes: 100})
		var ids []string
		for range 3 {
			ids = append(ids, srvlimitsRulesBegin(t, g, "a", now))
		}
		return g, ids
	}
	t.Run("a full server comes before one's own tests", func(t *testing.T) {
		g, _ := setup(t, 3)
		srvlimitsRulesRefused(t, g, "a", now, refusal{"busy", 30})
	})
	t.Run("one's own tests come before the hour", func(t *testing.T) {
		g, _ := setup(t, 4)
		srvlimitsRulesRefused(t, g, "a", now, refusal{"client_busy", 30})
	})
	t.Run("the day comes before everything", func(t *testing.T) {
		g, _ := setup(t, 3)
		g.sent.Add(100)
		srvlimitsRulesRefused(t, g, "a", now, refusal{"daily", 12 * 3600})
	})
	t.Run("the hour when nothing else is in the way", func(t *testing.T) {
		g, ids := setup(t, 3)
		g.finish(ids[0])
		srvlimitsRulesRefused(t, g, "a", now, refusal{"hourly", 1200})
	})
	t.Run("each is counted under its own name", func(t *testing.T) {
		g, ids := setup(t, 4)
		srvlimitsRulesRefused(t, g, "a", now, refusal{"client_busy", 30})
		g.finish(ids[0])
		srvlimitsRulesRefused(t, g, "a", now, refusal{"hourly", 1200})
		srvlimitsRulesRefused(t, g, "a", now, refusal{"hourly", 1200})
		for range 2 {
			srvlimitsRulesBegin(t, g, "b", now)
		}
		for range 3 {
			srvlimitsRulesRefused(t, g, "c", now, refusal{"busy", 30})
		}
		g.sent.Add(100)
		for range 4 {
			srvlimitsRulesRefused(t, g, "c", now, refusal{"daily", 12 * 3600})
		}
		for reason, want := range map[string]int64{"client_busy": 1, "hourly": 2, "busy": 3, "daily": 4} {
			if got := g.refused[reason]; got != want {
				t.Errorf("%s: counted %d, want %d", reason, got, want)
			}
		}
		if got := g.started.Load(); got != 5 {
			t.Errorf("%d tests counted as started, want 5: refused ones never started", got)
		}
	})
}

func TestRulesDailyLimit_srvlimits(t *testing.T) {
	midnight := time.Date(2026, 3, 11, 0, 0, 0, 0, time.UTC)
	t.Run("one byte below the limit is below it", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000})
		g.sent.Add(500)
		g.received.Add(499)
		srvlimitsRulesBegin(t, g, "a", srvlimitsRulesNoon)
		g.received.Add(1)
		srvlimitsRulesRefused(t, g, "a", srvlimitsRulesNoon, refusal{"daily", 12 * 3600})
	})
	for _, c := range []struct {
		name string
		left time.Duration
		wait int
	}{
		{"part of a second is rounded up", 1500 * time.Millisecond, 2},
		{"just before midnight it is still a second", time.Nanosecond, 1},
		{"at midnight sharp a full day is left", 24 * time.Hour, 86400},
	} {
		t.Run(c.name, func(t *testing.T) {
			g := newRegistry(Limits{DailyBytes: 1000})
			g.sent.Add(1000)
			srvlimitsRulesRefused(t, g, "a", midnight.Add(-c.left), refusal{"daily", c.wait})
		})
	}
	t.Run("the day is UTC whatever the server's own clock shows", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000})
		zone := time.FixedZone("UTC+5:30", 5*3600+1800)
		evening := time.Date(2026, 3, 10, 23, 30, 0, 0, zone) // 18:00 UTC
		g.today(evening)
		g.sent.Add(1000)
		srvlimitsRulesRefused(t, g, "a", evening, refusal{"daily", 6 * 3600})
		srvlimitsRulesRefused(t, g, "a", evening.Add(time.Hour), refusal{"daily", 5 * 3600}) // already tomorrow there
		srvlimitsRulesBegin(t, g, "a", evening.Add(6*time.Hour))
	})
	t.Run("a new day has the whole limit again, and no more", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000})
		g.today(srvlimitsRulesNoon)
		g.sent.Add(1700)
		g.sweep(midnight)
		g.sent.Add(999)
		srvlimitsRulesBegin(t, g, "a", midnight.Add(time.Hour))
		g.sent.Add(1)
		srvlimitsRulesRefused(t, g, "a", midnight.Add(time.Hour), refusal{"daily", 23 * 3600})
	})
	t.Run("the minute's sweep starts the day without any visitor", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000})
		g.sweep(srvlimitsRulesNoon)
		g.sent.Add(300)
		g.sweep(midnight)
		g.sent.Add(40)
		if got := g.today(midnight.Add(time.Hour)); got != 40 {
			t.Errorf("%d bytes today, want the 40 since midnight", got)
		}
	})
	t.Run("a test started just after midnight counts for the new day", func(t *testing.T) {
		g := newRegistry(Limits{})
		g.sweep(midnight.Add(-10 * time.Second))
		srvlimitsRulesBegin(t, g, "a", midnight.Add(10*time.Second))
		g.sweep(midnight.Add(50 * time.Second))
		if got := g.totals(midnight.Add(50 * time.Second)).startedToday; got != 1 {
			t.Errorf("%d tests started today, want 1", got)
		}
	})
}

func TestRulesRunningTest_srvlimits(t *testing.T) {
	now := srvlimitsRulesNoon
	t.Run("limits reached halfway don't stop it", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1, PerHour: 1, DailyBytes: 10})
		id := srvlimitsRulesBegin(t, g, "a", now)
		g.sent.Add(1000)
		if g.find(id, now.Add(4*time.Second)) == nil {
			t.Error("stopped by a limit that applies only to new tests")
		}
	})
	t.Run("it is over after 90 seconds even if busy", func(t *testing.T) {
		g := newRegistry(Limits{})
		id := srvlimitsRulesBegin(t, g, "a", now)
		test := g.tests[id]
		if got := g.find(id, now.Add(90*time.Second-1)); got != test {
			t.Errorf("just before 90 s: got %p, want this test, %p", got, test)
		}
		if g.find(id, now.Add(90*time.Second)) != nil {
			t.Error("still going at 90 s")
		}
	})
	t.Run("a quiet one waits for a place, then goes on", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		quiet := srvlimitsRulesBegin(t, g, "a", now)
		later := now.Add(5 * time.Second)
		other := srvlimitsRulesBegin(t, g, "b", later)
		if g.find(quiet, later) != nil {
			t.Error("went on though its place was taken")
		}
		g.finish(other)
		if g.find(quiet, later) == nil {
			t.Error("refused though there is room again")
		}
		srvlimitsRulesRefused(t, g, "b", later, refusal{"busy", 30}) // it has its place back
	})
	t.Run("ids can't be guessed or mixed up", func(t *testing.T) {
		g := newRegistry(Limits{})
		a, b := srvlimitsRulesBegin(t, g, "a", now), srvlimitsRulesBegin(t, g, "a", now)
		for _, id := range []string{a, b} {
			if !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(id) {
				t.Errorf("id %q isn't 128 bits in hex", id)
			}
		}
		if a == b {
			t.Errorf("two tests got the id %q", a)
		}
		for _, id := range []string{"", a[:31], a + "0"} {
			if g.find(id, now) != nil {
				t.Errorf("found a test for %q", id)
			}
		}
	})
	t.Run("only one that uploaded, and only once, counts as completed", func(t *testing.T) {
		g := newRegistry(Limits{})
		stopped, whole := srvlimitsRulesBegin(t, g, "a", now), srvlimitsRulesBegin(t, g, "a", now)
		g.tests[stopped].sent.Add(1e9) // left during the download
		g.tests[whole].received.Add(1)
		for _, step := range []struct {
			id   string
			want int64
		}{{"unknown", 0}, {stopped, 0}, {whole, 1}, {whole, 1}} {
			g.finish(step.id)
			if got := g.completed.Load(); got != step.want {
				t.Errorf("after finishing %q: %d completed, want %d", step.id, got, step.want)
			}
		}
		if g.find(whole, now) != nil {
			t.Error("a finished test can go on")
		}
	})
}

func TestRulesTransfers_srvlimits(t *testing.T) {
	t.Run("no more at once than allowed in each test", func(t *testing.T) {
		g := newRegistry(Limits{})
		a := g.tests[srvlimitsRulesBegin(t, g, "a", srvlimitsRulesNoon)]
		b := g.tests[srvlimitsRulesBegin(t, g, "a", srvlimitsRulesNoon)]
		for i := 1; i <= maxTransfers+2; i++ {
			release, ok := g.transfer(a)
			if want := i <= maxTransfers; ok != want || (release != nil) != want {
				t.Errorf("transfer %d: allowed %v, with release %v; want %v", i, ok, release != nil, want)
			}
		}
		if _, ok := g.transfer(b); !ok {
			t.Error("another test's transfers were counted too")
		}
	})
	t.Run("the five seconds start when the last one ends", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			g := newRegistry(Limits{MaxTests: 1})
			test := g.tests[srvlimitsRulesBegin(t, g, "a", time.Now())]
			first, _ := g.transfer(test)
			last, _ := g.transfer(test)
			time.Sleep(10 * time.Second)
			first()
			time.Sleep(10 * time.Second)
			srvlimitsRulesRefused(t, g, "b", time.Now(), refusal{"busy", 30})
			last()
			time.Sleep(5*time.Second - 1)
			srvlimitsRulesRefused(t, g, "b", time.Now(), refusal{"busy", 30})
			time.Sleep(1)
			srvlimitsRulesBegin(t, g, "b", time.Now())
		})
	})
}

// The privacy policy promises when addresses are gone.
func TestRulesForgetting_srvlimits(t *testing.T) {
	now := srvlimitsRulesNoon
	t.Run("without an hourly limit, once the test is over", func(t *testing.T) {
		g := newRegistry(Limits{})
		srvlimitsRulesBegin(t, g, "a", now)
		if len(g.buckets) != 0 {
			t.Errorf("addresses kept for a limit that is off: %v", g.buckets)
		}
		g.sweep(now.Add(90*time.Second - 1))
		if len(g.tests) != 1 {
			t.Error("a test that may still run was forgotten")
		}
		g.sweep(now.Add(90 * time.Second))
		if len(g.tests) != 0 {
			t.Error("a test that is over was kept")
		}
	})
	t.Run("each visitor by their own use", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 30})
		srvlimitsRulesSpend(t, g, "once", 1, now)
		srvlimitsRulesSpend(t, g, "often", 10, now)
		g.sweep(now.Add(3 * time.Minute)) // one test comes back every 2 minutes
		_, once := g.buckets["once"]
		_, often := g.buckets["often"]
		if once || !often {
			t.Errorf("after 3 min: visitor of 1 test kept %v, of 10 tests kept %v; want false, true", once, often)
		}
	})
	t.Run("those who moved their history, too", func(t *testing.T) {
		g := newRegistry(Limits{})
		for range movesPerHour {
			g.moves.allow("a", now)
		}
		g.sweep(now.Add(59 * time.Minute))
		if len(g.moves.buckets) != 1 {
			t.Error("forgotten while still limited")
		}
		g.sweep(now.Add(61 * time.Minute))
		if len(g.moves.buckets) != 0 {
			t.Error("kept for over an hour")
		}
	})
}

func TestRulesCrowded_srvlimits(t *testing.T) {
	for _, c := range []struct {
		name       string
		up         bool
		own, other int64
		want       bool
	}{
		{"download, others just under a tenth", false, 901, 99, false},
		{"download, others just over a tenth", false, 899, 101, true},
		{"upload, others just over a tenth", true, 899, 101, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			g := newRegistry(Limits{})
			g.sent.Add(1e12) // before it began, so of no interest
			g.received.Add(1e12)
			test := g.tests[srvlimitsRulesBegin(t, g, "a", srvlimitsRulesNoon)]
			own, all := &test.sent, &g.sent
			if c.up {
				own, all = &test.received, &g.received
			}
			own.Add(c.own)
			all.Add(c.own + c.other)
			if got := g.crowded(test); got != c.want {
				t.Errorf("own %d, others %d: crowded %v, want %v", c.own, c.other, got, c.want)
			}
		})
	}
}

func TestRulesClientKey_srvlimits(t *testing.T) {
	for _, c := range []struct {
		name, remote string
		forwarded    []string
		want         string
	}{
		{"the last of several headers", "10.0.0.1:1", []string{"203.0.113.9", "203.0.113.8, 198.51.100.7"}, "198.51.100.7"},
		{"a home's IPv6 network, from the proxy", "10.0.0.1:1", []string{"2001:db8:1:2:ffff::9"}, "2001:db8:1:2::/64"},
		{"IPv6 in brackets, without a port", "10.0.0.1:1", []string{"[2001:db8:1:2:ffff::9]"}, "2001:db8:1:2::/64"},
		{"IPv6 in brackets, with a port", "10.0.0.1:1", []string{"[2001:db8:1:2:ffff::9]:443"}, "2001:db8:1:2::/64"},
		{"IPv4 written as IPv6, from the proxy", "10.0.0.1:1", []string{"::ffff:198.51.100.7"}, "198.51.100.7"},
		{"a network card's name is left out", "[fe80::1%eth0]:5000", nil, "fe80::/64"},
		{"an address without a port", "192.0.2.1", nil, "192.0.2.1"},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := &http.Request{RemoteAddr: c.remote, Header: http.Header{}}
			for _, v := range c.forwarded {
				r.Header.Add("X-Forwarded-For", v)
			}
			if got := clientKey(r, true); got != c.want {
				t.Errorf("from %s, forwarded for %q: got %q, want %q", c.remote, c.forwarded, got, c.want)
			}
		})
	}
}
