package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"image/png"
	"io"
	"io/fs"
	"math"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"unicode"
)

const (
	srvassetsHostileNameError   = "-site-name must be one line of at most 40 characters"
	srvassetsHostileAccentError = "-accent must be a hex color such as #0a7d4f"
)

func srvassetsHostileRand() *rand.Rand { return rand.New(rand.NewPCG(7, 2026)) }

// srvassetsHostileGet asks a handler directly, for a path that is already decoded.
func srvassetsHostileGet(h http.Handler, path string, headers ...string) *httptest.ResponseRecorder {
	r := &http.Request{Method: "GET", URL: &url.URL{Path: path}, Header: http.Header{}, Host: "example.com"}
	for i := 0; i < len(headers); i += 2 {
		r.Header.Add(headers[i], headers[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func srvassetsHostileUnzip(t *testing.T, label string, data []byte) []byte {
	t.Helper()
	z, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("%s: not gzip: %v", label, err)
	}
	out, err := io.ReadAll(z)
	if err != nil {
		t.Fatalf("%s: damaged gzip: %v", label, err)
	}
	return out
}

func srvassetsHostileNoise(r *rand.Rand, n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(r.Uint32())
	}
	return b
}

// ---- Settings ----

func TestHostileNames_srvassets(t *testing.T) {
	for _, tc := range []struct{ name, in, want, err string }{
		{"only wide and no-break spaces", "\u3000\u00a0\u2003\t\n", "Speed test", ""},
		{"line separator in the middle", "Fast\u2028net", "", srvassetsHostileNameError},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := Config{SiteName: tc.in}
			err := c.tidyBrand()
			if tc.err != "" {
				if err == nil || err.Error() != tc.err {
					t.Errorf("%q: got error %v, want %s", tc.in, err, tc.err)
				}
				return
			}
			if err != nil || c.SiteName != tc.want {
				t.Errorf("%q: got %q, %v; want %q", tc.in, c.SiteName, err, tc.want)
			}
		})
	}
}

func TestHostileAccents_srvassets(t *testing.T) {
	for _, tc := range []struct{ name, in string }{
		{"line break after a good color", "#0a7d4f\n"},
		{"four digits", "#0a7f"},
		{"full-width digits", "#\uff11\uff12\uff13"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := Config{Accent: tc.in}
			if err := c.tidyBrand(); err == nil || err.Error() != srvassetsHostileAccentError {
				t.Errorf("%q: got error %v and accent %q, want %s", tc.in, err, c.Accent, srvassetsHostileAccentError)
			}
		})
	}
	t.Run("every accepted color has one form", func(t *testing.T) {
		r := srvassetsHostileRand()
		const digits = "0123456789abcdefABCDEF"
		for range 3000 {
			short, long := "", ""
			n := 3 + 3*r.IntN(2)
			for range n {
				d := string(digits[r.IntN(len(digits))])
				short += d
				long += strings.Repeat(d, 6/n)
			}
			c := Config{Accent: strings.Repeat("#", r.IntN(2)) + short}
			in, want := c.Accent, "#"+strings.ToLower(long)
			for pass := range 2 { // tidying twice changes nothing
				if err := c.tidyBrand(); err != nil || c.Accent != want {
					t.Fatalf("%q, pass %d: got %q, %v; want %q", in, pass+1, c.Accent, err, want)
				}
			}
		}
	})
}

// ---- What the name and color are written into ----

// Any name that is accepted must reach the visitor unchanged, and as text only.
func TestHostileNameReachesPage_srvassets(t *testing.T) {
	t.Parallel()
	r := srvassetsHostileRand()
	pieces := []string{"<", ">", `"`, "'", "&", "&amp;", "</title>", "<script>", `content=""`, "$1", "\\", "{{", "%s", "é", "e\u0301", "漢", "\u202e", "👩‍🚀", " ", "a"}
	page := titleTag + "|" + previewTag + "|" + nameTag
	shape := regexp.MustCompile(`^<title>([^<>"]*)</title>\|property="og:title" content="([^<>"]*)"\|name="application-name" content="([^<>"]*)"$`)
	for range 3000 {
		name := ""
		for range 1 + r.IntN(4) {
			name += pieces[r.IntN(len(pieces))]
		}
		c := Config{SiteName: name}
		if err := c.tidyBrand(); err != nil {
			t.Fatalf("%q was refused: %v", name, err)
		}
		m := shape.FindStringSubmatch(string(brandPage([]byte(page), c)))
		if m == nil {
			t.Fatalf("%q broke out of its place: %s", name, brandPage([]byte(page), c))
		}
		for i, got := range m[1:] {
			if html.UnescapeString(got) != c.SiteName {
				t.Fatalf("%q in place %d reads as %q", name, i, html.UnescapeString(got))
			}
		}
	}
}

func TestHostileBrandPage_srvassets(t *testing.T) {
	branded := Config{SiteName: "Fastnet", Accent: "#0a7d4f", HideBusyPing: true}
	t.Run("the visible words are left alone", func(t *testing.T) {
		in := `<h1>Speed test</h1><meta name="description" content="Speed test"><meta name="other" content=""><meta name="x" content="show">`
		if got := string(brandPage([]byte(in), branded)); got != in {
			t.Errorf("got %s, want %s", got, in)
		}
	})
	t.Run("without settings no byte changes", func(t *testing.T) {
		r := srvassetsHostileRand()
		tags := []string{titleTag, previewTag, nameTag, accentTag, busyPingTag, testLogTag, linksTag, signalTag, homesTag, "#191919", "#474747", "#338ced", "#efefef"}
		for i := range 500 {
			var in []byte
			for range r.IntN(8) {
				tag := tags[r.IntN(len(tags))]
				in = append(in, srvassetsHostileNoise(r, r.IntN(30))...)
				in = append(in, tag[:r.IntN(len(tag)+1)]...)
			}
			if got := brandPage(in, Config{SiteName: defaultName}); !bytes.Equal(got, in) {
				t.Fatalf("page %d changed from %q to %q", i, in, got)
			}
			if got := iconSVG(in, ""); !bytes.Equal(got, in) {
				t.Fatalf("icon %d changed from %q to %q", i, in, got)
			}
		}
	})
}

func TestHostileManifest_srvassets(t *testing.T) {
	type manifest struct {
		ID       string `json:"id"`
		StartURL string `json:"start_url"`
		Scope    string `json:"scope"`
		Name     string `json:"name"`
		Short    string `json:"short_name"`
	}
	for _, tc := range []struct{ name, in, want string }{
		{"a name that tries to add fields", `x","start_url":"//evil.example","id":"y`, `x","start_url":"//evil.example","id":"y`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got manifest
			data := webManifest(Config{SiteName: tc.in})
			if err := json.Unmarshal(data, &got); err != nil {
				t.Fatalf("%q: %v in %s", tc.in, err, data)
			}
			if want := (manifest{"/", "/", "/", tc.want, tc.want}); got != want {
				t.Errorf("%q: got %+v, want %+v", tc.in, got, want)
			}
		})
	}
}

// ---- Icons ----

// An accent that is also one of the icon's own colors must not be recolored twice.
func TestHostileIconCollisions_srvassets(t *testing.T) {
	svg, err := os.ReadFile("../web/public/icon.svg")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		accent string
		want   []string // tile, track, value, needle
	}{
		{"#474747", []string{"#474747", "#878787", "#ffffff", "#ffffff"}},
		{"#338ced", []string{"#338ced", "#215b9a", "#000000", "#000000"}},
		{"#efefef", []string{"#efefef", "#9b9b9b", "#000000", "#000000"}},
	} {
		got := regexp.MustCompile(`#[0-9a-f]{6}`).FindAllString(string(iconSVG(svg, tc.accent)), -1)
		if !slices.Equal(got, tc.want) {
			t.Errorf("%s: got %v, want %v", tc.accent, got, tc.want)
		}
	}
}

// srvassetsHostileContrast is the WCAG contrast of two #rrggbb colors.
func srvassetsHostileContrast(t *testing.T, a, b string) float64 {
	t.Helper()
	light := func(s string) float64 {
		var v [3]int
		if _, err := fmt.Sscanf(s, "#%02x%02x%02x", &v[0], &v[1], &v[2]); err != nil {
			t.Fatalf("%q is not a color: %v", s, err)
		}
		sum := 0.0
		for i, weight := range []float64{0.2126, 0.7152, 0.0722} {
			x := float64(v[i]) / 255
			if x <= 0.04045 {
				x /= 12.92
			} else {
				x = math.Pow((x+0.055)/1.055, 2.4)
			}
			sum += weight * x
		}
		return sum
	}
	x, y := light(a), light(b)
	return (max(x, y) + 0.05) / (min(x, y) + 0.05)
}

func TestHostileIconColors_srvassets(t *testing.T) {
	t.Parallel()
	r := srvassetsHostileRand()
	var accents []string
	for v := range 256 {
		accents = append(accents, fmt.Sprintf("#%02x%02x%02x", v, v, v))
	}
	for range 1000 {
		accents = append(accents, fmt.Sprintf("#%06x", r.IntN(1<<24)))
	}
	t.Run("the needle is readable on any color", func(t *testing.T) {
		for _, accent := range accents {
			tile, _, value, needle := iconColors(accent)
			if tile != accent || value != needle {
				t.Fatalf("%s: tile %s, value %s, needle %s", accent, tile, value, needle)
			}
			got := srvassetsHostileContrast(t, tile, needle)
			// One of black and white always reaches 4.5, the usual minimum for text.
			if best := max(srvassetsHostileContrast(t, tile, "#000000"), srvassetsHostileContrast(t, tile, "#ffffff")); got < 4.5 || got < best-0.02 {
				t.Fatalf("%s: needle %s has contrast %.3f, but %.3f is possible", accent, needle, got, best)
			}
		}
	})
	t.Run("PNG is opaque, edge to edge, in its own color", func(t *testing.T) {
		for _, accent := range append(accents[256:262], "#000000", "#ffffff") {
			for _, size := range []int{48, 49} {
				img, err := png.Decode(bytes.NewReader(iconPNG(size, accent)))
				if err != nil {
					t.Fatalf("%s at %d: %v", accent, size, err)
				}
				if b := img.Bounds(); b.Dx() != size || b.Dy() != size {
					t.Fatalf("%s at %d: got %v", accent, size, b)
				}
				at := func(x, y int) string {
					r, g, b, a := img.At(x, y).RGBA()
					return fmt.Sprintf("#%02x%02x%02x/%02x", r>>8, g>>8, b>>8, a>>8)
				}
				for y := range size {
					for x := range size {
						if !strings.HasSuffix(at(x, y), "/ff") {
							t.Fatalf("%s at %d: see-through at %d,%d", accent, size, x, y)
						}
					}
				}
				_, _, _, needle := iconColors(accent)
				last := size - 1
				got := []string{at(0, 0), at(last, 0), at(0, last), at(last, last), at(size/2, size/2)}
				want := []string{accent + "/ff", accent + "/ff", accent + "/ff", accent + "/ff", needle + "/ff"}
				if !slices.Equal(got, want) {
					t.Fatalf("%s at %d: corners and middle are %v, want %v", accent, size, got, want)
				}
			}
		}
	})
}

// ---- Files ----

func TestHostileFiles_srvassets(t *testing.T) {
	text := strings.Repeat("all work and no play ", 200)
	h := assets(fstest.MapFS{
		"LICENSE":               {Data: []byte(text)},
		"assets/.env":           {Data: []byte("SECRET=1")},
		"assets/app.js":         {Data: []byte(text)},
		"assets.js":             {Data: []byte("list")},
		"old/assets/a.js":       {Data: []byte("old")},
		"reindex.html":          {Data: []byte("reindex")},
		"site.webmanifest":      {Data: []byte("left over from an old build")},
		"icon-192.png":          {Data: []byte("left over from an old build")},
		"assets/deep/a/b/c.css": {Data: []byte("p{}")},
	}, Config{SiteName: "Fastnet"})

	t.Run("compressed file without an extension keeps its type", func(t *testing.T) {
		w := srvassetsHostileGet(h, "/LICENSE", "Accept-Encoding", "gzip")
		if got := w.Header().Get("Content-Type"); got != "text/plain; charset=utf-8" || w.Header().Get("Content-Encoding") != "gzip" {
			t.Errorf("LICENSE: %q %v", got, w.Header())
		}
	})
	t.Run("hidden file in a folder", func(t *testing.T) {
		if w := srvassetsHostileGet(h, "/assets/.env"); w.Code != 404 || w.Body.String() != "404 page not found\n" {
			t.Errorf("assets/.env: %d %q", w.Code, w.Body)
		}
	})
	t.Run("only the hashed folder is kept forever", func(t *testing.T) {
		forever := "public, max-age=31536000, immutable"
		for path, want := range map[string]string{"/assets/deep/a/b/c.css": forever, "/assets.js": "no-cache", "/old/assets/a.js": "no-cache", "/site.webmanifest": "no-cache"} {
			if w := srvassetsHostileGet(h, path); w.Code != 200 || w.Header().Get("Cache-Control") != want {
				t.Errorf("%s: %d %q, want %q", path, w.Code, w.Header().Get("Cache-Control"), want)
			}
		}
	})
	t.Run("a missing hashed file is not remembered", func(t *testing.T) {
		// During an update a visitor can ask for a file one moment too early.
		s, _ := newHandler(fstest.MapFS{"index.html": {}}, Config{})
		w := srvassetsHostileGet(s, "/assets/app-new.js")
		if got := w.Header().Get("Cache-Control"); w.Code != 404 || strings.Contains(got, "immutable") || strings.Contains(got, "max-age") {
			t.Errorf("/assets/app-new.js: %d, Cache-Control %q", w.Code, got)
		}
	})
	t.Run("left-over files don't replace generated ones", func(t *testing.T) {
		var m struct{ Name string }
		if err := json.Unmarshal(srvassetsHostileGet(h, "/site.webmanifest").Body.Bytes(), &m); err != nil || m.Name != "Fastnet" {
			t.Errorf("site.webmanifest: %v, name %q", err, m.Name)
		}
		if w := srvassetsHostileGet(h, "/icon-192.png"); !bytes.Equal(w.Body.Bytes(), iconPNG(192, "")) {
			t.Errorf("icon-192.png is not the drawn icon: %d bytes", w.Body.Len())
		}
	})
	t.Run("name that only ends in index.html", func(t *testing.T) {
		if w := srvassetsHostileGet(h, "/reindex.html"); w.Code != 200 || w.Body.String() != "reindex" {
			t.Errorf("/reindex.html: %d %q", w.Code, w.Body)
		}
		if w := srvassetsHostileGet(h, "/re"); w.Code != 404 {
			t.Errorf("/re: %d %q", w.Code, w.Body)
		}
	})
	t.Run("damaged addresses", func(t *testing.T) {
		for _, path := range []string{"", "assets/app.js", "/assets/app.js/", "/assets/app.js\x00", "/assets/../assets/app.js", "/assets//app.js", `/assets\app.js`, "/ASSETS/app.js", "/../assets.go", "/\xff\xfe", "/<script>alert(1)</script>", "/" + strings.Repeat("a", 100_000)} {
			if w := srvassetsHostileGet(h, path); w.Code != 404 || w.Body.String() != "404 page not found\n" {
				t.Errorf("%.60q: %d %.80q", path, w.Code, w.Body.String())
			}
		}
	})
}

func TestHostileTemplateStaysPrivate_srvassets(t *testing.T) {
	h, _ := newHandler(fstest.MapFS{"index.html": {Data: []byte("home")}, "privacy.html": {Data: []byte("policy {{.Operator}}")}}, Config{Operator: "Ann"})
	for _, address := range []string{"/privacy.html", "/%70rivacy.html", "/privacy%2Ehtml", "//privacy.html", "/./privacy.html", "/assets/../privacy.html", "/assets/..%2Fprivacy.html", "/%2Fprivacy.html", "/privacy.html/", "/privacy.html%00", "/Privacy.html"} {
		at := address
		for hop := 0; ; hop++ {
			u, err := url.Parse("http://example.com" + at)
			if err != nil {
				t.Fatalf("%s: %v", at, err)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, &http.Request{Method: "GET", URL: u, Host: "example.com", Header: http.Header{}})
			if strings.Contains(w.Body.String(), "{{") {
				t.Errorf("%s shows the raw template at %s", address, at)
			}
			if w.Code >= 300 && w.Code < 400 && hop < 5 {
				at = w.Header().Get("Location")
				continue
			}
			if !(w.Code == 200 && w.Body.String() == "policy Ann") && w.Code != 404 {
				t.Errorf("%s ends at %s with %d %q", address, at, w.Code, w.Body)
			}
			break
		}
	}
}

// ---- Compression and caching ----

func TestHostileAcceptEncoding_srvassets(t *testing.T) {
	for _, tc := range []struct {
		name   string
		values []string
		want   bool
	}{
		{"smallest weight that isn't zero", []string{"gzip;q=0.001"}, true},
		{"second header line", []string{"br;q=0", "gzip"}, true},
		{"zero with three decimals and spaces", []string{"br , gzip ; q=0.000 "}, false},
		{"only similar names", []string{"gzipped, notgzip, br;gzip, gzip2;q=1"}, false},
		{"zero after a capital Q", []string{"gzip;Q=0"}, false},
		{"zero after a tab", []string{"gzip;\tq=0"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := acceptsGzip(&http.Request{Header: http.Header{"Accept-Encoding": tc.values}}); got != tc.want {
				t.Errorf("%q: got %v, want %v", tc.values, got, tc.want)
			}
		})
	}
}

// Whatever the file and the browser, unpacking the answer gives the file, it never
// costs extra, and two different answers never share a tag.
func TestHostileAnyFile_srvassets(t *testing.T) {
	t.Parallel()
	r := srvassetsHostileRand()
	files := fstest.MapFS{}
	for i := range 150 {
		data := bytes.Repeat(srvassetsHostileNoise(r, r.IntN(60)), 1+r.IntN(40))
		files[fmt.Sprintf("f%d.js", i)] = &fstest.MapFile{Data: data}
	}
	h := assets(files, Config{})
	tags := map[string]string{} // tag to the exact bytes sent
	zipped := 0
	for name, f := range files {
		for _, accept := range []string{"", "gzip", "br;q=1, gzip;q=0.5"} {
			label := fmt.Sprintf("%s (%d bytes) for %q", name, len(f.Data), accept)
			w := srvassetsHostileGet(h, "/"+name, "Accept-Encoding", accept)
			sent := w.Body.Bytes()
			if w.Code != 200 || w.Header().Get("Vary") != "Accept-Encoding" || len(sent) > len(f.Data) {
				t.Fatalf("%s: %d %v, %d bytes", label, w.Code, w.Header(), len(sent))
			}
			got := sent
			if w.Header().Get("Content-Encoding") == "gzip" {
				zipped++
				got = srvassetsHostileUnzip(t, label, sent)
			}
			if !bytes.Equal(got, f.Data) {
				t.Fatalf("%s: the content changed", label)
			}
			tag := w.Header().Get("ETag")
			if before, ok := tags[tag]; ok && before != string(sent) {
				t.Fatalf("%s: tag %s also stands for other bytes", label, tag)
			}
			tags[tag] = string(sent)
		}
	}
	if zipped == 0 {
		t.Error("no file was compressed, so this checked little")
	}
}

func TestHostileCaching_srvassets(t *testing.T) {
	t.Parallel()
	script := strings.Repeat("let speed = 1;\n", 500)
	files := fstest.MapFS{"index.html": {Data: []byte(titleTag)}, "index.js": {Data: []byte(script)}, "icon.svg": {Data: []byte(`fill="#191919"`)}}
	h := assets(files, Config{SiteName: defaultName})
	plain := srvassetsHostileGet(h, "/index.js").Header().Get("ETag")
	packed := srvassetsHostileGet(h, "/index.js", "Accept-Encoding", "gzip")
	gz := packed.Header().Get("ETag")

	t.Run("tag weakened by a proxy, last in a long list", func(t *testing.T) {
		list := strings.Repeat(`"0123456789abcdef", `, 500) + "W/" + gz
		if w := srvassetsHostileGet(h, "/index.js", "Accept-Encoding", "gzip", "If-None-Match", list); w.Code != 304 || w.Body.Len() != 0 {
			t.Errorf("W/%s: %d, %d bytes", gz, w.Code, w.Body.Len())
		}
	})
	t.Run("damaged tags get the whole file", func(t *testing.T) {
		for _, tag := range []string{strings.Trim(plain, `"`), plain[:len(plain)-1], `"` + plain, `""`, gz, "\x00"} {
			if w := srvassetsHostileGet(h, "/index.js", "If-None-Match", tag); w.Code != 200 || w.Body.String() != script {
				t.Errorf("%q: %d, %d bytes", tag, w.Code, w.Body.Len())
			}
		}
	})
	t.Run("download resumed in the other encoding starts over", func(t *testing.T) {
		w := srvassetsHostileGet(h, "/index.js", "Accept-Encoding", "gzip", "Range", "bytes=10-", "If-Range", plain)
		if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), packed.Body.Bytes()) {
			t.Errorf("If-Range %s: %d %v, %d bytes", plain, w.Code, w.Header(), w.Body.Len())
		}
	})
	t.Run("new settings change the tags", func(t *testing.T) {
		// Otherwise returning visitors would keep the old name and color.
		other := assets(files, Config{SiteName: "Fastnet", Accent: "#0a7d4f"})
		for _, path := range []string{"/", "/icon.svg", "/icon-180.png", "/site.webmanifest"} {
			old := srvassetsHostileGet(h, path).Header().Get("ETag")
			if w := srvassetsHostileGet(other, path, "If-None-Match", old); w.Code != 200 {
				t.Errorf("%s with the old tag %s: %d, want the new content", path, old, w.Code)
			}
		}
		if w := srvassetsHostileGet(other, "/index.js", "If-None-Match", plain); w.Code != 304 {
			t.Errorf("/index.js didn't change, but got %d", w.Code)
		}
	})
	t.Run("many visitors at once", func(t *testing.T) {
		var wg sync.WaitGroup
		for i := range 40 {
			wg.Go(func() {
				accept, want := "", []byte(script)
				if i%2 == 0 {
					accept, want = "gzip", packed.Body.Bytes()
				}
				if w := srvassetsHostileGet(h, "/index.js", "Accept-Encoding", accept); !bytes.Equal(w.Body.Bytes(), want) {
					t.Errorf("visitor %d (%q): got %d bytes, want %d", i, accept, w.Body.Len(), len(want))
				}
			})
		}
		wg.Wait()
	})
}

// ---- Storage that fails ----

type srvassetsHostileDisk struct {
	fstest.MapFS
	bad string
}

func (d srvassetsHostileDisk) ReadFile(name string) ([]byte, error) {
	if name == d.bad {
		return []byte("half a fi"), errors.New("disk trouble")
	}
	return d.MapFS.ReadFile(name)
}

func (d srvassetsHostileDisk) ReadDir(name string) ([]fs.DirEntry, error) {
	if name == d.bad {
		return nil, errors.New("folder trouble")
	}
	return d.MapFS.ReadDir(name)
}

// The server must refuse to start, not run with part of the page. That ends the
// process, so each case runs in a second copy of this test program.
func TestHostileDisk_srvassets(t *testing.T) {
	const env = "SRVASSETS_HOSTILE_BAD"
	files := fstest.MapFS{"index.html": {Data: []byte("home")}, "assets/app.js": {Data: []byte("app")}}
	if bad := os.Getenv(env); bad != "" {
		assets(srvassetsHostileDisk{files, bad}, Config{})
		fmt.Println("started anyway")
		os.Exit(0)
	}
	for _, tc := range []struct{ name, bad, want string }{
		{"file that can't be read to the end", "assets/app.js", "disk trouble"},
		{"folder that can't be listed", "assets", "folder trouble"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := exec.Command(os.Args[0], "-test.run=^TestHostileDisk_srvassets$")
			cmd.Env = append(os.Environ(), env+"="+tc.bad, "GORACE=atexit_sleep_ms=0")
			out, err := cmd.CombinedOutput()
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != 1 || !strings.HasSuffix(strings.TrimSpace(string(out)), tc.want) {
				t.Errorf("%s: %v, output %q; want exit status 1 and %q", tc.bad, err, out, tc.want)
			}
		})
	}
}

// ---- Privacy policy ----

func TestHostileContact_srvassets(t *testing.T) {
	files := fstest.MapFS{"privacy.html": {Data: []byte(`{{if .ContactLink}}<a href="{{.ContactLink}}">{{.Contact}}</a>{{else}}{{.Contact}}{{end}}`)}}
	for _, tc := range []struct{ name, contact, href, text string }{
		{"script address with an at sign", "javascript:alert(1)//@x", "mailto:javascript:alert%281%29//@x", "javascript:alert(1)//@x"},
		{"unencrypted address", "http://example.com/contact", "", "http://example.com/contact"},
		{"https address with an at sign", "https://social.example/@ann", "https://social.example/@ann", "https://social.example/@ann"},
		{"address that closes the attribute", `https://x.example/"onclick="alert(1)`, `https://x.example/%22onclick=%22alert%281%29`, `https://x.example/"onclick="alert(1)`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := srvassetsHostileGet(privacyPage(files, Config{Contact: tc.contact}), "/privacy").Body.String()
			href, text := "", body
			if m := regexp.MustCompile(`^<a href="([^"<>]*)">([^<>]*)</a>$`).FindStringSubmatch(body); m != nil {
				href, text = html.UnescapeString(m[1]), m[2]
			}
			if text = html.UnescapeString(text); href != tc.href || text != tc.text {
				t.Errorf("%q: link %q, text %q; want link %q, text %q\n%s", tc.contact, href, text, tc.href, tc.text, body)
			}
		})
	}
}

func TestHostilePolicy_srvassets(t *testing.T) {
	real, err := os.ReadFile("../web/privacy.html")
	if err != nil {
		t.Fatal(err)
	}
	files := fstest.MapFS{"privacy.html": {Data: real}}
	policy := func(c Config) string { return srvassetsHostileGet(privacyPage(files, c), "/privacy").Body.String() }

	t.Run("every setting is shown as plain text", func(t *testing.T) {
		evil := func(id string) string { return `</p><script>` + id + `</script>{{.Contact}}` }
		body := policy(Config{SiteName: evil("name"), Operator: evil("operator"), Contact: evil("contact"), Hosting: evil("hosting"), ProxyLogs: evil("logs"), TrustProxy: true})
		if strings.Contains(strings.ToLower(body), "<script") {
			t.Error("a setting became a script")
		}
		text := html.UnescapeString(body)
		for _, id := range []string{"name", "operator", "contact", "hosting", "logs"} {
			if !strings.Contains(text, evil(id)) {
				t.Errorf("the policy doesn't show the %s setting as it was typed: %q", id, evil(id))
			}
		}
	})
	t.Run("no hourly limit", func(t *testing.T) {
		body := policy(Config{SiteName: defaultName})
		if !strings.Contains(body, "It stays in the server's memory for a few minutes at most.") || strings.Contains(body, "to limit how many tests") {
			t.Error("with 0 tests per hour, the policy describes a limit that is off")
		}
	})
	t.Run("proxy records without a proxy", func(t *testing.T) {
		if body := policy(Config{SiteName: defaultName, ProxyLogs: "7 days"}); strings.Contains(body, "7 days") || strings.Contains(body, "through a proxy") {
			t.Error("the policy describes a proxy that isn't there")
		}
	})
	t.Run("only the policy is missing", func(t *testing.T) {
		h, _ := newHandler(fstest.MapFS{"index.html": {Data: []byte("home")}}, Config{})
		if w := srvassetsHostileGet(h, "/privacy"); w.Code != 404 || w.Body.String() != "404 page not found\n" {
			t.Errorf("/privacy: %d %q", w.Code, w.Body)
		}
		if w := srvassetsHostileGet(h, "/"); w.Code != 200 || w.Body.String() != "home" {
			t.Errorf("/: %d %q", w.Code, w.Body)
		}
	})
	t.Run("a policy cut off anywhere is whole or refused", func(t *testing.T) {
		// Half a policy with an open condition or link must stop the start, not be served.
		for _, cut := range []string{"{{if .PerHour}}", `<a href="{{.ContactLink}}`, "{{.Hosting"} {
			i := bytes.Index(real, []byte(cut))
			if i < 0 {
				t.Fatalf("web/privacy.html lacks %s", cut)
			}
			broken := fstest.MapFS{"privacy.html": {Data: real[:i+len(cut)]}}
			func() {
				defer func() {
					if recover() == nil {
						t.Errorf("a policy cut off after %s was accepted", cut)
					}
				}()
				privacyPage(broken, Config{})
			}()
		}
	})
}

// Names in any script are allowed; only control characters and length matter.
func TestHostileNameRules_srvassets(t *testing.T) {
	r := srvassetsHostileRand()
	for range 5000 {
		runes := make([]rune, r.IntN(60))
		for i := range runes {
			for runes[i] = rune(r.IntN(0x3000)); unicode.IsSpace(runes[i]); runes[i]++ {
			}
			if r.IntN(3) > 0 && unicode.IsControl(runes[i]) {
				runes[i] = 'x'
			}
		}
		bad := len(runes) > 40 || slices.ContainsFunc(runes, unicode.IsControl)
		want := string(runes)
		if want == "" {
			want = "Speed test"
		}
		c := Config{SiteName: string(runes)}
		if err := c.tidyBrand(); (err != nil) != bad {
			t.Fatalf("%q (%d characters): got error %v, want an error: %v", string(runes), len(runes), err, bad)
		} else if !bad && c.SiteName != want {
			t.Fatalf("%q became %q", want, c.SiteName)
		}
	}
}
