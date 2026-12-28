package main

import (
	"fmt"
	"net/http"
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
