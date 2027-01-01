package main

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

var noon = time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

func reason(r *refusal) string {
	if r == nil {
		return ""
	}
	return r.Reason
}

func TestHourlyLimitRefills(t *testing.T) {
	g := newRegistry(Limits{PerHour: 4})
	now := noon
	for i := range 4 {
		if _, r := g.begin("a", now); r != nil {
			t.Fatalf("test %d refused: %v", i, r)
		}
		now = now.Add(idleAfter)
	}
	_, r := g.begin("a", now)
	if reason(r) != "hourly" || r.RetryAfter != 15*60-20 { // one every 15 min, less the 20 s passed
		t.Fatalf("got %+v", r)
	}
	if _, r := g.begin("b", now); r != nil {
		t.Errorf("another visitor was refused: %v", r)
	}
	wait := time.Duration(r.RetryAfter) * time.Second
	if _, r := g.begin("a", now.Add(wait)); r != nil {
		t.Errorf("refused after waiting as told: %v", r)
	}
}

func TestTestsAtOnce(t *testing.T) {
	g := newRegistry(Limits{MaxTests: 5, PerHour: 100})
	for range maxPerClient {
		g.begin("a", noon)
	}
	if _, r := g.begin("a", noon); reason(r) != "client_busy" {
		t.Errorf("one visitor took %d places: %v", maxPerClient+1, r)
	}
	g.begin("b", noon)
	id, _ := g.begin("c", noon)
	if _, r := g.begin("d", noon); reason(r) != "busy" {
		t.Errorf("server took too many: %v", r)
	}

	// Abandoned tests give up their place, but one still transferring doesn't.
	release, _ := g.transfer(g.tests[id])
	later := noon.Add(idleAfter)
	if all, _ := g.active("", later); all != 1 {
		t.Errorf("%d active", all)
	}
	release()
}

func TestTransfersPerTest(t *testing.T) {
	g := newRegistry(Limits{})
	id, _ := g.begin("a", noon)
	var release func()
	for range maxTransfers {
		release, _ = g.transfer(g.tests[id])
	}
	if _, ok := g.transfer(g.tests[id]); ok {
		t.Error("too many transfers allowed")
	}
	release()
	if _, ok := g.transfer(g.tests[id]); !ok {
		t.Error("a finished transfer didn't make room")
	}
}

func TestDailyLimit(t *testing.T) {
	g := newRegistry(Limits{DailyBytes: 1000})
	g.sweep(noon)
	g.sent.Add(600)
	if _, r := g.begin("a", noon); r != nil {
		t.Fatal(r)
	}
	g.received.Add(400)
	if _, r := g.begin("a", noon); reason(r) != "daily" || r.RetryAfter != 12*3600 {
		t.Errorf("got %+v", r)
	}
	if _, r := g.begin("a", noon.Add(12*time.Hour)); r != nil {
		t.Errorf("refused on a new day: %v", r)
	}
}

func TestVisitorsAreForgotten(t *testing.T) {
	g := newRegistry(Limits{PerHour: 30})
	for i := range 30 {
		g.begin("a", noon.Add(time.Duration(i)*time.Nanosecond))
		g.tests = map[string]*speedTest{} // as if finished
	}
	g.sweep(noon.Add(59 * time.Minute))
	if len(g.buckets) != 1 {
		t.Error("forgotten while still limited")
	}
	g.sweep(noon.Add(61 * time.Minute))
	if len(g.buckets) != 0 {
		t.Error("the policy says about an hour at most")
	}
	g.begin("a", noon)
	g.sweep(noon.Add(testLife))
	if len(g.tests) != 0 {
		t.Error("finished test kept")
	}
}

func TestClientKey(t *testing.T) {
	for _, c := range []struct {
		remote, forwarded string
		trust             bool
		want              string
	}{
		{"192.0.2.1:5000", "", false, "192.0.2.1"},
		{"192.0.2.1:5000", "198.51.100.7", false, "192.0.2.1"}, // forged
		{"192.0.2.1:5000", "10.9.9.9, 198.51.100.7", true, "198.51.100.7"},
		{"192.0.2.1:5000", "", true, "192.0.2.1"},
		{"[2001:db8:1:2:3:4:5:6]:5000", "", false, "2001:db8:1:2::/64"},
		{"[::ffff:192.0.2.1]:5000", "", false, "192.0.2.1"},
	} {
		r := &http.Request{RemoteAddr: c.remote, Header: http.Header{}}
		if c.forwarded != "" {
			r.Header.Set("X-Forwarded-For", c.forwarded)
		}
		if got := clientKey(r, c.trust); got != c.want {
			t.Errorf("%s: got %s, want %s", fmt.Sprint(c), got, c.want)
		}
	}
}

func TestCrowded(t *testing.T) {
	g := newRegistry(Limits{})
	now := time.Now()
	begin := func() *speedTest { id, _ := g.begin("x", now); return g.tests[id] }
	down := func(s *speedTest, n int64) { s.sent.Add(n); g.sent.Add(n) }
	up := func(s *speedTest, n int64) { s.received.Add(n); g.received.Add(n) }

	early := begin()
	down(early, 1e9)
	a := begin() // what came before it doesn't matter
	if g.crowded(a) {
		t.Error("crowded before anything moved")
	}
	down(a, 1e8)
	up(a, 1e7)
	if g.crowded(a) || !g.crowded(early) {
		t.Error("a test alone has company, or one that wasn't alone doesn't")
	}
	b := begin()
	down(b, 1e7)
	if g.crowded(a) {
		t.Error("9% counts as crowded")
	}
	down(b, 1e7)
	if !g.crowded(a) {
		t.Error("17% doesn't count as crowded")
	}
	// A little upload matters if ours is little too.
	c, d := begin(), begin()
	down(c, 1e9)
	up(c, 1e6)
	up(d, 1e6)
	if !g.crowded(c) {
		t.Error("shared upload wasn't noticed")
	}
}

// With a known maximum, company only counts if there may not have been room for everyone.
func TestCrowdedNeedsAFullServer(t *testing.T) {
	for _, tc := range []struct {
		name       string
		down, up   float64 // the most, Mbps
		upload     bool    // which way the data goes
		own, other int64   // Mbps
		want       bool
	}{
		{"plenty of room", 1000, 1000, false, 5, 100, false},
		{"just under half", 1000, 1000, false, 5, 490, false},
		{"over half", 1000, 1000, false, 5, 500, true},
		{"only the other way's maximum is known", 0, 1000, false, 5, 100, true},
		{"upload, plenty of room", 10, 1000, true, 5, 100, false},
		{"upload, over half", 1e6, 200, true, 5, 100, true},
		{"full, but alone", 100, 100, false, 90, 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newRegistry(Limits{})
			now := time.Now()
			id, _ := g.begin("a", now)
			s := g.tests[id]
			g.down.most, g.up.most = tc.down*1e6/8, tc.up*1e6/8 // only now, so that nothing else measures
			past := g.measure(nil, now)
			for range 20 {
				now = now.Add(paceEvery)
				own, all := &s.sent, &g.sent
				if tc.upload {
					own, all = &s.received, &g.received
				}
				own.Add(tc.own * 1e6 / 8 / 4)
				all.Add((tc.own + tc.other) * 1e6 / 8 / 4)
				past = g.measure(past, now)
			}
			if got := g.crowded(s); got != tc.want {
				t.Errorf("crowded: %v", got)
			}
			// What came before a test is none of its business.
			id, _ = g.begin("b", now.Add(time.Second))
			late := g.tests[id]
			g.sent.Add(1000)
			g.received.Add(1000)
			if got, want := g.crowded(late), tc.down == 0; got != want {
				t.Errorf("a later test: %v", got)
			}
		})
	}
}

func TestPaceIsWatchedWhileThereAreTests(t *testing.T) {
	c := serve(t, Config{MaxDownload: 8, MaxUpload: 8}, nil)
	test := c.begin()
	crowded := func() bool { _, _, body := c.do("GET", test, nil); return strings.Contains(body, "crowded") }
	c.reg.sent.Add(1000)
	if crowded() {
		t.Error("crowded by a kilobyte")
	}
	c.reg.sent.Add(1e8)
	eventually(t, "a full server is noticed", crowded)
	c.do("DELETE", test, nil)
	eventually(t, "the watch ends with the last test", func() bool {
		c.reg.mu.Lock()
		defer c.reg.mu.Unlock()
		return !c.reg.pacing
	})
}
