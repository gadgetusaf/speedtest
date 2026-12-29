package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"image/color"
	"image/png"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
)

// What happens to the page's files over time: repeat visits, new versions,
// broken connections, many visitors at once, and a start that goes wrong.

const (
	srvassetsSequenceYear  = "public, max-age=31536000, immutable"
	srvassetsSequenceAgent = "srvassetsSequence_FAIL" // tells a copy of this program how to fail
)

// srvassetsSequenceScript is long, compresses well and never repeats, so a
// piece from the wrong place shows.
func srvassetsSequenceScript(version string) string {
	var b strings.Builder
	for i := range 800 {
		fmt.Fprintf(&b, "%s line %d;\n", version, i)
	}
	return b.String()
}

func srvassetsSequenceFiles(files map[string]string) fstest.MapFS {
	out := fstest.MapFS{}
	for name, data := range files {
		out[name] = &fstest.MapFile{Data: []byte(data)}
	}
	return out
}

func srvassetsSequenceSite(files map[string]string) http.Handler {
	h, _ := newHandler(srvassetsSequenceFiles(files), Config{})
	return h
}

func srvassetsSequenceDo(h http.Handler, method, path string, headers ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, nil)
	for i := 0; i < len(headers); i += 2 {
		r.Header.Add(headers[i], headers[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func srvassetsSequenceGet(h http.Handler, path string, headers ...string) *httptest.ResponseRecorder {
	return srvassetsSequenceDo(h, "GET", path, headers...)
}

func srvassetsSequenceUnzip(data []byte) (string, error) {
	z, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return "", err
	}
	b, err := io.ReadAll(z)
	return string(b), err
}

// srvassetsSequenceWhole checks for a complete, uncompressed answer.
func srvassetsSequenceWhole(t *testing.T, what string, w *httptest.ResponseRecorder, want string) {
	t.Helper()
	if w.Code != http.StatusOK || w.Header().Get("Content-Encoding") != "" || w.Body.String() != want {
		t.Errorf("%s: got %d, encoding %q, %d bytes starting %.30q; want 200, plain, %d bytes starting %.30q",
			what, w.Code, w.Header().Get("Content-Encoding"), w.Body.Len(), w.Body.String(), len(want), want)
	}
}

func srvassetsSequenceHeaders(t *testing.T, what string, w *httptest.ResponseRecorder, want map[string]string) {
	t.Helper()
	for _, name := range slices.Sorted(maps.Keys(want)) {
		if got := w.Header().Get(name); got != want[name] {
			t.Errorf("%s: %s is %q, want %q", what, name, got, want[name])
		}
	}
}

func TestSequenceRepeatVisit_srvassetsSequence(t *testing.T) {
	v1, v2 := srvassetsSequenceScript("one"), srvassetsSequenceScript("two")
	old := srvassetsSequenceSite(map[string]string{"index.js": v1, "assets/a-1.js": v1})
	upgraded := srvassetsSequenceSite(map[string]string{"index.js": v2})
	tag := srvassetsSequenceGet(old, "/index.js").Header().Get("ETag")

	t.Run("plain copy kept, compressed one now accepted", func(t *testing.T) {
		w := srvassetsSequenceGet(old, "/index.js", "Accept-Encoding", "gzip", "If-None-Match", tag)
		got, err := srvassetsSequenceUnzip(w.Body.Bytes())
		if w.Code != http.StatusOK || w.Header().Get("Content-Encoding") != "gzip" || err != nil || got != v1 {
			t.Errorf("got %d, encoding %q, error %v, %d bytes unzipped; want 200, gzip, %d bytes", w.Code, w.Header().Get("Content-Encoding"), err, len(got), len(v1))
		}
	})
	t.Run("tag weakened by a proxy", func(t *testing.T) {
		if w := srvassetsSequenceGet(old, "/index.js", "If-None-Match", "W/"+tag); w.Code != http.StatusNotModified || w.Body.Len() != 0 {
			t.Errorf("If-None-Match W/%s: got %d with %d bytes, want 304 with none", tag, w.Code, w.Body.Len())
		}
	})
	t.Run("cache holds several versions", func(t *testing.T) {
		newTag := srvassetsSequenceGet(upgraded, "/index.js").Header().Get("ETag")
		w := srvassetsSequenceGet(upgraded, "/index.js", "If-None-Match", tag+", "+newTag)
		if w.Code != http.StatusNotModified || w.Header().Get("ETag") != newTag {
			t.Errorf("got %d %s, want 304 %s", w.Code, w.Header().Get("ETag"), newTag)
		}
	})
	t.Run("upgraded since", func(t *testing.T) {
		srvassetsSequenceWhole(t, "old tag after an upgrade", srvassetsSequenceGet(upgraded, "/index.js", "If-None-Match", tag), v2)
	})
	t.Run("rolled back since", func(t *testing.T) {
		newTag := srvassetsSequenceGet(upgraded, "/index.js").Header().Get("ETag")
		back := srvassetsSequenceSite(map[string]string{"index.js": v1})
		srvassetsSequenceWhole(t, "upgraded tag after a rollback", srvassetsSequenceGet(back, "/index.js", "If-None-Match", newTag), v1)
		if w := srvassetsSequenceGet(back, "/index.js", "If-None-Match", tag); w.Code != http.StatusNotModified {
			t.Errorf("a copy from before the upgrade: got %d, want 304", w.Code)
		}
	})
	t.Run("clock a year ahead", func(t *testing.T) {
		// Dates can't be trusted on either side, so only the content's tag may count.
		files := srvassetsSequenceFiles(map[string]string{"index.js": v2})
		files["index.js"].ModTime = time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
		h, _ := newHandler(files, Config{})
		w := srvassetsSequenceGet(h, "/index.js", "If-Modified-Since", "Fri, 01 Jan 2100 00:00:00 GMT")
		srvassetsSequenceWhole(t, "If-Modified-Since in 2100", w, v2)
		srvassetsSequenceHeaders(t, "answer", w, map[string]string{"Last-Modified": ""})
	})
	t.Run("not modified renews the cached copy", func(t *testing.T) {
		first := srvassetsSequenceGet(old, "/assets/a-1.js", "Accept-Encoding", "gzip")
		w := srvassetsSequenceGet(old, "/assets/a-1.js", "Accept-Encoding", "gzip", "If-None-Match", first.Header().Get("ETag"))
		if w.Code != http.StatusNotModified {
			t.Fatalf("got %d, want 304", w.Code)
		}
		srvassetsSequenceHeaders(t, "304", w, map[string]string{"Cache-Control": srvassetsSequenceYear, "Vary": "Accept-Encoding", "ETag": first.Header().Get("ETag")})
	})
	t.Run("HEAD before GET", func(t *testing.T) {
		w := srvassetsSequenceDo(old, "HEAD", "/index.js")
		if w.Code != http.StatusOK || w.Body.Len() != 0 {
			t.Errorf("HEAD: got %d with %d bytes, want 200 with none", w.Code, w.Body.Len())
		}
		srvassetsSequenceHeaders(t, "HEAD", w, map[string]string{"ETag": tag, "Content-Length": fmt.Sprint(len(v1))})
		srvassetsSequenceWhole(t, "GET after HEAD", srvassetsSequenceGet(old, "/index.js"), v1)
	})
	t.Run("visitors with and without gzip take turns", func(t *testing.T) {
		for i, encoding := range []string{"gzip", "identity", "gzip", "identity"} {
			w := srvassetsSequenceGet(old, "/index.js", "Accept-Encoding", encoding)
			got, want := w.Header().Get("Content-Encoding"), strings.TrimPrefix(encoding, "identity")
			body := w.Body.String()
			if got == "gzip" {
				body, _ = srvassetsSequenceUnzip(w.Body.Bytes())
			}
			if got != want || body != v1 || w.Header().Get("Vary") != "Accept-Encoding" {
				t.Errorf("visit %d (%s): encoding %q, Vary %q, right content %v", i+1, encoding, got, w.Header().Get("Vary"), body == v1)
			}
		}
	})
	t.Run("proxy splits Accept-Encoding over two lines", func(t *testing.T) {
		for second, want := range map[string]string{"gzip": "gzip", "gzip;q=0": ""} {
			w := srvassetsSequenceGet(old, "/index.js", "Accept-Encoding", "br", "Accept-Encoding", second)
			if got := w.Header().Get("Content-Encoding"); got != want {
				t.Errorf("br, then %s: encoding %q, want %q", second, got, want)
			}
		}
	})
}

// srvassetsSequenceTags returns the tag of every file, plain and compressed.
func srvassetsSequenceTags(t *testing.T, files fs.FS, c Config) map[string]string {
	t.Helper()
	if err := c.tidyBrand(); err != nil {
		t.Fatal(err)
	}
	h, _ := newHandler(files, c)
	tags := map[string]string{}
	for _, path := range []string{"/", "/index.js", "/icon.svg", "/icon-180.png", "/icon-192.png", "/icon-512.png", "/site.webmanifest"} {
		plain, zipped := srvassetsSequenceGet(h, path), srvassetsSequenceGet(h, path, "Accept-Encoding", "gzip")
		if plain.Code != http.StatusOK || zipped.Code != http.StatusOK || plain.Header().Get("ETag") == "" {
			t.Fatalf("%s: got %d and %d, tag %q", path, plain.Code, zipped.Code, plain.Header().Get("ETag"))
		}
		tags[path] = plain.Header().Get("ETag") + " " + zipped.Header().Get("ETag")
	}
	return tags
}

// Browsers keep these files and ask by tag, so a restart must change the tags
// of what looks different now, and of nothing else.
func TestSequenceRestart_srvassetsSequence(t *testing.T) {
	files := realPage(t)
	files["index.js"] = &fstest.MapFile{Data: []byte(srvassetsSequenceScript("app"))}
	before := srvassetsSequenceTags(t, files, Config{})
	for _, c := range []struct {
		name   string
		config Config
		want   []string
	}{
		{"nothing changed", Config{}, nil},
		{"new name", Config{SiteName: "Joe's test"}, []string{"/", "/site.webmanifest"}},
		{"new color", Config{Accent: "#0a7d4f"}, []string{"/", "/icon-180.png", "/icon-192.png", "/icon-512.png", "/icon.svg"}},
		{"busy ping hidden", Config{HideBusyPing: true}, []string{"/"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			after := srvassetsSequenceTags(t, files, c.config)
			var changed []string
			for _, path := range slices.Sorted(maps.Keys(before)) {
				if before[path] != after[path] {
					changed = append(changed, path)
				}
			}
			if !slices.Equal(changed, c.want) {
				t.Errorf("changed: %q, want %q", changed, c.want)
			}
		})
	}
	t.Run("back to the usual look", func(t *testing.T) {
		if after := srvassetsSequenceTags(t, files, Config{}); !maps.Equal(before, after) {
			t.Errorf("an earlier name or color stayed:\n%v\nwant\n%v", after, before)
		}
	})
}

func TestSequenceDeploy_srvassetsSequence(t *testing.T) {
	t.Run("new file asked for before its server is up", func(t *testing.T) {
		// Kept for a year, this 404 would break the page long after the upgrade.
		old := srvassetsSequenceSite(map[string]string{"assets/a-1.js": "one"})
		w := srvassetsSequenceGet(old, "/assets/a-2.js")
		if w.Code != http.StatusNotFound {
			t.Errorf("before: got %d, want 404", w.Code)
		}
		srvassetsSequenceHeaders(t, "before", w, map[string]string{"Cache-Control": "no-store, no-transform", "ETag": ""})
		w = srvassetsSequenceGet(srvassetsSequenceSite(map[string]string{"assets/a-2.js": "two"}), "/assets/a-2.js")
		srvassetsSequenceWhole(t, "after", w, "two")
		srvassetsSequenceHeaders(t, "after", w, map[string]string{"Cache-Control": srvassetsSequenceYear})
	})
	t.Run("files replaced under a running server", func(t *testing.T) {
		files := srvassetsSequenceFiles(map[string]string{"index.js": "first version", "privacy.html": "first policy"})
		h, _ := newHandler(files, Config{})
		tag := srvassetsSequenceGet(h, "/index.js").Header().Get("ETag")
		copy(files["index.js"].Data, "XXXXX")
		copy(files["privacy.html"].Data, "XXXXX")
		w := srvassetsSequenceGet(h, "/index.js")
		srvassetsSequenceWhole(t, "script", w, "first version")
		srvassetsSequenceHeaders(t, "script", w, map[string]string{"ETag": tag})
		srvassetsSequenceWhole(t, "policy", srvassetsSequenceGet(h, "/privacy"), "first policy")
	})
	t.Run("leftovers of an older build", func(t *testing.T) {
		h, _ := newHandler(srvassetsSequenceFiles(map[string]string{"icon-192.png": "old icon", "site.webmanifest": `{"name":"Old"}`}), Config{SiteName: "New"})
		if img, err := png.Decode(srvassetsSequenceGet(h, "/icon-192.png").Body); err != nil || img.Bounds().Dx() != 192 {
			t.Errorf("icon-192.png isn't the drawn icon: %v", err)
		}
		var m struct{ Name string }
		if err := json.Unmarshal(srvassetsSequenceGet(h, "/site.webmanifest").Body.Bytes(), &m); err != nil || m.Name != "New" {
			t.Errorf("manifest: name %q, error %v; want New", m.Name, err)
		}
	})
	t.Run("started before the page was built", func(t *testing.T) {
		h := srvassetsSequenceSite(map[string]string{".gitkeep": ""})
		for _, path := range []string{"/", "/privacy"} {
			w := srvassetsSequenceGet(h, path)
			if w.Code != http.StatusNotFound {
				t.Errorf("%s: got %d, want 404", path, w.Code)
			}
			srvassetsSequenceHeaders(t, path, w, map[string]string{"Cache-Control": "no-store, no-transform"})
		}
		srvassetsSequenceWhole(t, "/healthz", srvassetsSequenceGet(h, "/healthz"), "ok\n")
	})
}

// srvassetsSequenceCut is a connection that breaks after some bytes.
type srvassetsSequenceCut struct {
	*httptest.ResponseRecorder
	left int
}

func (c *srvassetsSequenceCut) Write(b []byte) (int, error) {
	n := min(len(b), c.left)
	c.left -= n
	c.ResponseRecorder.Write(b[:n])
	if n < len(b) {
		return n, errors.New("connection reset")
	}
	return n, nil
}

func TestSequenceResume_srvassetsSequence(t *testing.T) {
	v1, v2 := srvassetsSequenceScript("one"), srvassetsSequenceScript("two")
	h := srvassetsSequenceSite(map[string]string{"assets/a.js": v1})
	upgraded := srvassetsSequenceSite(map[string]string{"assets/a.js": v2})
	const path = "/assets/a.js"
	plainTag := srvassetsSequenceGet(h, path).Header().Get("ETag")
	zipped := srvassetsSequenceGet(h, path, "Accept-Encoding", "gzip")
	zippedTag := zipped.Header().Get("ETag")

	t.Run("end fetched before the start", func(t *testing.T) {
		end := srvassetsSequenceGet(h, path, "Range", "bytes=1000-", "If-Range", plainTag)
		start := srvassetsSequenceGet(h, path, "Range", "bytes=0-999", "If-Range", plainTag)
		if start.Code != http.StatusPartialContent || end.Code != http.StatusPartialContent || start.Body.String()+end.Body.String() != v1 {
			t.Errorf("got %d and %d with %d+%d bytes, want 206 twice and %d bytes that fit", start.Code, end.Code, start.Body.Len(), end.Body.Len(), len(v1))
		}
		srvassetsSequenceHeaders(t, "end", end, map[string]string{"Content-Range": fmt.Sprintf("bytes 1000-%d/%d", len(v1)-1, len(v1)), "ETag": plainTag})
	})
	t.Run("compressed download continued", func(t *testing.T) {
		cut := &srvassetsSequenceCut{httptest.NewRecorder(), 100}
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("Accept-Encoding", "gzip")
		h.ServeHTTP(cut, r)
		rest := srvassetsSequenceGet(h, path, "Accept-Encoding", "gzip", "Range", "bytes=100-", "If-Range", cut.Header().Get("ETag"))
		if rest.Code != http.StatusPartialContent || rest.Header().Get("Content-Encoding") != "gzip" {
			t.Errorf("rest: got %d, encoding %q; want 206, gzip", rest.Code, rest.Header().Get("Content-Encoding"))
		}
		if got, err := srvassetsSequenceUnzip(append(cut.Body.Bytes(), rest.Body.Bytes()...)); err != nil || got != v1 {
			t.Errorf("the two parts don't make the file: %v, %d bytes, want %d", err, len(got), len(v1))
		}
	})
	t.Run("upgraded in between", func(t *testing.T) {
		w := srvassetsSequenceGet(upgraded, path, "Range", "bytes=1000-", "If-Range", plainTag)
		srvassetsSequenceWhole(t, "rest of the old version", w, v2)
	})
	t.Run("began compressed, continued plain", func(t *testing.T) {
		w := srvassetsSequenceGet(h, path, "Accept-Encoding", "identity", "Range", "bytes=100-", "If-Range", zippedTag)
		srvassetsSequenceWhole(t, "rest of the compressed copy", w, v1)
	})
	t.Run("file got shorter", func(t *testing.T) {
		short := srvassetsSequenceSite(map[string]string{"assets/a.js": strings.Repeat("a", 500)})
		w := srvassetsSequenceGet(short, path, "Accept-Encoding", "gzip", "Range", "bytes=9000-")
		if w.Code != http.StatusRequestedRangeNotSatisfiable {
			t.Errorf("got %d, want 416", w.Code)
		}
		// The error is neither compressed nor worth keeping for a year.
		if h := w.Header(); h.Get("Content-Encoding") != "" || strings.Contains(h.Get("Cache-Control"), "max-age") {
			t.Errorf("416: encoding %q, Cache-Control %q", h.Get("Content-Encoding"), h.Get("Cache-Control"))
		}
		srvassetsSequenceWhole(t, "starting over", srvassetsSequenceGet(short, path), strings.Repeat("a", 500))
	})
	t.Run("next visitor after a broken connection", func(t *testing.T) {
		cut := &srvassetsSequenceCut{httptest.NewRecorder(), 700}
		h.ServeHTTP(cut, httptest.NewRequest("GET", path, nil))
		if got := cut.Body.String(); got != v1[:700] {
			t.Errorf("before the break: %d bytes, want the first 700", len(got))
		}
		srvassetsSequenceWhole(t, "next visitor", srvassetsSequenceGet(h, path), v1)
	})
	t.Run("protected at every step", func(t *testing.T) {
		for _, c := range []struct {
			path    string
			headers []string
			status  int
		}{
			{path, nil, 200}, {path, []string{"Range", "bytes=0-9"}, 206}, {path, []string{"If-None-Match", plainTag}, 304},
			{"/assets/gone.js", nil, 404}, {path, []string{"Range", "bytes=999999-"}, 416},
		} {
			w := srvassetsSequenceGet(h, c.path, c.headers...)
			if w.Code != c.status {
				t.Errorf("%s %q: got %d, want %d", c.path, c.headers, w.Code, c.status)
			}
			srvassetsSequenceHeaders(t, fmt.Sprint(c.status), w, map[string]string{"Content-Security-Policy": contentPolicy, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"})
		}
	})
}

func TestSequenceAtOnce_srvassetsSequence(t *testing.T) {
	t.Run("one file, compressed and plain", func(t *testing.T) {
		script := srvassetsSequenceScript("busy")
		h := srvassetsSequenceSite(map[string]string{"index.js": script})
		var wg sync.WaitGroup
		for i := range 40 {
			wg.Go(func() {
				encoding := []string{"gzip", "identity"}[i%2]
				w := srvassetsSequenceGet(h, "/index.js", "Accept-Encoding", encoding)
				body := w.Body.String()
				if i%2 == 0 {
					body, _ = srvassetsSequenceUnzip(w.Body.Bytes())
				}
				if body != script {
					t.Errorf("visitor %d (%s): got %d bytes, want %d", i, encoding, len(body), len(script))
				}
			})
		}
		wg.Wait()
	})
	t.Run("privacy policy", func(t *testing.T) {
		h, _ := newHandler(srvassetsSequenceFiles(map[string]string{"privacy.html": "Run by {{.Operator}}."}), Config{Operator: "Ann"})
		var wg sync.WaitGroup
		for i := range 20 {
			wg.Go(func() {
				srvassetsSequenceWhole(t, fmt.Sprint("visitor ", i), srvassetsSequenceGet(h, "/privacy"), "Run by Ann.")
			})
		}
		wg.Wait()
	})
	t.Run("sites with other names start together", func(t *testing.T) {
		files := srvassetsSequenceFiles(map[string]string{"index.html": titleTag, "privacy.html": "{{.Name}}"})
		var wg sync.WaitGroup
		for i := range 6 {
			wg.Go(func() {
				name := fmt.Sprint("Site ", i)
				h, _ := newHandler(files, Config{SiteName: name})
				srvassetsSequenceWhole(t, name+" page", srvassetsSequenceGet(h, "/"), "<title>"+name+"</title>")
				srvassetsSequenceWhole(t, name+" policy", srvassetsSequenceGet(h, "/privacy"), name)
			})
		}
		wg.Wait()
	})
	t.Run("icons in several colors", func(t *testing.T) {
		var wg sync.WaitGroup
		for i := range 24 {
			wg.Go(func() {
				v := uint8(0x21 + i%3)
				srvassetsSequenceIcon(t, 20, fmt.Sprintf("#%02x4060", v), color.RGBA{v, 0x40, 0x60, 255})
			})
		}
		wg.Wait()
	})
}

// srvassetsSequenceIcon checks the size of a drawn icon, and its tile's color in the corner.
func srvassetsSequenceIcon(t *testing.T, size int, accent string, want color.RGBA) {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(iconPNG(size, accent)))
	if err != nil {
		t.Errorf("%d %q: %v", size, accent, err)
		return
	}
	if got := color.RGBAModel.Convert(img.At(0, 0)); got != want || img.Bounds().Dx() != size || img.Bounds().Dy() != size {
		t.Errorf("%d %q: corner %v, size %v; want %v, %d", size, accent, got, img.Bounds().Size(), want, size)
	}
}

func TestSequenceIcons_srvassetsSequence(t *testing.T) {
	t.Run("sizes and colors asked for in turn", func(t *testing.T) {
		usual, blue := color.RGBA{0x19, 0x19, 0x19, 255}, color.RGBA{0x10, 0x20, 0xc0, 255}
		for range 2 { // drawn, then remembered
			srvassetsSequenceIcon(t, 18, "", usual)
			srvassetsSequenceIcon(t, 18, "#1020c0", blue)
			srvassetsSequenceIcon(t, 26, "#1020c0", blue)
			srvassetsSequenceIcon(t, 26, "", usual)
		}
	})
	t.Run("drawn again after a restart", func(t *testing.T) {
		first := iconPNG(22, "#123456")
		found := false
		drawnIcons.Range(func(k, _ any) bool {
			if fmt.Sprint(k) == "{22 #123456}" {
				drawnIcons.Delete(k)
				found = true
			}
			return true
		})
		if !found {
			t.Fatal("the drawn icon wasn't remembered")
		}
		if !bytes.Equal(first, iconPNG(22, "#123456")) {
			t.Error("the same icon came out different, so every visitor fetches it again")
		}
	})
	t.Run("each color replaced only once", func(t *testing.T) {
		// These accents are also colors of the usual icon, so replacing one color
		// after another would change the tile twice.
		svg := realPage(t)["icon.svg"].Data
		for _, c := range []struct{ accent, track, ink string }{
			{"#474747", "#878787", "#ffffff"},
			{"#338ced", "#215b9a", "#000000"},
			{"#efefef", "#9b9b9b", "#000000"},
		} {
			got := string(iconSVG(svg, c.accent))
			for _, want := range []string{`rx="14" fill="` + c.accent + `"`, `<path stroke="` + c.track + `" d="M16.1`, `<path stroke="` + c.ink + `" d="M16.1`, `<path stroke="` + c.ink + `" stroke-width="5"`} {
				if strings.Count(got, want) != 1 {
					t.Errorf("%s: want one %s in %s", c.accent, want, got)
				}
			}
		}
	})
}

// srvassetsSequenceBroken is a disk on which one file or folder fails.
type srvassetsSequenceBroken struct {
	fstest.MapFS
	name, how string
}

var srvassetsSequenceErr = errors.New("disk failed")

func (b srvassetsSequenceBroken) Open(name string) (fs.File, error) {
	if name == b.name && b.how == "open" {
		return nil, &fs.PathError{Op: "open", Path: name, Err: srvassetsSequenceErr}
	}
	f, err := b.MapFS.Open(name)
	if name == b.name && b.how == "read" && err == nil {
		return &srvassetsSequenceHalf{File: f}, nil
	}
	return f, err
}

func (b srvassetsSequenceBroken) Stat(name string) (fs.FileInfo, error) {
	return fs.Stat(struct{ fs.FS }{b}, name)
}

func (b srvassetsSequenceBroken) ReadFile(name string) ([]byte, error) {
	return fs.ReadFile(struct{ fs.FS }{b}, name) // by way of Open
}

func (b srvassetsSequenceBroken) ReadDir(name string) ([]fs.DirEntry, error) {
	entries, err := b.MapFS.ReadDir(name)
	if name == b.name && b.how == "list" {
		return entries[:1], &fs.PathError{Op: "readdir", Path: name, Err: srvassetsSequenceErr}
	}
	return entries, err
}

// srvassetsSequenceHalf gives three bytes and then an error.
type srvassetsSequenceHalf struct {
	fs.File
	read bool
}

func (h *srvassetsSequenceHalf) Read(b []byte) (int, error) {
	if h.read {
		return 0, srvassetsSequenceErr
	}
	h.read = true
	return h.File.Read(b[:3])
}

// A server that starts with part of the page would look fine and be broken, so
// it must stop and say why. That ends the process, hence the second one.
func TestSequenceBrokenStart_srvassetsSequence(t *testing.T) {
	files := srvassetsSequenceFiles(map[string]string{"index.html": "home", "index.js": "script", "assets/a.js": "a longer script", "assets/b.js": "b"})
	for _, c := range []struct{ name, file, how, want string }{
		{"file gone after listing", "index.js", "open", "open index.js: disk failed\n"},
		{"file ends halfway", "assets/a.js", "read", "disk failed\n"},
		{"folder listed halfway", "assets", "list", "readdir assets: disk failed\n"},
		{"no folder at all", ".", "open", "open .: disk failed\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if os.Getenv(srvassetsSequenceAgent) != "" {
				assets(srvassetsSequenceBroken{files, c.file, c.how}, Config{})
				return
			}
			cmd := exec.Command(os.Args[0], "-test.run=^TestSequenceBrokenStart_srvassetsSequence$/^"+strings.ReplaceAll(c.name, " ", "_")+"$")
			cmd.Env = append(os.Environ(), srvassetsSequenceAgent+"=1", "GORACE=atexit_sleep_ms=0")
			var stderr bytes.Buffer
			cmd.Stderr = &stderr
			err := cmd.Run()
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != 1 {
				t.Errorf("ended with %v, want exit status 1", err)
			}
			// The log puts the date and time first: 2006/01/02 15:04:05.
			if got := stderr.String(); len(got) < 20 || got[20:] != c.want {
				t.Errorf("said %q, want a time and %q", got, c.want)
			}
		})
	}
	t.Run("hidden file that can't be read", func(t *testing.T) {
		all := maps.Clone(files)
		all[".gitkeep"] = &fstest.MapFile{}
		h := assets(srvassetsSequenceBroken{all, ".gitkeep", "open"}, Config{})
		srvassetsSequenceWhole(t, "/", srvassetsSequenceGet(h, "/"), "home")
		srvassetsSequenceWhole(t, "/assets/b.js", srvassetsSequenceGet(h, "/assets/b.js"), "b")
	})
	// Found at the start, and not by the first visitor to open the policy.
	for name, text := range map[string]string{
		"policy with a typo":        "Run by {{.Operator}. {{if}}",
		"policy that stops halfway": "Run by {{.Operator}}. {{.Operator.Phone}}",
	} {
		t.Run(name, func(t *testing.T) {
			defer func() {
				if recover() == nil {
					t.Errorf("the server started with the policy %q", text)
				}
			}()
			privacyPage(srvassetsSequenceFiles(map[string]string{"privacy.html": text}), Config{Operator: "Ann"})
		})
	}
}

func TestSequencePrivacy_srvassetsSequence(t *testing.T) {
	t.Run("old address leads to the finished policy", func(t *testing.T) {
		h, _ := newHandler(realPage(t), Config{Operator: "Ann"})
		path := "/x/../privacy.html"
		var steps []string
		for range 5 {
			w := srvassetsSequenceGet(h, path)
			if w.Code == http.StatusOK {
				if body := w.Body.String(); strings.Contains(body, "{{") || !strings.Contains(body, "<p>Ann.</p>") {
					t.Error("the policy isn't filled in")
				}
				break
			}
			path = w.Header().Get("Location")
			steps = append(steps, path)
		}
		if want := []string{"/privacy.html", "/privacy"}; !slices.Equal(steps, want) {
			t.Errorf("went by way of %q, want %q", steps, want)
		}
	})
	t.Run("server set up again", func(t *testing.T) {
		files := realPage(t)
		policy := func(c Config) string {
			h, _ := newHandler(files, c)
			return strings.Join(strings.Fields(srvassetsSequenceGet(h, "/privacy").Body.String()), " ")
		}
		full := []string{"<p>Ann. Contact: <a href=\"mailto:ann@example.com\">ann@example.com</a>.</p>", "hosted by Hostco, Finland.", "kept for 7 days.", "up to about an hour after your last test."}
		bare := []string{"hasn't added their details yet.", "The company that hosts the server carries", "We never write your address to disk", "for a few minutes at most."}
		all := Config{Limits: Limits{PerHour: 30}, TrustProxy: true, Operator: "Ann", Contact: "ann@example.com", Hosting: "Hostco, Finland", ProxyLogs: "7 days"}
		for i, step := range []struct {
			config     Config
			has, lacks []string
		}{{all, full, bare}, {Config{}, bare, full}, {all, full, bare}} {
			body := policy(step.config)
			for _, s := range step.has {
				if !strings.Contains(body, s) {
					t.Errorf("start %d: the policy lacks %q", i+1, s)
				}
			}
			for _, s := range step.lacks {
				if strings.Contains(body, s) {
					t.Errorf("start %d: the policy says %q", i+1, s)
				}
			}
		}
	})
}

func TestSequenceTidy_srvassetsSequence(t *testing.T) {
	t.Run("twice is the same as once", func(t *testing.T) {
		c := Config{SiteName: "\t A &amp; B ", Accent: "Fa0"}
		for i := range 2 {
			if err := c.tidyBrand(); err != nil || c.SiteName != "A &amp; B" || c.Accent != "#ffaa00" {
				t.Errorf("time %d: %q %q %v, want \"A &amp; B\" \"#ffaa00\"", i+1, c.SiteName, c.Accent, err)
			}
		}
		// Escaped where it is shown, once in each place.
		h, _ := newHandler(srvassetsSequenceFiles(map[string]string{"index.html": titleTag, "privacy.html": "{{.Name}}"}), Config{SiteName: c.SiteName})
		srvassetsSequenceWhole(t, "page", srvassetsSequenceGet(h, "/"), "<title>A &amp;amp; B</title>")
		srvassetsSequenceWhole(t, "policy", srvassetsSequenceGet(h, "/privacy"), "A &amp;amp; B")
	})
	t.Run("corrected after a mistake", func(t *testing.T) {
		c := Config{SiteName: "Joe", Accent: "#12345"}
		if err := c.tidyBrand(); err == nil || err.Error() != "-accent must be a hex color such as #0a7d4f" || c.Accent != "#12345" {
			t.Errorf("#12345: error %v, accent now %q", err, c.Accent)
		}
		c.Accent += "F"
		if err := c.tidyBrand(); err != nil || c.Accent != "#12345f" || c.SiteName != "Joe" {
			t.Errorf("#12345F: %q %q %v", c.SiteName, c.Accent, err)
		}
	})
	t.Run("space around the name goes before the checks", func(t *testing.T) {
		want := strings.Repeat("é", maxSiteName)
		for _, pad := range []string{"     ", "\r\n"} {
			c := Config{SiteName: pad + want + pad}
			if err := c.tidyBrand(); err != nil || c.SiteName != want {
				t.Errorf("%q: got %q, %v", pad+want+pad, c.SiteName, err)
			}
		}
	})
}
