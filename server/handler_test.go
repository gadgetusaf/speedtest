package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

type client struct {
	t   *testing.T
	url string
	reg *registry
}

func serve(t *testing.T, c Config, files fstest.MapFS) client {
	t.Helper()
	h, reg := newHandler(files, c)
	s := httptest.NewServer(h)
	t.Cleanup(s.Close)
	return client{t, s.URL, reg}
}

// do returns the status, headers and body.
func (c client) do(method, path string, body io.Reader, headers ...string) (int, http.Header, string) {
	c.t.Helper()
	req, _ := http.NewRequest(method, c.url+path, body)
	for i := 0; i < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	res, err := http.DefaultTransport.RoundTrip(req) // no redirects
	if err != nil {
		c.t.Fatal(err)
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		c.t.Fatal(err)
	}
	return res.StatusCode, res.Header, string(b)
}

// begin starts a test and returns its path.
func (c client) begin() string {
	c.t.Helper()
	status, _, body := c.do("POST", "/api/test", nil)
	var v struct{ ID string }
	if json.Unmarshal([]byte(body), &v); status != http.StatusCreated || v.ID == "" {
		c.t.Fatalf("got %d %s", status, body)
	}
	return "/api/test/" + v.ID
}

func TestDownloadSendsExactSize(t *testing.T) {
	c := serve(t, Config{}, nil)
	const want = 3<<20 + 7 // not a multiple of the payload size
	status, _, body := c.do("GET", c.begin()+"/download?bytes=3145735", nil)
	if status != http.StatusOK || len(body) != want {
		t.Fatalf("got %d with %d bytes; want %d", status, len(body), want)
	}
	if got := c.reg.sent.Load(); got != want {
		t.Errorf("counted %d bytes", got)
	}
}

func TestDownloadRejectsBadSizes(t *testing.T) {
	c := serve(t, Config{}, nil)
	test := c.begin()
	for _, q := range []string{"", "0", "-1", "abc", "99999999999999"} {
		if status, _, _ := c.do("GET", test+"/download?bytes="+q, nil); status != http.StatusBadRequest {
			t.Errorf("bytes=%q: got %d", q, status)
		}
	}
}

func TestTransfersNeedATest(t *testing.T) {
	c := serve(t, Config{}, nil)
	old := c.begin()
	c.reg.tests[strings.TrimPrefix(old, "/api/test/")].start = time.Now().Add(-testLife)
	for _, test := range []string{"/api/test/made-up", old} {
		for _, r := range [][2]string{{"GET", ""}, {"GET", "/download?bytes=10"}, {"POST", "/upload"}} {
			if status, _, _ := c.do(r[0], test+r[1], nil); status != http.StatusNotFound {
				t.Errorf("%s %s%s: got %d", r[0], test, r[1], status)
			}
		}
	}
}

func TestUploadCountsReceivedBytes(t *testing.T) {
	c := serve(t, Config{}, nil)
	test := c.begin()
	sample := func() (s uploadSample) {
		_, _, body := c.do("GET", test, nil)
		if err := json.Unmarshal([]byte(body), &s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	first := sample()
	for range 2 {
		if status, _, _ := c.do("POST", test+"/upload", bytes.NewReader(make([]byte, 1<<20))); status != http.StatusNoContent {
			t.Fatalf("upload: got %d", status)
		}
	}
	last := sample()
	if first.Bytes != 0 || last.Bytes != 2<<20 || last.T <= first.T {
		t.Errorf("got %+v then %+v, want 0 then %d bytes", first, last, 2<<20)
	}
	c.do("DELETE", test, nil)
	c.do("DELETE", test, nil) // counts once
	if got := c.reg.completed.Load(); got != 1 {
		t.Errorf("completed = %d", got)
	}
}

func TestRefusalsSayWhyAndWhenToRetry(t *testing.T) {
	c := serve(t, Config{Limits: Limits{MaxTests: 1}}, nil)
	test := c.begin()
	status, h, body := c.do("POST", "/api/test", nil)
	if status != http.StatusServiceUnavailable || h.Get("Retry-After") != "30" || !strings.Contains(body, `"reason":"busy"`) {
		t.Errorf("got %d, Retry-After %q, %s", status, h.Get("Retry-After"), body)
	}
	c.do("DELETE", test, nil)
	c.begin() // a finished test makes room at once
}

func TestOtherSitesCannotStartTests(t *testing.T) {
	c := serve(t, Config{}, nil)
	if status, _, _ := c.do("POST", "/api/test", nil, "Sec-Fetch-Site", "cross-site"); status != http.StatusForbidden {
		t.Errorf("got %d", status)
	}
}

func TestPrivacyPage(t *testing.T) {
	files := fstest.MapFS{"privacy.html": {Data: []byte(`{{.Operator}}|{{if .ContactLink}}<a href="{{.ContactLink}}">{{.Contact}}</a>{{end}}|{{.PerHour}}`)}}
	c := serve(t, Config{Limits: Limits{PerHour: 30}, Operator: "A <b> Co", Contact: "me@example.com"}, files)
	_, h, body := c.do("GET", "/privacy", nil)
	if want := `A &lt;b&gt; Co|<a href="mailto:me@example.com">me@example.com</a>|30`; body != want {
		t.Errorf("got %s", body)
	}
	if !strings.Contains(h.Get("Content-Security-Policy"), "default-src 'self'") {
		t.Error("security headers are missing")
	}
	if status, h, _ := c.do("GET", "/privacy.html", nil); status != http.StatusMovedPermanently || h.Get("Location") != "/privacy" {
		t.Errorf("template is exposed: %d", status)
	}
}

// What the policy says about logged addresses has to match the setup.
func TestPrivacyPolicyOnProxyLogs(t *testing.T) {
	page, err := os.ReadFile("../web/privacy.html")
	if err != nil {
		t.Fatal(err)
	}
	files := fstest.MapFS{"privacy.html": {Data: page}}
	for _, tc := range []struct {
		c    Config
		want string
	}{
		{Config{TrustProxy: true, ProxyLogs: "7 days"}, "These records are kept for 7 days."},
		{Config{TrustProxy: true}, "It may keep its own records of your IP address"},
		{Config{}, "We never write your address to disk"},
	} {
		_, _, body := serve(t, tc.c, files).do("GET", "/privacy", nil)
		if !strings.Contains(body, tc.want) {
			t.Errorf("%+v: policy lacks %q", tc.c, tc.want)
		}
		if tc.c.TrustProxy && strings.Contains(body, "We never write") {
			t.Errorf("%+v: policy makes a promise for the proxy", tc.c)
		}
	}
}

func TestMetrics(t *testing.T) {
	c := serve(t, Config{Limits: Limits{MaxTests: 1}}, nil)
	c.do("GET", c.begin()+"/download?bytes=1000", nil)
	c.do("POST", "/api/test", nil) // refused
	if status, _, _ := c.do("GET", "/metrics", nil); status != http.StatusNotFound {
		t.Errorf("metrics are public: %d", status)
	}
	w := httptest.NewRecorder()
	c.reg.metrics(w, nil)
	for _, want := range []string{
		"# TYPE speedtest_tests_active gauge\nspeedtest_tests_active 1\n",
		"speedtest_tests_started_total 1\n",
		`speedtest_tests_refused_total{reason="busy"} 1` + "\n",
		`speedtest_bytes_total{direction="sent"} 1000` + "\n",
		"speedtest_bytes_today 1000\n",
	} {
		if !strings.Contains(w.Body.String(), want) {
			t.Errorf("missing %q in:\n%s", want, w.Body)
		}
	}
}
