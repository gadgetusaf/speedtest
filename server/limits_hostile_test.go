package main

import (
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

var srvlimitsHostileNoon = time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

func srvlimitsHostileRand(seed uint64) *rand.Rand { return rand.New(rand.NewPCG(seed, 2026)) }

// srvlimitsHostileStart starts a test that must be allowed.
func srvlimitsHostileStart(t *testing.T, g *registry, client string, now time.Time) string {
	t.Helper()
	id, no := g.begin(client, now)
	if no != nil {
		t.Fatalf("%q at %v: refused: %+v", client, now, *no)
	}
	return id
}

// srvlimitsHostileRefused checks the whole answer to a test that mustn't start.
func srvlimitsHostileRefused(t *testing.T, g *registry, client string, now time.Time, want refusal) {
	t.Helper()
	id, no := g.begin(client, now)
	if no == nil {
		t.Errorf("%q at %v: allowed, want %+v", client, now, want)
	} else if *no != want || id != "" {
		t.Errorf("%q at %v: got %+v with ID %q, want %+v", client, now, *no, id, want)
	}
}

func srvlimitsHostileKey(remote string, trust bool, forwarded ...string) string {
	r := &http.Request{RemoteAddr: remote, Header: http.Header{}}
	for _, f := range forwarded {
		r.Header.Add("X-Forwarded-For", f)
	}
	return clientKey(r, trust)
}

func TestHostile_srvlimitsClientKey(t *testing.T) {
	const proxy = "10.0.0.1:4000"
	for _, c := range []struct {
		name, remote string
		trust        bool
		forwarded    []string
		want         string
	}{
		{"a forged header line before the proxy's", proxy, true, []string{"203.0.113.9", "198.51.100.7"}, "198.51.100.7"},
		{"tabs and spaces around the address", proxy, true, []string{"203.0.113.9,\t 198.51.100.7 \t"}, "198.51.100.7"},
		{"IPv4 written as hex in IPv6", proxy, true, []string{"::FFFF:C633:6407"}, "198.51.100.7"},
		{"IPv6 in capitals with every zero", proxy, true, []string{"2001:0DB8:0001:0002:0000:0000:0000:0001"}, "2001:db8:1:2::/64"},
		{"an IPv6 zone", "[fe80::1%en0]:4000", false, nil, "fe80::/64"},
		{"an IPv6 address that ends like someone's IPv4", proxy, true, []string{"::198.51.100.7"}, "::/64"},
		{"no port", "192.0.2.1", false, nil, "192.0.2.1"},
		{"a megabyte of forged addresses, not trusted", "192.0.2.1:4000", false, []string{strings.Repeat("203.0.113.9,", 90000)}, "192.0.2.1"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := srvlimitsHostileKey(c.remote, c.trust, c.forwarded...); got != c.want {
				t.Errorf("got %.80q, want %q", got, c.want)
			}
		})
	}

	t.Run("an empty last entry doesn't make the forged one count", func(t *testing.T) {
		for _, f := range []string{"203.0.113.9,", "203.0.113.9, ", "203.0.113.9,,"} {
			if got := srvlimitsHostileKey(proxy, true, f); strings.Contains(got, "203.0.113.9") {
				t.Errorf("%q: got %q, which the visitor chose", f, got)
			}
		}
	})

	t.Run("an address with a port is still one visitor", func(t *testing.T) {
		for _, c := range [][2]string{{"198.51.100.7:50001", "198.51.100.7"}, {"[2001:db8:1:2::5]:50001", "2001:db8:1:2::/64"}} {
			if got := srvlimitsHostileKey(proxy, true, c[0]); got != c[1] {
				t.Errorf("%q: got %q, want %q", c[0], got, c[1])
			}
		}
	})

	t.Run("any address in a home's /64 is one visitor and the next /64 another", func(t *testing.T) {
		r := srvlimitsHostileRand(1)
		for range 2000 {
			// 2000::/3, where all public addresses are.
			a, b, c, d := 0x2000|r.IntN(0x2000), r.IntN(1<<16), r.IntN(1<<16), r.IntN(1<<16)
			host := func(last int) string {
				return fmt.Sprintf("%x:%x:%x:%x:%x:%x:%x:%x", a, b, c, last, r.IntN(1<<16), r.IntN(1<<16), r.IntN(1<<16), r.IntN(1<<16))
			}
			one, two, next := host(d), host(d), host(d^1)
			key := srvlimitsHostileKey(proxy, true, one)
			if got := srvlimitsHostileKey("["+two+"]:9", false); got != key {
				t.Fatalf("%s has key %q, but %s in the same /64 has %q", one, key, two, got)
			}
			if got := srvlimitsHostileKey(proxy, true, next); got == key {
				t.Fatalf("%s and %s share key %q", one, next, key)
			}
		}
	})

	t.Run("an IPv4 address is itself however it arrives", func(t *testing.T) {
		r := srvlimitsHostileRand(2)
		for range 2000 {
			ip := fmt.Sprintf("%d.%d.%d.%d", r.IntN(256), r.IntN(256), r.IntN(256), r.IntN(256))
			for _, got := range []string{srvlimitsHostileKey(ip+":80", false), srvlimitsHostileKey(proxy, true, ip), srvlimitsHostileKey(proxy, true, "::ffff:"+ip)} {
				if got != ip {
					t.Fatalf("%s: got key %q", ip, got)
				}
			}
		}
	})
}

// Through the real handler: changing the header mustn't buy more tests.
func TestHostile_srvlimitsForgedHeaders(t *testing.T) {
	for _, c := range []struct {
		name  string
		trust bool
		value string // %d changes each time
	}{
		{"new header each time, without a proxy", false, "203.0.113.%d"},
		{"new first entry each time, behind a proxy", true, "203.0.113.%d, 198.51.100.7"},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := serve(t, Config{Limits: Limits{PerHour: 30}, TrustProxy: c.trust}, nil)
			for i := range maxPerClient + 1 {
				header := fmt.Sprintf(c.value, i)
				status, h, body := s.do("POST", "/api/test", nil, "X-Forwarded-For", header)
				if i < maxPerClient {
					if status != http.StatusCreated {
						t.Fatalf("%q: got %d %s", header, status, body)
					}
				} else if status != http.StatusTooManyRequests || h.Get("Retry-After") != "30" || body != `{"reason":"client_busy","retryAfter":30}`+"\n" {
					t.Errorf("%q: got %d, Retry-After %q, %s", header, status, h.Get("Retry-After"), body)
				}
			}
		})
	}
}

func TestHostile_srvlimitsStrangeLimits(t *testing.T) {
	// A mistyped setting mustn't shut everybody out.
	for name, l := range map[string]Limits{
		"negative tests at once": {MaxTests: -1},
		"negative tests an hour": {PerHour: -30},
		"negative daily data":    {DailyBytes: math.MinInt64},
	} {
		t.Run(name, func(t *testing.T) {
			g := newRegistry(l)
			g.sent.Add(1e12)
			for range 50 {
				srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
			}
		})
	}

	t.Run("the largest limits still allow only a few at once each", func(t *testing.T) {
		g := newRegistry(Limits{math.MaxInt, math.MaxInt, math.MaxInt64, math.MaxInt64})
		g.sent.Add(1e18)
		for range maxPerClient {
			srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		}
		srvlimitsHostileRefused(t, g, "a", srvlimitsHostileNoon, refusal{"client_busy", 30})
	})

	t.Run("one test an hour means a full hour's wait", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 1})
		srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		srvlimitsHostileRefused(t, g, "a", srvlimitsHostileNoon, refusal{"hourly", 3600})
		srvlimitsHostileRefused(t, g, "a", srvlimitsHostileNoon.Add(time.Hour-time.Second), refusal{"hourly", 1})
		srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon.Add(time.Hour))
	})

	t.Run("one byte short of the daily limit", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000})
		g.received.Add(999)
		srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		g.sent.Add(1)
		srvlimitsHostileRefused(t, g, "a", srvlimitsHostileNoon, refusal{"daily", 12 * 3600})
	})
}

func TestHostile_srvlimitsStrangeClients(t *testing.T) {
	t.Run("names that look alike have their own allowance", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 1})
		names := []string{"", " ", "a", "A", "a ", "a\x00", "\xff", "\ufffd", "\u00e9", "e\u0301", "192.0.2.1", "192.0.2.10", strings.Repeat("a", 1<<20)}
		for _, n := range names {
			if _, no := g.begin(n, srvlimitsHostileNoon); no != nil {
				t.Errorf("%.20q was refused for another's test: %+v", n, *no)
			}
		}
		for _, n := range names {
			if _, no := g.begin(n, srvlimitsHostileNoon); no == nil || no.Reason != "hourly" {
				t.Errorf("%.20q: second test in the hour: got %+v", n, no)
			}
		}
	})
}

func TestHostile_srvlimitsTestIDs(t *testing.T) {
	t.Run("damaged IDs find and end nothing", func(t *testing.T) {
		g := newRegistry(Limits{})
		id := srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		g.tests[id].received.Add(1)
		wide := strings.Map(func(r rune) rune { // full-width digits and letters
			return r + 0xfee0
		}, id)
		// The leading "x" keeps the capitals different even if the ID is all digits.
		for _, bad := range []string{"", " ", id[:31], id[1:], id + "0", id + id, id + " ", id + "\x00", "../" + id, "x" + strings.ToUpper(id), wide, "*", "%", strings.Repeat("0", 1<<20)} {
			if g.find(bad, srvlimitsHostileNoon) != nil {
				t.Errorf("%.80q found a test", bad)
			}
			g.finish(bad)
			if len(g.tests) != 1 || g.completed.Load() != 0 {
				t.Fatalf("%.80q ended a test", bad)
			}
		}
		if g.find(id, srvlimitsHostileNoon) != g.tests[id] {
			t.Error("the real ID no longer works")
		}
	})

	t.Run("IDs are 128 random bits and never repeat", func(t *testing.T) {
		g := newRegistry(Limits{})
		valid := regexp.MustCompile(`^[0-9a-f]{32}$`)
		var seen [32]map[byte]bool
		for i := range seen {
			seen[i] = map[byte]bool{}
		}
		for i := range 600 {
			id := srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
			if !valid.MatchString(id) {
				t.Fatalf("bad ID %q", id)
			}
			if len(g.tests) != i+1 {
				t.Fatalf("ID %q was given out twice", id)
			}
			for j := range seen {
				seen[j][id[j]] = true
			}
		}
		for j, s := range seen {
			if len(s) != 16 { // chance of a miss: under 1 in 10^13
				t.Errorf("digit %d takes only %d of 16 values, so IDs can be guessed", j, len(s))
			}
		}
	})
}

func TestHostile_srvlimitsRefusedVisitors(t *testing.T) {
	t.Run("asking again while refused costs nothing", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1, PerHour: 2})
		id := srvlimitsHostileStart(t, g, "b", srvlimitsHostileNoon)
		for range 100 {
			srvlimitsHostileRefused(t, g, "a", srvlimitsHostileNoon, refusal{"busy", 30})
		}
		for range 2 {
			g.finish(id)
			id = srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		}
		g.finish(id)
		for range 100 {
			srvlimitsHostileRefused(t, g, "a", srvlimitsHostileNoon, refusal{"hourly", 1800})
		}
		srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon.Add(30*time.Minute))
	})

	t.Run("a flood of refused addresses isn't remembered", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1, PerHour: 30, DailyBytes: 1000})
		srvlimitsHostileStart(t, g, "first", srvlimitsHostileNoon)
		for i := range 1000 {
			if i == 500 {
				g.sent.Add(1000)
			}
			g.begin(fmt.Sprint("visitor ", i), srvlimitsHostileNoon)
		}
		if len(g.buckets) != 1 || len(g.tests) != 1 {
			t.Errorf("kept %d buckets and %d tests, want the first visitor's only", len(g.buckets), len(g.tests))
		}
		if g.refused["busy"] != 500 || g.refused["daily"] != 500 || g.started.Load() != 1 {
			t.Errorf("counted %v refused and %d started, want 500 busy, 500 daily and 1", g.refused, g.started.Load())
		}
	})

	t.Run("without an hourly limit no address outlives its test", func(t *testing.T) {
		g := newRegistry(Limits{})
		id := srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		g.finish(id)
		if len(g.buckets) != 0 || len(g.tests) != 0 {
			t.Errorf("kept buckets %v and tests %v", g.buckets, g.tests)
		}
	})
}

func TestHostile_srvlimitsHourlyInvariants(t *testing.T) {
	t.Run("waiting as told is enough, and no longer than needed", func(t *testing.T) {
		r := srvlimitsHostileRand(3)
		for range 100 {
			perHour := 1 + r.IntN(500)
			now := srvlimitsHostileNoon.Add(time.Duration(r.Int64N(int64(time.Hour))))
			g := newRegistry(Limits{PerHour: perHour})
			var no *refusal
			for no == nil {
				var id string
				if id, no = g.begin("a", now); no == nil {
					g.finish(id)
					now = now.Add(time.Duration(r.Int64N(int64(time.Hour) / int64(perHour))))
				}
			}
			if no.Reason != "hourly" || no.RetryAfter < 1 || no.RetryAfter > (3600+perHour-1)/perHour {
				t.Fatalf("%d an hour: got %+v", perHour, *no)
			}
			wait := time.Duration(no.RetryAfter) * time.Second
			// 10 ms allows for the tolerance for rounding.
			if _, early := g.begin("a", now.Add(wait-time.Second-10*time.Millisecond)); early == nil && no.RetryAfter > 1 {
				t.Fatalf("%d an hour: told to wait %v, but a second less was enough", perHour, wait)
			}
			if _, again := g.begin("a", now.Add(wait)); again != nil {
				t.Fatalf("%d an hour: refused after waiting %v as told: %+v", perHour, wait, *again)
			}
		}
	})

	t.Run("no hour ever holds more than the allowance and its refill", func(t *testing.T) {
		r := srvlimitsHostileRand(4)
		for range 50 {
			perHour := 1 + r.IntN(40)
			g, now := newRegistry(Limits{PerHour: perHour}), srvlimitsHostileNoon
			var allowed []time.Time
			for range 1000 {
				// Bursts, with long and short breaks between them.
				if r.IntN(10) == 0 {
					now = now.Add(time.Duration(r.Int64N(int64(2 * time.Hour))))
				} else {
					now = now.Add(time.Duration(r.Int64N(int64(time.Minute))))
				}
				if id, no := g.begin("a", now); no == nil {
					g.finish(id)
					allowed = append(allowed, now)
				}
			}
			for i := range allowed {
				if j := i + 2*perHour; j < len(allowed) && allowed[j].Sub(allowed[i]) < time.Hour-time.Second {
					t.Fatalf("%d an hour: %d tests in %v", perHour, 2*perHour+1, allowed[j].Sub(allowed[i]))
				}
			}
			if len(allowed) <= perHour {
				t.Fatalf("%d an hour: only %d tests allowed in many hours", perHour, len(allowed))
			}
		}
	})

	t.Run("sweeping never changes who is allowed", func(t *testing.T) {
		r := srvlimitsHostileRand(5)
		for round := range 40 {
			l := Limits{MaxTests: 1 + r.IntN(6), PerHour: 1 + r.IntN(8)}
			swept, plain, now := newRegistry(l), newRegistry(l), srvlimitsHostileNoon
			for step := range 200 {
				now = now.Add(time.Duration(r.Int64N(int64(4 * time.Minute))))
				if r.IntN(2) == 0 {
					swept.sweep(now)
				}
				client := string(rune('a' + r.IntN(3)))
				a, no := swept.begin(client, now)
				b, want := plain.begin(client, now)
				if (no == nil) != (want == nil) || no != nil && *no != *want {
					t.Fatalf("round %d, step %d, %+v: %+v with sweeps, %+v without", round, step, l, no, want)
				}
				if r.IntN(2) == 0 {
					swept.finish(a)
					plain.finish(b)
				}
			}
		}
	})
}

func TestHostile_srvlimitsDays(t *testing.T) {
	t.Run("the wait ends at midnight UTC from any time and zone", func(t *testing.T) {
		r := srvlimitsHostileRand(6)
		midnight := time.Date(2028, 2, 29, 0, 0, 0, 0, time.UTC)
		for range 2000 {
			left := 1 + r.Int64N(int64(24*time.Hour))
			if r.IntN(4) == 0 {
				left = 1 + r.Int64N(int64(2*time.Second)) // just before midnight
			}
			zone := time.FixedZone("", (r.IntN(27)-12)*3600+r.IntN(4)*900)
			now := midnight.Add(-time.Duration(left)).In(zone)
			g := newRegistry(Limits{DailyBytes: 1})
			g.sent.Add(1)
			want := int((left + int64(time.Second) - 1) / int64(time.Second)) // rounded up
			_, no := g.begin("a", now)
			if no == nil || *no != (refusal{"daily", want}) {
				t.Fatalf("%v: got %+v, want a wait of %d s", now, no, want)
			}
			if _, no := g.begin("a", now.Add(time.Duration(want)*time.Second)); no != nil {
				t.Fatalf("%v: refused after waiting %d s as told: %+v", now, want, *no)
			}
		}
	})

	t.Run("midnight elsewhere doesn't start a new day", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000})
		east := time.FixedZone("", 14*3600)
		before := time.Date(2026, 12, 28, 23, 59, 0, 0, east) // 09:59 UTC
		g.sweep(before)
		g.sent.Add(1000)
		srvlimitsHostileRefused(t, g, "a", before.Add(2*time.Minute), refusal{"daily", 13*3600 + 59*60})
	})

	t.Run("the same date a month or a year later is a new day", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000})
		for _, now := range []time.Time{srvlimitsHostileNoon, srvlimitsHostileNoon.AddDate(0, 1, 0), srvlimitsHostileNoon.AddDate(1, 1, 0)} {
			srvlimitsHostileStart(t, g, "a", now)
			g.sent.Add(1000)
			srvlimitsHostileRefused(t, g, "a", now, refusal{"daily", 12 * 3600})
		}
	})

	t.Run("data moved after a midnight sweep counts for the new day", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000})
		srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		g.sent.Add(5000)
		midnight := srvlimitsHostileNoon.Add(12 * time.Hour)
		g.sweep(midnight)
		g.received.Add(1000)
		srvlimitsHostileRefused(t, g, "a", midnight.Add(time.Hour), refusal{"daily", 23 * 3600})
		if got := g.totals(midnight.Add(time.Hour)); got.today != 1000 || got.startedToday != 0 || got.started != 1 {
			t.Errorf("today %d bytes and %d tests of %d, want 1000, 0 and 1", got.today, got.startedToday, got.started)
		}
	})
}

func TestHostile_srvlimitsPlaces(t *testing.T) {
	t.Run("a test holds its place until exactly 5 quiet seconds", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		srvlimitsHostileRefused(t, g, "b", srvlimitsHostileNoon.Add(idleAfter-1), refusal{"busy", 30})
		srvlimitsHostileStart(t, g, "b", srvlimitsHostileNoon.Add(idleAfter))
	})

	t.Run("a stuck transfer can't hold a place for long", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		id := srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		g.transfer(g.tests[id])
		srvlimitsHostileRefused(t, g, "b", srvlimitsHostileNoon.Add(quietAfter-1), refusal{"busy", 30})
		srvlimitsHostileStart(t, g, "b", srvlimitsHostileNoon.Add(quietAfter))
	})

	t.Run("polling can't keep a test alive past its life", func(t *testing.T) {
		g := newRegistry(Limits{})
		id := srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		for at := time.Duration(0); at < testLife; at += time.Second {
			if g.find(id, srvlimitsHostileNoon.Add(at)) == nil {
				t.Fatalf("gone after %v", at)
			}
		}
		if g.find(id, srvlimitsHostileNoon.Add(testLife)) != nil {
			t.Errorf("still there after %v", testLife)
		}
	})

	t.Run("a quiet test can't poll its way back into a full server", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		quiet := srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		now := srvlimitsHostileNoon.Add(idleAfter)
		running := srvlimitsHostileStart(t, g, "b", now)
		for i := range 20 {
			if g.find(quiet, now) != nil {
				t.Fatalf("poll %d got in", i)
			}
			if g.find(running, now) == nil {
				t.Fatalf("poll %d pushed out the running test", i)
			}
			now = now.Add(time.Second)
		}
		g.finish(running)
		if g.find(quiet, now) == nil {
			t.Error("still refused with the server empty")
		}
	})

	t.Run("a sweep drops an expired test but not one a moment younger", func(t *testing.T) {
		g := newRegistry(Limits{})
		old := srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)
		young := srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon.Add(1))
		g.sweep(srvlimitsHostileNoon.Add(testLife))
		if g.tests[old] != nil || g.tests[young] == nil {
			t.Errorf("old kept: %v, young kept: %v", g.tests[old] != nil, g.tests[young] != nil)
		}
	})

	t.Run("a finished test gives up its place only once its transfers end", func(t *testing.T) {
		c := serve(t, Config{Limits: Limits{MaxTests: 1, PerHour: 30}}, nil)
		first := c.begin()
		res, err := http.Get(c.url + first + "/download?bytes=4294967296")
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		c.do("DELETE", first, nil)
		if status, _, _ := c.do("POST", "/api/test", nil); status != http.StatusCreated {
			return // it kept its place
		}
		// Far more than the buffers in between can hold.
		if n, err := io.CopyN(io.Discard, res.Body, 256<<20); err == nil {
			t.Errorf("a second test started with a limit of 1, and the first still downloaded %d bytes", n)
		}
	})
}

func TestHostile_srvlimitsTransfers(t *testing.T) {
	t.Run("refused transfers take nothing", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			g := newRegistry(Limits{})
			s := g.tests[srvlimitsHostileStart(t, g, "a", time.Now())]
			var release func()
			for range maxTransfers {
				release, _ = g.transfer(s)
			}
			for i := range 50 {
				if r, ok := g.transfer(s); ok || r != nil {
					t.Fatalf("extra transfer %d: got ok %v, release given: %v", i, ok, r != nil)
				}
			}
			release()
			if _, ok := g.transfer(s); !ok {
				t.Error("no room after one ended")
			}
			if _, ok := g.transfer(s); ok {
				t.Error("one ended and two got in")
			}
		})
	})

	t.Run("the quiet time starts when a long transfer ends", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			g := newRegistry(Limits{MaxTests: 1})
			release, _ := g.transfer(g.tests[srvlimitsHostileStart(t, g, "a", time.Now())])
			time.Sleep(20 * time.Second)
			release()
			time.Sleep(idleAfter - 1)
			srvlimitsHostileRefused(t, g, "b", time.Now(), refusal{"busy", 30})
			time.Sleep(1)
			srvlimitsHostileStart(t, g, "b", time.Now())
		})
	})

	t.Run("a transfer that outlives its test doesn't bring it back", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			g := newRegistry(Limits{MaxTests: 1})
			id := srvlimitsHostileStart(t, g, "a", time.Now())
			release, _ := g.transfer(g.tests[id])
			time.Sleep(testLife)
			g.sweep(time.Now())
			release()
			if g.find(id, time.Now()) != nil || len(g.tests) != 0 {
				t.Errorf("the test is back: %d kept", len(g.tests))
			}
			srvlimitsHostileStart(t, g, "b", time.Now())
		})
	})
}

func TestHostile_srvlimitsAllAtOnce(t *testing.T) {
	// together runs f in n goroutines and counts how often it said yes.
	together := func(n int, f func(i int) bool) int {
		var yes atomic.Int64
		var wg sync.WaitGroup
		gate := make(chan struct{})
		for i := range n {
			wg.Go(func() {
				<-gate
				if f(i) {
					yes.Add(1)
				}
			})
		}
		close(gate)
		wg.Wait()
		return int(yes.Load())
	}

	t.Run("200 visitors for 10 places", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 10, PerHour: 30})
		got := together(200, func(i int) bool {
			_, no := g.begin(fmt.Sprint(i), srvlimitsHostileNoon)
			return no == nil
		})
		if got != 10 || g.started.Load() != 10 || g.refused["busy"] != 190 {
			t.Errorf("%d got in, %d counted as started, %v refused; want 10, 10 and 190 busy", got, g.started.Load(), g.refused)
		}
	})

	t.Run("100 transfers in one test", func(t *testing.T) {
		g := newRegistry(Limits{})
		s := g.tests[srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)]
		if got := together(100, func(int) bool { _, ok := g.transfer(s); return ok }); got != maxTransfers {
			t.Errorf("%d got in, want %d", got, maxTransfers)
		}
	})
}

func TestHostile_srvlimitsCrowded(t *testing.T) {
	t.Run("half-counted data of its own isn't company", func(t *testing.T) {
		g := newRegistry(Limits{})
		s := g.tests[srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)]
		s.sent.Add(1 << 20) // the server's total comes a moment later
		s.received.Add(256 << 10)
		if g.crowded(s) {
			t.Error("a test alone is crowded between the two counts")
		}
	})

	t.Run("one that only pinged sees another's first byte", func(t *testing.T) {
		g := newRegistry(Limits{})
		s := g.tests[srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)]
		g.received.Add(1)
		if !g.crowded(s) {
			t.Error("all of the traffic is someone else's, yet it isn't crowded")
		}
	})

	t.Run("right for any mix, up to an exabyte", func(t *testing.T) {
		r := srvlimitsHostileRand(7)
		for i := range 5000 {
			g := newRegistry(Limits{})
			before := r.Int64N(1e18)
			g.sent.Add(before)
			s := g.tests[srvlimitsHostileStart(t, g, "a", srvlimitsHostileNoon)]
			all := int64(math.Pow(10, 3+r.Float64()*15))
			share := r.Float64() * 0.3
			if math.Abs(share-othersShare) < 0.005 {
				continue // too close to call after rounding to bytes
			}
			others := int64(share * float64(all))
			s.sent.Add(all - others)
			g.sent.Add(all)
			if got, want := g.crowded(s), share > othersShare; got != want {
				t.Fatalf("round %d: %d of %d bytes were others', after %d: got %v, want %v", i, others, all, before, got, want)
			}
		}
	})
}
