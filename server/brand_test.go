package main

import (
	"bytes"
	"encoding/json"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

// Uses the real files, so that changing a tag on one side is noticed.
func realPage(t *testing.T) fstest.MapFS {
	files := fstest.MapFS{}
	for to, from := range map[string]string{"index.html": "../web/index.html", "privacy.html": "../web/privacy.html", "icon.svg": "../web/public/icon.svg"} {
		data, err := os.ReadFile(from)
		if err != nil {
			t.Fatal(err)
		}
		files[to] = &fstest.MapFile{Data: data}
	}
	return files
}

func TestBrand(t *testing.T) {
	files := realPage(t)
	for _, tag := range []string{titleTag, previewTag, nameTag, accentTag, busyPingTag, testLogTag, linksTag, signalTag, homesTag} {
		if strings.Count(string(files["index.html"].Data), tag) != 1 {
			t.Errorf("web/index.html should have exactly one %s", tag)
		}
	}
	plain := Config{}
	if err := plain.tidyBrand(); err != nil {
		t.Fatal(err)
	}
	if _, _, body := serve(t, plain, files).do("GET", "/", nil); body != string(files["index.html"].Data) {
		t.Error("the page changed without any settings")
	}

	c := Config{SiteName: ` Joe's "Fast" <b>&co 🚀 `, Accent: "0A7D4F", HideBusyPing: true, Contact: "hi@example.com"}
	if err := c.tidyBrand(); err != nil {
		t.Fatal(err)
	}
	s := serve(t, c, files)
	_, _, body := s.do("GET", "/", nil)
	safe := "Joe&#39;s &#34;Fast&#34; &lt;b&gt;&amp;co 🚀"
	for _, want := range []string{"<title>" + safe + "</title>", `og:title" content="` + safe + `"`, `application-name" content="` + safe + `"`, `accent" content="#0a7d4f"`, `busy-ping" content="hide"`} {
		if !strings.Contains(body, want) {
			t.Errorf("the page lacks %s", want)
		}
	}
	if strings.Contains(body, "<b>") {
		t.Error("the name wasn't escaped")
	}
	if _, _, body := s.do("GET", "/privacy", nil); !strings.Contains(body, "&amp;co 🚀. Contact:") || strings.Contains(body, "hasn't added") {
		t.Error("the privacy policy doesn't fall back to the site's name")
	}
	if _, _, body := s.do("GET", "/icon.svg", nil); !strings.Contains(body, `fill="#0a7d4f"`) || strings.Contains(body, "#338ced") {
		t.Errorf("icon: %s", body)
	}
	_, h, body := s.do("GET", "/site.webmanifest", nil)
	var m struct{ Name string }
	if err := json.Unmarshal([]byte(body), &m); err != nil || m.Name != `Joe's "Fast" <b>&co 🚀` || h.Get("Content-Type") != "application/manifest+json" {
		t.Errorf("manifest: %v %q %v", err, m.Name, h)
	}
	if _, _, body := s.do("GET", "/icon-192.png", nil); true {
		if img, err := png.Decode(bytes.NewReader([]byte(body))); err != nil || img.Bounds().Dx() != 192 {
			t.Errorf("PNG icon: %v", err)
		}
	}
}

func TestBadBrand(t *testing.T) {
	for _, c := range []Config{{Accent: "green"}, {Accent: "#12345"}, {Accent: `#fff"`}, {SiteName: strings.Repeat("é", 41)}, {SiteName: "a\nb"}} {
		if c.tidyBrand() == nil {
			t.Errorf("accepted %+v", c)
		}
	}
	c := Config{Accent: "#Fa0", SiteName: strings.Repeat("é", 40)}
	if err := c.tidyBrand(); err != nil || c.Accent != "#ffaa00" {
		t.Errorf("%v %s", err, c.Accent)
	}
}

func TestStatusPage(t *testing.T) {
	g := newRegistry(Limits{MaxTests: 1, DailyBytes: 10e9})
	id, _ := g.begin("a", time.Now())
	g.begin("b", time.Now()) // refused: full
	g.sent.Add(2_500_000_000)
	g.tests[id].received.Add(1)
	g.finish(id)
	g.begin("a", time.Now())
	w := httptest.NewRecorder()
	privateHandler(g, "A & B").ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
	body := strings.Join(strings.Fields(w.Body.String()), " ")
	for _, want := range []string{"A &amp; B: status", "Running now</th><td>1 of 1", "Tests today</th><td>2", "2.5 GB of 10.0 GB (25%)", "Finished</th><td>1", "Stopped or failed</th><td>0", "server full</th><td>1"} {
		if !strings.Contains(body, want) {
			t.Errorf("status page lacks %q in %s", want, body)
		}
	}
	w = httptest.NewRecorder()
	if privateHandler(g, "x").ServeHTTP(w, httptest.NewRequest("GET", "/other", nil)); w.Code != http.StatusNotFound {
		t.Errorf("unknown page: %d", w.Code)
	}
}
