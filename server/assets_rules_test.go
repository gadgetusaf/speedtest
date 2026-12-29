package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"html"
	"image"
	"image/color"
	"image/png"
	"math"
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"
)

// srvassetsRulesGet asks the whole server for a page, without a network.
func srvassetsRulesGet(h http.Handler, method, path string, headers ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, nil)
	for i := 0; i < len(headers); i += 2 {
		r.Header.Add(headers[i], headers[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func srvassetsRulesServer(files fstest.MapFS, c Config) http.Handler {
	h, _ := newHandler(files, c)
	return h
}

func TestRules_srvassetsRulesAcceptsGzip(t *testing.T) {
	for _, tc := range []struct {
		name  string
		lines []string
		want  bool
	}{
		{"any case", []string{"GZip"}, true},
		{"the smallest weight above zero", []string{"gzip;q=0.001"}, true},
		{"zero with decimals", []string{"br, gzip ; q=0.000"}, false},
		{"a zero for another encoding", []string{"br;q=0, gzip"}, true},
		{"a longer name", []string{"gzipped, x-gzip2"}, false},
		{"a second header line", []string{"br", "gzip"}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := acceptsGzip(&http.Request{Header: http.Header{"Accept-Encoding": tc.lines}}); got != tc.want {
				t.Errorf("%q: got %v, want %v", tc.lines, got, tc.want)
			}
		})
	}
	t.Run("capital Q and tab", func(t *testing.T) {
		for _, v := range []string{"gzip;Q=0", "gzip;\tq=0"} {
			if acceptsGzip(&http.Request{Header: http.Header{"Accept-Encoding": {v}}}) {
				t.Errorf("%q refuses gzip, but got it", v)
			}
		}
	})
}

// Compressed copies are kept only if they are really smaller.
func TestRules_srvassetsRulesCompressionThreshold(t *testing.T) {
	z, _ := gzip.NewWriterLevel(nil, gzip.BestCompression)
	zipped := func(data []byte) int {
		var b bytes.Buffer
		z.Reset(&b)
		z.Write(data)
		z.Close()
		return b.Len()
	}
	for _, tc := range []struct {
		name     string
		saved    int
		encoding string
	}{{"same size", 0, ""}, {"one byte smaller", 1, "gzip"}} {
		t.Run(tc.name, func(t *testing.T) {
			var data []byte
			for n := 1; n < 60 && data == nil; n++ {
				if d := bytes.Repeat([]byte("a"), n); n-zipped(d) == tc.saved {
					data = d
				}
			}
			if data == nil {
				t.Fatalf("found no text that saves %d bytes", tc.saved)
			}
			w := srvassetsRulesGet(srvassetsRulesServer(fstest.MapFS{"a.js": {Data: data}}, Config{}), "GET", "/a.js", "Accept-Encoding", "gzip")
			if got := w.Header().Get("Content-Encoding"); got != tc.encoding {
				t.Errorf("%d bytes: encoding %q, want %q", len(data), got, tc.encoding)
			}
			if zippedTag := strings.HasSuffix(w.Header().Get("ETag"), `-gz"`); zippedTag != (tc.encoding != "") {
				t.Errorf("%d bytes: ETag %s doesn't match encoding %q", len(data), w.Header().Get("ETag"), tc.encoding)
			}
		})
	}
}

func TestRules_srvassetsRulesRevalidation(t *testing.T) {
	files := realPage(t)
	old := srvassetsRulesServer(files, Config{SiteName: "Old"})
	tag := srvassetsRulesGet(old, "GET", "/").Header().Get("ETag")
	if !regexp.MustCompile(`^"[0-9a-f]{16}"$`).MatchString(tag) {
		t.Fatalf("ETag %s isn't 16 hex digits in quotes", tag)
	}
	t.Run("a restart changes nothing", func(t *testing.T) {
		w := srvassetsRulesGet(srvassetsRulesServer(files, Config{SiteName: "Old"}), "GET", "/", "If-None-Match", tag)
		if w.Code != http.StatusNotModified || w.Body.Len() != 0 {
			t.Errorf("got %d with %d bytes, want an empty 304", w.Code, w.Body.Len())
		}
		for name, want := range map[string]string{"ETag": tag, "Vary": "Accept-Encoding", "Cache-Control": "no-cache"} {
			if got := w.Header().Get(name); got != want {
				t.Errorf("304 with %s %q, want %q", name, got, want)
			}
		}
	})
	t.Run("a new name reaches returning visitors", func(t *testing.T) {
		w := srvassetsRulesGet(srvassetsRulesServer(files, Config{SiteName: "New"}), "GET", "/", "If-None-Match", tag)
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "<title>New</title>") {
			t.Errorf("got %d %.300s", w.Code, w.Body)
		}
	})
}

func TestRules_srvassetsRulesCaching(t *testing.T) {
	h := srvassetsRulesServer(fstest.MapFS{"assets/a-1.js": {Data: []byte("1")}, "assets-old.js": {Data: []byte("1")}}, Config{})
	for _, tc := range []struct {
		path   string
		status int
		want   string
	}{
		{"/assets/a-1.js", 200, "public, max-age=31536000, immutable"},
		{"/assets-old.js", 200, "no-cache"},
		{"/assets/a-2.js", 404, "no-store, no-transform"}, // or a visit during an update would break the page for a year
	} {
		t.Run(tc.path, func(t *testing.T) {
			w := srvassetsRulesGet(h, "GET", tc.path)
			if got := w.Header().Get("Cache-Control"); w.Code != tc.status || got != tc.want {
				t.Errorf("%s: got %d %q, want %d %q", tc.path, w.Code, got, tc.status, tc.want)
			}
		})
	}
}

func TestRules_srvassetsRulesFiles(t *testing.T) {
	h := srvassetsRulesServer(fstest.MapFS{
		"help/index.html":  {Data: []byte("<p>help")},
		"photo.srvassets":  {Data: []byte("\x89PNG\r\n\x1a\n")},
		"site.webmanifest": {Data: []byte("stale")},
	}, Config{SiteName: "Mine"})
	t.Run("a folder's page", func(t *testing.T) {
		if w := srvassetsRulesGet(h, "GET", "/help/"); w.Code != 200 || w.Body.String() != "<p>help" {
			t.Errorf("/help/: %d %q", w.Code, w.Body)
		}
	})
	t.Run("an unknown extension", func(t *testing.T) {
		if got := srvassetsRulesGet(h, "GET", "/photo.srvassets").Header().Get("Content-Type"); got != "image/png" {
			t.Errorf("type %q, want image/png from the content", got)
		}
	})
	t.Run("the generated manifest wins", func(t *testing.T) {
		if got := srvassetsRulesGet(h, "GET", "/site.webmanifest").Body.String(); !strings.Contains(got, `"name":"Mine"`) {
			t.Errorf("got %s", got)
		}
	})
}

func TestRules_srvassetsRulesSiteName(t *testing.T) {
	const refusal = "-site-name must be one line of at most 40 characters"
	for _, tc := range []struct{ name, in, want, err string }{
		{"only spaces", " \t ", "Speed test", ""},
		{"spaces around 40 emoji", "  " + strings.Repeat("🚀", 40) + "\n", strings.Repeat("🚀", 40), ""},
		{"41 letters", strings.Repeat("a", 41), "", refusal},
		{"an invisible C1 control", "a\u0085b", "", refusal},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := Config{SiteName: tc.in}
			err := c.tidyBrand()
			if tc.err != "" {
				if err == nil || err.Error() != tc.err {
					t.Errorf("%q: error %v, want %s", tc.in, err, tc.err)
				}
			} else if err != nil || c.SiteName != tc.want {
				t.Errorf("%q: got %q, %v; want %q", tc.in, c.SiteName, err, tc.want)
			}
		})
	}
}

func TestRules_srvassetsRulesAccent(t *testing.T) {
	t.Run("short without #", func(t *testing.T) {
		c := Config{Accent: "1bF"}
		if err := c.tidyBrand(); err != nil || c.Accent != "#11bbff" {
			t.Errorf("got %q, %v; want #11bbff", c.Accent, err)
		}
	})
	for _, tc := range []struct {
		name string
		in   []string
	}{{"other lengths", []string{"#", "#12", "#1234", "#1234567"}}, {"other characters", []string{"##fff", "#ggg", "#fff\n"}}} {
		t.Run(tc.name, func(t *testing.T) {
			for _, in := range tc.in {
				c := Config{Accent: in}
				if err := c.tidyBrand(); err == nil || err.Error() != "-accent must be a hex color such as #0a7d4f" {
					t.Errorf("%q: error %v", in, err)
				}
			}
		})
	}
}

func TestRules_srvassetsRulesIconColors(t *testing.T) {
	for _, tc := range []struct{ name, accent, track, ink string }{
		// The track is 35% of the way from the accent to the ink.
		{"lightest gray with white", "#757575", "#a5a5a5", "#ffffff"}, // 165.3
		{"darkest gray with black", "#767676", "#4d4d4d", "#000000"},  // 76.7
		{"each channel by itself", "#0a7d4f", "#60ab8d", "#ffffff"},   // 95.75, 170.5, 140.6
	} {
		t.Run(tc.name, func(t *testing.T) {
			tile, track, value, needle := iconColors(tc.accent)
			got, want := [4]string{tile, track, value, needle}, [4]string{tc.accent, tc.track, tc.ink, tc.ink}
			if got != want {
				t.Errorf("%s: got %v, want %v", tc.accent, got, want)
			}
		})
	}
	t.Run("green counts most and blue least", func(t *testing.T) {
		for accent, want := range map[string]string{"#ff0000": "#000000", "#00ff00": "#000000", "#0000ff": "#ffffff"} {
			if _, _, ink, _ := iconColors(accent); ink != want {
				t.Errorf("%s: ink %s, want %s", accent, ink, want)
			}
		}
	})
}

func TestRules_srvassetsRulesIconSVG(t *testing.T) {
	svg := realPage(t)["icon.svg"].Data
	t.Run("no accent", func(t *testing.T) {
		if got := iconSVG(svg, ""); !bytes.Equal(got, svg) {
			t.Errorf("changed to %s", got)
		}
	})
	t.Run("an accent that is one of the usual colors", func(t *testing.T) {
		// Replacing one color after another would recolor the tile again.
		got := regexp.MustCompile(`#[0-9a-f]{6}`).FindAllString(string(iconSVG(svg, "#474747")), -1)
		if want := []string{"#474747", "#878787", "#ffffff", "#ffffff"}; !reflect.DeepEqual(got, want) {
			t.Errorf("tile, track, value, needle: got %v, want %v", got, want)
		}
	})
}

func srvassetsRulesDecode(t *testing.T, data []byte) image.Image {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

// The PNG shows the gauge of icon.svg at nine tenths of its size.
func TestRules_srvassetsRulesIconPNG(t *testing.T) {
	tile, track, value, needle := color.RGBA{0x19, 0x19, 0x19, 255}, color.RGBA{0x47, 0x47, 0x47, 255}, color.RGBA{0x33, 0x8c, 0xed, 255}, color.RGBA{0xef, 0xef, 0xef, 255}
	h := srvassetsRulesServer(fstest.MapFS{}, Config{})
	t.Run("same shape at every size", func(t *testing.T) {
		for _, size := range []int{180, 192, 512} {
			img := srvassetsRulesDecode(t, srvassetsRulesGet(h, "GET", fmt.Sprintf("/icon-%d.png", size)).Body.Bytes())
			if img.Bounds() != image.Rect(0, 0, size, size) {
				t.Fatalf("%d: size %v", size, img.Bounds())
			}
			on := func(turn float64) (x, y float64) { // a point on the arc, clockwise from the right
				return 22.5 * math.Cos(turn*math.Pi), 22.5 * math.Sin(turn*math.Pi)
			}
			check := func(what string, x, y float64, want color.RGBA) {
				t.Helper()
				at := func(v float64) int { return int(float64(size)/2 + v*float64(size)*0.9/64) }
				if got := color.RGBAModel.Convert(img.At(at(x), at(y))); got != want {
					t.Errorf("%d, %s: %v, want %v", size, what, got, want)
				}
			}
			check("corner", -35, -35, tile)
			check("needle", 4, -5, needle)
			for _, p := range []struct {
				what string
				turn float64
				want color.RGBA
			}{
				{"gap", 0.5, tile}, {"before the round start", 0.67, tile}, {"round start", 0.73, value}, {"left", 1, value},
				{"end of the value", 1.61, value}, {"after the value", 1.7, track}, {"right", 0, track}, {"round end", 0.27, track}, {"after the round end", 0.33, tile},
			} {
				x, y := on(p.turn)
				check(p.what, x, y, p.want)
			}
		}
	})
	t.Run("nothing is cut off", func(t *testing.T) {
		// Phones may cut a maskable icon to a circle of 80% of its width.
		img, outside := srvassetsRulesDecode(t, iconPNG(192, "")), 0
		for y := range 192 {
			for x := range 192 {
				if math.Hypot(float64(x)-95.5, float64(y)-95.5) > 0.4*192 && color.RGBAModel.Convert(img.At(x, y)) != tile {
					outside++
				}
			}
		}
		if outside > 0 {
			t.Errorf("%d pixels of the gauge are outside the safe circle", outside)
		}
	})
	t.Run("kept drawings aren't mixed up", func(t *testing.T) {
		for range 2 {
			for _, tc := range []struct {
				size   int
				accent string
				want   color.RGBA
			}{{20, "#ff0000", color.RGBA{255, 0, 0, 255}}, {20, "#0000ff", color.RGBA{0, 0, 255, 255}}, {24, "#ff0000", color.RGBA{255, 0, 0, 255}}} {
				img := srvassetsRulesDecode(t, iconPNG(tc.size, tc.accent))
				if got := color.RGBAModel.Convert(img.At(0, 0)); img.Bounds().Dx() != tc.size || got != tc.want {
					t.Errorf("%d %s: got %d wide, corner %v", tc.size, tc.accent, img.Bounds().Dx(), got)
				}
			}
		}
	})
}

func TestRules_srvassetsRulesInstall(t *testing.T) {
	files := realPage(t)
	h := srvassetsRulesServer(files, Config{SiteName: "Mine"})
	t.Run("manifest", func(t *testing.T) {
		var got, want any
		if err := json.Unmarshal(srvassetsRulesGet(h, "GET", "/site.webmanifest").Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		json.Unmarshal([]byte(`{"id":"/","start_url":"/","scope":"/","display":"standalone","name":"Mine","short_name":"Mine",
			"background_color":"#0b0b0b","theme_color":"#0b0b0b","icons":[
			{"src":"/icon-192.png","sizes":"192x192","type":"image/png","purpose":"any"},
			{"src":"/icon-512.png","sizes":"512x512","type":"image/png","purpose":"any"},
			{"src":"/icon-512.png","sizes":"512x512","type":"image/png","purpose":"maskable"}]}`), &want)
		if !reflect.DeepEqual(got, want) {
			t.Errorf("got %v\nwant %v", got, want)
		}
	})
	t.Run("the page's links work", func(t *testing.T) {
		links := regexp.MustCompile(`<link rel="([^"]+)" href="([^"]+)"`).FindAllStringSubmatch(srvassetsRulesGet(h, "GET", "/").Body.String(), -1)
		types := map[string]string{"icon": "image/svg+xml", "apple-touch-icon": "image/png", "manifest": "application/manifest+json"}
		if len(links) != len(types) {
			t.Errorf("found links %v, want %d", links, len(types))
		}
		for _, l := range links {
			if w := srvassetsRulesGet(h, "GET", l[2]); w.Code != 200 || w.Header().Get("Content-Type") != types[l[1]] {
				t.Errorf("%s: %d %q, want %q", l[2], w.Code, w.Header().Get("Content-Type"), types[l[1]])
			}
		}
	})
}

func TestRules_srvassetsRulesPrivacy(t *testing.T) {
	files := realPage(t)
	const nobody = "<p>The person running this copy of the speed test hasn't added their details yet.</p>"
	for _, tc := range []struct {
		name      string
		c         Config
		want, not string
	}{
		{"nobody named", Config{}, nobody, "Contact:"},
		{"the operator comes before the site's name", Config{SiteName: "Mine", Operator: "Example Co"}, "<p>Example Co.</p>", "<p>Mine."},
		{"a web address with an @", Config{Operator: "Me", Contact: "https://example.com/@me"}, `<p>Me. Contact: <a href="https://example.com/@me">https://example.com/@me</a>.</p>`, "mailto:"},
		{"an email address with a +", Config{Operator: "Me", Contact: "me+speed@example.com"}, `<a href="mailto:me+speed@example.com">me+speed@example.com</a>`, ""},
		{"a contact that isn't a link", Config{Operator: "Me", Contact: "Main Street 1"}, "<p>Me. Contact: Main Street 1.</p>", ""},
		{"a contact alone", Config{Contact: "me@example.com"}, `<a href="mailto:me@example.com">me@example.com</a>`, nobody},
		{"an hourly limit of one", Config{Limits: Limits{PerHour: 1}}, "for up to about an hour after your last test.", "for a few minutes at most."},
		{"no hourly limit", Config{}, "It stays in the server's memory for a few minutes at most.", "limit how many tests"},
		{"a host", Config{Hosting: "Example Host, Germany"}, "Our server is hosted by Example Host, Germany. The host carries", "The company that hosts"},
		{"proxy logs without a proxy", Config{ProxyLogs: "7 days"}, "<p>We never write your address to disk or link it to a result.</p>", "7 days"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := srvassetsRulesGet(srvassetsRulesServer(files, tc.c), "GET", "/privacy")
			body := html.UnescapeString(w.Body.String())
			if w.Code != 200 || w.Header().Get("Content-Type") != "text/html; charset=utf-8" {
				t.Errorf("%d %v", w.Code, w.Header())
			}
			if !strings.Contains(body, tc.want) {
				t.Errorf("%+v: policy lacks %q", tc.c, tc.want)
			}
			if tc.not != "" && strings.Contains(body, tc.not) {
				t.Errorf("%+v: policy shouldn't say %q", tc.c, tc.not)
			}
		})
	}
	t.Run("not built yet", func(t *testing.T) {
		if w := srvassetsRulesGet(srvassetsRulesServer(fstest.MapFS{}, Config{}), "GET", "/privacy"); w.Code != http.StatusNotFound {
			t.Errorf("got %d, want 404", w.Code)
		}
	})
}
