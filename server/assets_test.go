package main

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"testing/fstest"
)

// Reads the real page, so that renaming the tag on one side is noticed.
func TestHideBusyPing(t *testing.T) {
	page, err := os.ReadFile("../web/index.html")
	if err != nil {
		t.Fatal(err)
	}
	for hide, want := range map[bool]string{false: busyPingShown, true: busyPingHidden} {
		_, _, body := serve(t, Config{HideBusyPing: hide}, fstest.MapFS{"index.html": {Data: page}}).do("GET", "/", nil)
		if !strings.Contains(body, want) {
			t.Errorf("hide=%v: the page lacks %s", hide, want)
		}
	}
}

func TestAssets(t *testing.T) {
	script := strings.Repeat("let speed = 1;\n", 500)
	c := serve(t, Config{}, fstest.MapFS{
		"index.html": {Data: []byte("<p>hi")}, "index.js": {Data: []byte(script)},
		"assets/worker-abc.js": {Data: []byte(script)}, ".gitkeep": {},
	})
	status, h, body := c.do("GET", "/index.js", nil, "Accept-Encoding", "br, gzip")
	if status != http.StatusOK || h.Get("Content-Encoding") != "gzip" || len(body) > len(script)/10 {
		t.Fatalf("not compressed: %d %v, %d bytes", status, h, len(body))
	}
	z, err := gzip.NewReader(bytes.NewReader([]byte(body)))
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := io.ReadAll(z); string(got) != script {
		t.Error("the content changed")
	}
	if !strings.HasPrefix(h.Get("Content-Type"), "text/javascript") || h.Get("Cache-Control") != "no-cache" {
		t.Errorf("headers: %v", h)
	}
	// A repeat visit costs nothing, and compressed and plain copies aren't mixed up.
	tag := h.Get("ETag")
	if status, _, body := c.do("GET", "/index.js", nil, "Accept-Encoding", "gzip", "If-None-Match", tag); status != http.StatusNotModified || body != "" {
		t.Errorf("unchanged file: %d", status)
	}
	for _, encoding := range []string{"identity", "gzip;q=0"} {
		if status, h, body := c.do("GET", "/index.js", nil, "Accept-Encoding", encoding, "If-None-Match", tag); status != http.StatusOK || h.Get("Content-Encoding") != "" || body != script {
			t.Errorf("%s: %d %v", encoding, status, h)
		}
	}
	if _, h, _ := c.do("GET", "/assets/worker-abc.js", nil); !strings.Contains(h.Get("Cache-Control"), "immutable") {
		t.Errorf("hashed file: %v", h)
	}
	if status, h, body := c.do("GET", "/", nil); status != http.StatusOK || body != "<p>hi" || !strings.HasPrefix(h.Get("Content-Type"), "text/html") {
		t.Errorf("home page: %d %s", status, body)
	}
	for _, path := range []string{"/.gitkeep", "/nope", "/assets/"} {
		if status, _, _ := c.do("GET", path, nil); status != http.StatusNotFound {
			t.Errorf("%s: %d", path, status)
		}
	}
}
