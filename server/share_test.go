package main

import (
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

var shareNoon = time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)

// shareStart starts a test, and ends it at once after it moved these bytes.
func shareStart(g *registry, client string, now time.Time, bytes int64) string {
	id, no := g.begin(client, now)
	if no != nil {
		return no.Reason
	}
	g.countSent(g.tests[id], bytes/2)
	g.countReceived(g.tests[id], bytes-bytes/2)
	g.finish(id)
	return ""
}

func TestShareOfTheDay(t *testing.T) {
	limits := Limits{PerHour: 30, DailyBytes: 1000}
	t.Run("a quarter each, and the others go on", func(t *testing.T) {
		g := newRegistry(limits)
		for i, want := range []string{"", "", "client_daily"} {
			if got := shareStart(g, "203.0.113.7", shareNoon, 125); got != want {
				t.Errorf("test %d: %q, want %q", i+1, got, want)
			}
		}
		_, no := g.begin("203.0.113.7", shareNoon)
		if no == nil || no.RetryAfter != 12*3600 {
			t.Errorf("wait %+v, want until midnight", no)
		}
		if got := shareStart(g, "203.0.113.8", shareNoon, 1); got != "" {
			t.Errorf("a neighbor: %q", got)
		}
		if got := shareStart(g, "203.0.113.7", shareNoon.Add(12*time.Hour), 1); got != "" {
			t.Errorf("the next day: %q", got)
		}
	})
	t.Run("the networks of an IPv6 /48 share it", func(t *testing.T) {
		g := newRegistry(limits)
		shareStart(g, "2001:db8:1:1::/64", shareNoon, 250)
		if got := shareStart(g, "2001:db8:1:2::/64", shareNoon, 1); got != "client_daily" {
			t.Errorf("the same /48: %q", got)
		}
		if got := shareStart(g, "2001:db8:2:1::/64", shareNoon, 1); got != "" {
			t.Errorf("another /48: %q", got)
		}
	})
	t.Run("a proxy's address may be everybody", func(t *testing.T) {
		for _, client := range []string{"172.18.0.1", "192.168.65.1", "127.0.0.1", "100.64.3.4", "fd00:1:2:3::/64", "fe80::/64", "unknown", ""} {
			g := newRegistry(limits)
			shareStart(g, client, shareNoon, 900)
			if got := shareStart(g, client, shareNoon, 1); got != "" {
				t.Errorf("%q: %q", client, got)
			}
		}
	})
	t.Run("not without limits per visitor, or for the day", func(t *testing.T) {
		for _, l := range []Limits{{DailyBytes: 1000}, {PerHour: 30}} {
			g := newRegistry(l)
			shareStart(g, "203.0.113.7", shareNoon, 900)
			if got := shareStart(g, "203.0.113.7", shareNoon, 1); got != "" || len(g.used) > 0 {
				t.Errorf("%+v: %q, %d remembered", l, got, len(g.used))
			}
		}
	})
	t.Run("addresses are forgotten at midnight", func(t *testing.T) {
		g := newRegistry(limits)
		shareStart(g, "203.0.113.7", shareNoon, 10)
		if g.sweep(shareNoon.Add(11 * time.Hour)); len(g.used) != 1 {
			t.Error("forgotten too early")
		}
		if g.sweep(shareNoon.Add(12 * time.Hour)); len(g.used) != 0 {
			t.Error("still kept")
		}
	})
}

func TestWideIPv6(t *testing.T) {
	network := func(i int) string { return fmt.Sprintf("2001:db8:1:%x::/64", i) }
	t.Run("at once", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 10, PerHour: 30})
		for i := range maxPerWide + 1 {
			_, no := g.begin(network(i), shareNoon)
			if (no != nil) != (i == maxPerWide) || no != nil && no.Reason != "client_busy" {
				t.Errorf("test %d: %+v", i+1, no)
			}
		}
		if _, no := g.begin("2001:db8:2:1::/64", shareNoon); no != nil {
			t.Errorf("someone else: %+v", no)
		}
	})
	t.Run("an hour", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 2})
		for i := range 2 * widePerHour {
			if got := shareStart(g, network(i), shareNoon, 1); got != "" {
				t.Fatalf("test %d: %q", i+1, got)
			}
		}
		_, no := g.begin(network(99), shareNoon)
		if no == nil || no.Reason != "hourly" || no.RetryAfter != 450 {
			t.Fatalf("got %+v, want hourly and 450 s", no)
		}
		if len(g.buckets) != 2*widePerHour {
			t.Error("the refusal cost something")
		}
		if got := shareStart(g, network(99), shareNoon.Add(450*time.Second), 1); got != "" {
			t.Errorf("after waiting as told: %q", got)
		}
		if g.sweep(shareNoon.Add(3 * time.Hour)); len(g.wide) != 0 {
			t.Error("the /48 is never forgotten")
		}
	})
}

func TestBlockOneIPv6Address(t *testing.T) {
	b, err := openBlocks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	for address, want := range map[string]string{
		"2001:db8:1:2:aaaa::1": "2001:db8:1:2::/64", "2001:db8:1:3::1/128": "2001:db8:1:3::1/128",
		"2001:db8:5::/48": "2001:db8:5::/48", "203.0.113.7": "203.0.113.7/32", "::ffff:203.0.113.8": "203.0.113.8/32",
	} {
		if p, err := b.add(address, "", 1, now); err != nil || p.String() != want {
			t.Errorf("%s: blocked %v, %v; want %s", address, p, err, want)
		}
	}
	if b.until(netip.MustParseAddr("2001:db8:1:2:bbbb::1"), now).IsZero() {
		t.Error("a new address in the same home gets through")
	}
	a := &admin{blocks: b}
	for given, want := range map[string]string{"2001:db8:1:2:aaaa::1": "2001:db8:1:2::/64", "203.0.113.7": "203.0.113.7", "2001:db8:1::/48": "2001:db8:1::/48"} {
		w := newAsk(a.listBlocks, "/blocks?address="+url.QueryEscape(given))
		if !strings.Contains(w, `name="address" value="`+want+`"`) {
			t.Errorf("%s: the form doesn't offer %s", given, want)
		}
	}
}

func TestPushFailureIsLogged(t *testing.T) {
	p, _, err := openPusher(t.TempDir(), "ann@example.com")
	if err != nil {
		t.Fatal(err)
	}
	p.client.Transport = roundTrip(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("certificate signed by unknown authority")
	})
	var logged strings.Builder
	log.SetOutput(&logged)
	defer log.SetOutput(os.Stderr)
	for range 3 {
		if how, _ := p.send(aPhone, "topic", time.Now()); how != noNetwork {
			t.Fatal(how)
		}
	}
	got := logged.String()
	if strings.Count(got, "\n") != 1 || !strings.Contains(got, "unknown authority") {
		t.Errorf("logged %q, want the reason once", got)
	}
	if u, _ := url.Parse(aPhone); strings.Contains(got, u.Path) {
		t.Errorf("the device's address is in the log: %q", got)
	}
}

func TestPolicyOnDailyData(t *testing.T) {
	text, err := os.ReadFile("../web/privacy.html")
	if err != nil {
		t.Fatal(err)
	}
	for l, want := range map[Limits]bool{{PerHour: 30, DailyBytes: 1}: true, {PerHour: 30}: false, {DailyBytes: 1}: false} {
		c := serve(t, Config{Limits: l}, fstest.MapFS{"privacy.html": {Data: text}})
		if _, _, body := c.do("GET", "/privacy", nil); strings.Contains(body, "until midnight UTC") != want {
			t.Errorf("%+v: the policy is wrong about the day's data", l)
		}
	}
}

func newAsk(h http.HandlerFunc, path string) string {
	w := httptest.NewRecorder()
	h(w, httptest.NewRequest("GET", path, nil))
	return w.Body.String()
}
