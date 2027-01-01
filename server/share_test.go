package main

import (
	"bytes"
	"log"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"
)

func TestOneVisitorCantUseEveryonesData(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 4000, VisitorBytes: 1000})
		id, no := g.begin("a", time.Now())
		if no != nil {
			t.Fatal(no)
		}
		g.countSent(g.find(id, time.Now()), 600)
		if _, no := g.begin("a", time.Now()); no != nil {
			t.Fatalf("refused below the limit: %+v", no)
		}
		g.countReceived(g.find(id, time.Now()), 400)
		if _, no := g.begin("a", time.Now()); no == nil || no.Reason != "client_daily" || no.RetryAfter != 24*3600 {
			t.Errorf("at the limit: got %+v", no)
		}
		if _, no := g.begin("b", time.Now()); no != nil {
			t.Errorf("another visitor was refused: %+v", no)
		}
		time.Sleep(24 * time.Hour)
		g.sweep(time.Now())
		if len(g.used) != 0 {
			t.Errorf("addresses are still in memory after midnight: %v", g.used)
		}
		if _, no := g.begin("a", time.Now()); no != nil {
			t.Errorf("refused the next day: %+v", no)
		}
	})
}

func TestALongTestIsCutOffOnlyPastALimit(t *testing.T) {
	for _, tc := range []struct {
		name  string
		l     Limits
		every time.Duration
		cut   time.Duration
	}{
		{"past the visitor's limit", Limits{VisitorBytes: 10}, 100 * time.Millisecond, longTest * time.Second},
		{"past the day's limit", Limits{DailyBytes: 10}, 100 * time.Millisecond, longTest * time.Second},
		{"below both", Limits{DailyBytes: 1e9, VisitorBytes: 1e9}, 100 * time.Millisecond, 0},
		{"no limits", Limits{}, 100 * time.Millisecond, 0},
		{"seconds without data don't count", Limits{VisitorBytes: 10}, 3 * time.Second, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				g := newRegistry(tc.l)
				id, _ := g.begin("a", time.Now())
				test := g.find(id, time.Now())
				var cut time.Duration
				for time.Since(test.start) < testLife-5*time.Second && cut == 0 {
					g.countSent(test, 1)
					g.countReceived(test, 1)
					if test.over.Err() != nil {
						cut = time.Since(test.start)
					}
					time.Sleep(tc.every)
				}
				if cut != tc.cut {
					t.Errorf("cut off after %v, want %v", cut, tc.cut)
				}
				if gone := g.find(id, time.Now()) == nil; gone != (cut > 0) {
					t.Errorf("gone is %v", gone)
				}
				test.end()
			})
		})
	}
}

func TestReadShare(t *testing.T) {
	for _, tc := range []struct {
		text  string
		daily int64
		want  int64
		bad   bool
	}{
		{"", 0, 0, false}, {"", 100e9, 25e9, false}, {"", 1, 1, false}, {"0", 100e9, 0, false}, {"2.5", 0, 2.5e9, false},
		{"-1", 0, 0, true}, {"NaN", 0, 0, true}, {"9e9", 0, 0, true}, {"lots", 0, 0, true},
	} {
		if got, err := readShare(tc.text, tc.daily); got != tc.want || (err != nil) != tc.bad {
			t.Errorf("%q of %d: got %d, %v", tc.text, tc.daily, got, err)
		}
	}
}

func TestReadProxies(t *testing.T) {
	list, err := readProxies("172.20.0.5, 10.0.0.0/8,,fd00::/64")
	if err != nil || len(list) != 3 || list[0].String() != "172.20.0.5/32" || list[2].String() != "fd00::/64" {
		t.Errorf("got %v, %v", list, err)
	}
	if list, err := readProxies(""); list != nil || err != nil {
		t.Errorf("nothing: got %v, %v", list, err)
	}
	for _, bad := range []string{"proxy", "10.0.0.0/33", "10.0.0.5, x"} {
		if _, err := readProxies(bad); err == nil {
			t.Errorf("%q was taken", bad)
		}
	}
}

// Only our own proxy's word counts, or whoever gets past it could be a new visitor each time.
func TestOnlyTrustedProxiesNameTheVisitor(t *testing.T) {
	proxies := []netip.Prefix{netip.MustParsePrefix("172.20.0.5/32"), netip.MustParsePrefix("fd00::/64")}
	for _, tc := range []struct {
		name, from string
		trust      bool
		proxies    []netip.Prefix
		want       string
		warned     int
	}{
		{"the proxy", "172.20.0.5:1", true, proxies, "203.0.113.9", 0},
		{"the proxy, as IPv6 writes it", "[::ffff:172.20.0.5]:1", true, proxies, "203.0.113.9", 0},
		{"one in the range", "[fd00::7]:1", true, proxies, "203.0.113.9", 0},
		{"someone else", "198.51.100.7:1", true, proxies, "198.51.100.7", 1},
		{"no list", "198.51.100.7:1", true, nil, "203.0.113.9", 0},
		{"no proxy", "198.51.100.7:1", false, nil, "198.51.100.7", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logged := srvhandlerRulesLog(t)
			h, g := newHandler(fstest.MapFS{}, Config{Limits: Limits{PerHour: 30}, TrustProxy: tc.trust, Proxies: tc.proxies})
			for range 2 {
				r := httptest.NewRequest("POST", "/api/test", nil)
				r.RemoteAddr = tc.from
				r.Header.Set("X-Forwarded-For", "203.0.113.9")
				h.ServeHTTP(httptest.NewRecorder(), r)
			}
			for _, test := range g.tests {
				if test.client != tc.want {
					t.Errorf("taken for %s, want %s", test.client, tc.want)
				}
			}
			if n := strings.Count(logged.String(), "warning"); n != tc.warned || len(g.tests) != 2 {
				t.Errorf("%d tests, warned %d times, want %d: %q", len(g.tests), n, tc.warned, logged)
			}
			if strings.Contains(logged.String(), "198.51.100.7") {
				t.Errorf("the log has a visitor's address: %q", logged)
			}
		})
	}
}

func TestThePolicySaysWhatTheShareKeeps(t *testing.T) {
	files := fstest.MapFS{"privacy.html": {Data: []byte("{{if .PerVisitor}}until shortly after midnight{{end}}")}}
	for limit, want := range map[int64]bool{0: false, 5: true} {
		c := serve(t, Config{Limits: Limits{VisitorBytes: limit}}, files)
		if _, _, body := c.do("GET", "/privacy", nil); strings.Contains(body, "midnight") != want {
			t.Errorf("limit %d: got %q", limit, body)
		}
	}
}

func TestBlockingOneIPv6AddressOffersItsHome(t *testing.T) {
	for given, want := range map[string]string{
		"2001:db8:1:2:3:4:5:6": "2001:db8:1:2::/64", "2001:db8::/32": "2001:db8::/32", "203.0.113.7": "203.0.113.7", "home": "home", "": "",
	} {
		if got := wholeHome(given); got != want {
			t.Errorf("%q: got %q, want %q", given, got, want)
		}
	}
}

func TestANewDayIsANewShare(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		time.Sleep(24*time.Hour - 20*time.Second)
		g := newRegistry(Limits{VisitorBytes: 1000})
		id, _ := g.begin("a", time.Now())
		x := g.find(id, time.Now())
		g.countSent(x, 1000)
		cut := 0
		for i := 1; i <= 60 && cut == 0; i++ {
			time.Sleep(time.Second)
			if g.countSent(x, 1); x.over.Err() != nil {
				cut = i
			}
		}
		if cut != 0 {
			t.Errorf("cut after %d seconds for yesterday's data", cut)
		}
		if used := g.used["a"]; used == nil || used.Load() < 20 {
			t.Error("the new day's data isn't counted")
		}
		g.countSent(x, 1000)
		time.Sleep(time.Second)
		g.countSent(x, 1)
		if x.over.Err() == nil {
			t.Error("not cut for today's data")
		}
	})
}

func TestAMappedRangeIsTheSameRange(t *testing.T) {
	for given, want := range map[string]string{"::ffff:172.20.0.0/112": "172.20.0.0/16", "::ffff:172.20.0.5": "172.20.0.5/32", "2001:db8::1/64": "2001:db8::/64"} {
		if got := readNetwork(given).String(); got != want {
			t.Errorf("%s: got %s, want %s", given, got, want)
		}
	}
}

func TestATrustedProxyWithoutTheHeaderIsReported(t *testing.T) {
	var b bytes.Buffer
	log.SetOutput(&b)
	defer log.SetOutput(os.Stderr)
	proxies, _ := readProxies("172.20.0.5")
	a := &api{trustProxy: true, proxies: proxies, registry: newRegistry(Limits{PerHour: 1})}
	r := httptest.NewRequest("POST", "/api/test", nil)
	for _, from := range []string{"203.0.113.7:1", "172.20.0.5:1"} {
		r.RemoteAddr = from
		a.checkProxy(r)
		if told := strings.Contains(b.String(), "without X-Forwarded-For"); told != (from == "172.20.0.5:1") {
			t.Errorf("%s: %q", from, b.String())
		}
	}
}
