package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

const aResult = "1_mybikjd4_50_5_12,11,17,1,0,20_20,19,25,1,0,20_25,24,30,1,0,20"

func TestOneVisitorCantTakeAllShortLinks(t *testing.T) {
	l, err := openLinks(t.TempDir(), 7)
	if err != nil {
		t.Fatal(err)
	}
	a := &api{links: l}
	ask := func(from string) (int, string) {
		r := httptest.NewRequest("POST", "/api/links", strings.NewReader(aResult))
		r.RemoteAddr = from + ":1234"
		w := httptest.NewRecorder()
		a.makeLink(w, r)
		return w.Code, w.Body.String()
	}
	for range linksHeld {
		l.buckets = map[string]bucket{} // as if hours had passed
		if code, body := ask("192.0.2.1"); code != 201 {
			t.Fatal(code, body)
		}
	}
	l.buckets = map[string]bucket{}
	if code, _ := ask("192.0.2.1"); code != 429 {
		t.Errorf("one more: %d", code)
	}
	if code, _ := ask("192.0.2.2"); code != 201 {
		t.Errorf("someone else: %d", code)
	}
	for code, who := range l.held {
		if strings.Contains(who, "192.0.2") {
			t.Fatal("keeps an address")
		}
		if who == scramble("192.0.2.1") { // deleting one makes room
			l.drop(func(c string, _ link) bool { return c == code })
			break
		}
	}
	if code, _ := ask("192.0.2.1"); code != 201 {
		t.Errorf("after deleting one: %d", code)
	}
	l.sweep(time.Now().AddDate(0, 0, 8))
	if len(l.held) != 0 {
		t.Errorf("remembers %d links that are gone", len(l.held))
	}
}

func TestOneVisitorCantFillTheLog(t *testing.T) {
	l, err := openLog(t.TempDir(), 7, 10e6, "none")
	if err != nil {
		t.Fatal(err)
	}
	defer l.close(time.Second)
	now := time.Now().UTC()
	big := func(who string) []record {
		return []record{{Kind: kindTest, Start: now, who: scramble(who), Agent: strings.Repeat("x", 10_000)}}
	}
	size := func() int64 {
		s, _ := os.Stat(l.path(now.Format(time.DateOnly)))
		return s.Size()
	}
	for range 200 {
		l.write(big("a"), now)
	}
	if n := size(); n > leastShare || n < leastShare-20_000 {
		t.Errorf("one visitor took %d bytes", n)
	}
	before := size()
	if l.write(big("b"), now); size() == before {
		t.Error("nobody else fits")
	}
	if b, _ := os.ReadFile(l.path(now.Format(time.DateOnly))); strings.Contains(string(b), "who") {
		t.Error("the log says who it was")
	}
	if l.forget(now.AddDate(0, 0, 1)); l.took != nil {
		t.Error("yesterday isn't forgotten")
	}
	for i := range maxMonitorsBy + 50 {
		l.addMonitor(record{Kind: kindMonitor, Start: now.Add(-time.Minute), who: "a", Reason: fmt.Sprint(i)}, now)
	}
	if l.monitorCount != maxMonitorsBy {
		t.Errorf("logged %d monitors of one visitor", l.monitorCount)
	}
}

// A site can point its own name at the owner's network, and read what answers there without a password.
func TestAnotherSitesNameOpensNoOwnersPage(t *testing.T) {
	for _, c := range []struct {
		host  string
		hosts string
		want  bool
	}{
		{"evil.example:9191", "", false}, {"EVIL.example.:9191", "", false}, {"", "", false},
		{"evil.example:9191", "status.example.com", false}, {"evil.example", "status.example.com", false},
		{"127.0.0.1:9090", "", true}, {"[::1]:9090", "", true}, {"192.168.1.5:9191", "status.example.com", true}, {"localhost:9090", "", true},
		{"nas:9191", "", true}, {"nas.local:9191", "", true}, {"speedtest:9090", "", true},
		{"status.example.com", "", true}, {"Status.Example.com:8443", "other.example, status.example.com", true},
		{"evil-status.example.com:9191", "status.example.com", false}, {"127.0.0.1.evil.example:9191", "", false},
	} {
		hosts, err := readHosts(c.hosts)
		if err != nil {
			t.Fatal(err)
		}
		l, _ := openLinks(t.TempDir(), 7)
		h := ownersPages(newRegistry(Limits{}), Config{OpenAdmin: true, AdminHosts: hosts, Links: l}, "")
		locked := ownersPages(newRegistry(Limits{}), Config{AdminHosts: hosts, Links: l}, testPassword)
		alone := ownersPages(newRegistry(Limits{}), Config{AdminHosts: hosts}, "")
		get := func(h http.Handler, path string) int {
			r := httptest.NewRequest("GET", path, nil)
			r.Host = c.host
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			return w.Code
		}
		for _, code := range []int{get(h, "/links"), get(h, "/"), get(h, "/metrics"), get(locked, "/"), get(locked, "/metrics"), get(alone, "/")} {
			if (code == 200) != c.want {
				t.Errorf("%q with %q: %d", c.host, c.hosts, code)
			}
		}
		if code := get(locked, "/links"); code != 401 { // the password is enough
			t.Errorf("%q: %d instead of asking for the password", c.host, code)
		}
	}
	for _, bad := range []string{"https://status.example.com", "status.example.com:8443", "*.example.com"} {
		if _, err := readHosts(bad); err == nil {
			t.Errorf("took %q", bad)
		}
	}
}
