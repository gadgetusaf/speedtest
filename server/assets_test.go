package main

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/fstest"
)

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

// The page's build makes the Brotli files, so a build without them, or with odd ones, must work too.
func TestBrotli(t *testing.T) {
	script := strings.Repeat("let speed = 1;\n", 500)
	c := serve(t, Config{SiteName: "Mine"}, fstest.MapFS{
		"index.html": {Data: []byte("<title>Speed test</title>")}, "index.html.br": {Data: []byte("not filled in")},
		"icon.svg": {Data: []byte("<svg/>")}, "icon.svg.br": {Data: []byte("not filled in")},
		"assets/a-1.js": {Data: []byte(script)}, "assets/a-1.js.br": {Data: []byte("small script")},
		"assets/b-1.js": {Data: []byte(script)},
		"assets/c-1.js": {Data: []byte(script)}, "assets/c-1.js.br": {},
		"assets/alone.js.br": {Data: []byte("no such script")},
	})
	tags := map[string]string{}
	for _, accept := range []string{"gzip, deflate, br, zstd", "gzip", "identity", "br;q=0, gzip"} {
		status, h, body := c.do("GET", "/assets/a-1.js", nil, "Accept-Encoding", accept)
		want := map[string]string{"gzip, deflate, br, zstd": "br", "gzip": "gzip", "br;q=0, gzip": "gzip"}[accept]
		if status != 200 || h.Get("Content-Encoding") != want || h.Get("Vary") != "Accept-Encoding" || !strings.HasPrefix(h.Get("Content-Type"), "text/javascript") || !strings.Contains(h.Get("Cache-Control"), "immutable") {
			t.Errorf("%s: %d %v", accept, status, h)
		}
		if (body == "small script") != (want == "br") || (body == script) != (want == "") {
			t.Errorf("%s: the wrong copy, %d bytes", accept, len(body))
		}
		if other, ok := tags[h.Get("ETag")]; ok && other != want {
			t.Errorf("%q and %q share the tag %s", want, other, h.Get("ETag"))
		}
		tags[h.Get("ETag")] = want
		if status, _, body := c.do("GET", "/assets/a-1.js", nil, "Accept-Encoding", accept, "If-None-Match", h.Get("ETag")); status != http.StatusNotModified || body != "" {
			t.Errorf("%s, unchanged: %d", accept, status)
		}
	}
	if len(tags) != 3 {
		t.Errorf("one tag for each copy, not %v", tags)
	}
	// Files without one, with an empty one, and those filled in here stay with gzip.
	for _, path := range []string{"/assets/b-1.js", "/assets/c-1.js", "/", "/icon.svg"} {
		status, h, body := c.do("GET", path, nil, "Accept-Encoding", "br, gzip")
		if status != 200 || h.Get("Content-Encoding") == "br" || body == "" || body == "not filled in" {
			t.Errorf("%s: %d %v", path, status, h)
		}
	}
	for _, path := range []string{"/assets/a-1.js.br", "/assets/c-1.js.br", "/assets/alone.js.br", "/assets/alone.js", "/index.html.br", "/.br", "/icon.svg.br"} {
		if status, _, _ := c.do("GET", path, nil); status != http.StatusNotFound {
			t.Errorf("%s can be had: %d", path, status)
		}
	}
}
