package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

// The policy is long, and asked for again with each saved copy of the page.
func TestPolicyIsCompressedAndKept(t *testing.T) {
	h, _ := newHandler(realPage(t), Config{})
	ask := func(headers ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/privacy", nil)
		for i := 0; i < len(headers); i += 2 {
			r.Header.Set(headers[i], headers[i+1])
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	plain, zipped := ask(), ask("Accept-Encoding", "gzip")
	if zipped.Header().Get("Content-Encoding") != "gzip" || zipped.Body.Len()*2 > plain.Body.Len() {
		t.Errorf("%d bytes, compressed %d", plain.Body.Len(), zipped.Body.Len())
	}
	// Kept, but never shown without asking: it has to be the policy of today.
	if got := plain.Header().Get("Cache-Control"); got != "no-cache" {
		t.Errorf("Cache-Control %q", got)
	}
	if w := ask("If-None-Match", plain.Header().Get("ETag")); w.Code != http.StatusNotModified || w.Body.Len() > 0 {
		t.Errorf("unchanged: %d with %d bytes", w.Code, w.Body.Len())
	}
	other, _ := newHandler(realPage(t), Config{Operator: "Ann"})
	h = other
	if w := ask("If-None-Match", plain.Header().Get("ETag")); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "Ann.") {
		t.Errorf("changed settings: %d", w.Code)
	}
}

func TestSiteAtIsALink(t *testing.T) {
	const everywhere = "http://localhost:8080/ and all other addresses of this computer"
	for at, want := range map[string]string{
		"127.0.0.1:8080": "http://127.0.0.1:8080/", "[::1]:8080": "http://[::1]:8080/", "192.0.2.7:80": "http://192.0.2.7:80/",
		"0.0.0.0:8080": everywhere, "[::]:8080": everywhere,
	} {
		a, err := net.ResolveTCPAddr("tcp", at)
		if err != nil {
			t.Fatal(err)
		}
		if got := siteAt(a, "/"); got != want {
			t.Errorf("%s: %q, want %q", at, got, want)
		}
	}
}

func TestWarnsOfVisitorsWithoutTheProxy(t *testing.T) {
	limited := Limits{PerHour: 30}
	for _, tc := range []struct {
		name, from, forwarded string
		c                     Config
		want                  int
	}{
		{"once", "198.51.100.77:5000", "", Config{Limits: limited, TrustProxy: true}, 1},
		{"not when trying it out", "127.0.0.1:5000", "", Config{Limits: limited, TrustProxy: true}, 0},
		{"not through the proxy", "198.51.100.77:5000", "203.0.113.5", Config{Limits: limited, TrustProxy: true}, 0},
		{"not when no proxy is expected", "198.51.100.77:5000", "", Config{Limits: limited}, 0},
		{"not when addresses don't matter", "198.51.100.77:5000", "", Config{TrustProxy: true}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logged := srvhandlerRulesLog(t)
			h, _ := newHandler(fstest.MapFS{}, tc.c)
			for range 3 {
				r := httptest.NewRequest("POST", "/api/test", nil)
				r.RemoteAddr = tc.from
				if tc.forwarded != "" {
					r.Header.Set("X-Forwarded-For", tc.forwarded)
				}
				h.ServeHTTP(httptest.NewRecorder(), r)
			}
			if got := strings.Count(logged.String(), "came without X-Forwarded-For"); got != tc.want {
				t.Errorf("warned %d times, want %d: %q", got, tc.want, logged)
			}
			if strings.Contains(logged.String(), "198.51.100.77") {
				t.Errorf("the log has a visitor's address: %q", logged)
			}
		})
	}
}
