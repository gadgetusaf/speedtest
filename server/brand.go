package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"html"
	"image"
	"image/color"
	"image/png"
	"math"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

const (
	defaultName = "Speed test"
	maxSiteName = 40
)

// What web/index.html contains for the server to change. The page reads the
// name, color and busy ping from these tags: see web/site.ts.
const (
	titleTag    = "<title>" + defaultName + "</title>"
	previewTag  = `property="og:title" content="` + defaultName + `"`
	nameTag     = `name="application-name" content="` + defaultName + `"`
	accentTag   = `name="accent" content=""`
	busyPingTag = `name="busy-ping" content="show"`
	limitsTag   = `name="limits" content=""`
	testLogTag  = `name="test-log" content=""`
	linksTag    = `name="short-links" content=""`
	signalTag   = `name="signal-shortcut" content=""`
	homesTag    = `name="homes" content=""`
	longTestTag = `name="long-test" content=""`
)

// Strict, as the page sends visitors there.
var shortcutLink = regexp.MustCompile(`^https://www\.icloud\.com/shortcuts/[0-9A-Za-z-]{1,100}/?$`)

var hexColor = regexp.MustCompile(`^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$`)

// tidyBrand checks what the page is told, and puts the name and color in one form.
func (c *Config) tidyBrand() error {
	for _, v := range []float64{c.MaxDownload, c.MaxUpload} {
		if !(v >= 0 && v <= 1e6) { // also catches NaN
			return errors.New("-max-download and -max-upload are speeds in Mbps, from 0 to 1000000")
		}
	}
	c.SiteName = strings.TrimSpace(c.SiteName)
	if c.SiteName == "" {
		c.SiteName = defaultName
	}
	if utf8.RuneCountInString(c.SiteName) > maxSiteName || strings.ContainsFunc(c.SiteName, breaksLine) {
		return errors.New("-site-name must be one line of at most 40 characters")
	}
	c.SignalShortcut = strings.TrimSpace(c.SignalShortcut)
	if c.SignalShortcut != "" && !shortcutLink.MatchString(c.SignalShortcut) {
		return errors.New("-signal-shortcut must be the iCloud link of a shortcut, such as https://www.icloud.com/shortcuts/0123456789abcdef")
	}
	if c.Accent == "" {
		return nil
	}
	m := hexColor.FindStringSubmatch(c.Accent)
	if m == nil {
		return errors.New("-accent must be a hex color such as #0a7d4f")
	}
	h := strings.ToLower(m[1])
	if len(h) == 3 {
		h = string([]byte{h[0], h[0], h[1], h[1], h[2], h[2]})
	}
	c.Accent = "#" + h
	return nil
}

func breaksLine(r rune) bool { return unicode.IsControl(r) || unicode.In(r, unicode.Zl, unicode.Zp) }

func brandPage(page []byte, c Config) []byte {
	name := html.EscapeString(c.SiteName)
	busy := "show"
	if c.HideBusyPing {
		busy = "hide"
	}
	limits := ""
	if c.MaxDownload > 0 || c.MaxUpload > 0 {
		limits = strconv.FormatFloat(c.MaxDownload, 'f', -1, 64) + "," + strconv.FormatFloat(c.MaxUpload, 'f', -1, 64)
	}
	keeps := ""
	if c.Log != nil {
		keeps = c.Log.form
	}
	links := ""
	if c.Links != nil {
		links = strconv.Itoa(c.Links.days)
	}
	homes := ""
	if c.Homes != nil {
		homes = "on"
	}
	long := ""
	if c.LongTest {
		long = "on"
	}
	// One pass, so a name that looks like a tag isn't changed again.
	return []byte(strings.NewReplacer(
		titleTag, "<title>"+name+"</title>",
		previewTag, `property="og:title" content="`+name+`"`,
		nameTag, `name="application-name" content="`+name+`"`,
		accentTag, `name="accent" content="`+c.Accent+`"`,
		busyPingTag, `name="busy-ping" content="`+busy+`"`,
		limitsTag, `name="limits" content="`+limits+`"`,
		testLogTag, `name="test-log" content="`+keeps+`"`,
		linksTag, `name="short-links" content="`+links+`"`,
		signalTag, `name="signal-shortcut" content="`+html.EscapeString(c.SignalShortcut)+`"`,
		homesTag, `name="homes" content="`+homes+`"`,
		longTestTag, `name="long-test" content="`+long+`"`,
	).Replace(string(page)))
}

// webManifest is what lets browsers install the page as an app.
func webManifest(c Config) []byte {
	type icon struct {
		Src     string `json:"src"`
		Sizes   string `json:"sizes"`
		Type    string `json:"type"`
		Purpose string `json:"purpose"`
	}
	b, _ := json.Marshal(map[string]any{
		"id": "/", "start_url": "/", "scope": "/", "display": "standalone",
		"name": c.SiteName, "short_name": c.SiteName,
		"background_color": "#0b0b0b", "theme_color": "#0b0b0b",
		"icons": []icon{
			{"/icon-192.png", "192x192", "image/png", "any"},
			{"/icon-512.png", "512x512", "image/png", "any"},
			{"/icon-512.png", "512x512", "image/png", "maskable"},
		},
	})
	return b
}

// iconColors are the tile, the gauge's track, its value and its needle.
func iconColors(accent string) (tile, track, value, needle string) {
	if accent == "" {
		return "#191919", "#474747", "#338ced", "#efefef"
	}
	ink := "#ffffff"
	bg := parseHex(accent)
	// Black gives more contrast than white above this brightness.
	if luminance(bg) > 0.179 {
		ink = "#000000"
	}
	return accent, mix(bg, parseHex(ink), 0.35), ink, ink
}

func parseHex(s string) (c color.RGBA) {
	v := func(i int) uint8 {
		return uint8(strings.IndexByte("0123456789abcdef", s[i])<<4 | strings.IndexByte("0123456789abcdef", s[i+1]))
	}
	return color.RGBA{v(1), v(3), v(5), 255}
}

func luminance(c color.RGBA) float64 {
	f := func(v uint8) float64 {
		x := float64(v) / 255
		if x <= 0.04045 {
			return x / 12.92
		}
		return math.Pow((x+0.055)/1.055, 2.4)
	}
	return 0.2126*f(c.R) + 0.7152*f(c.G) + 0.0722*f(c.B)
}

func blend(a, b color.RGBA, t float64) color.RGBA {
	f := func(x, y uint8) uint8 { return uint8(math.Round(float64(x) + (float64(y)-float64(x))*t)) }
	return color.RGBA{f(a.R, b.R), f(a.G, b.G), f(a.B, b.B), 255}
}

func mix(a, b color.RGBA, t float64) string {
	c := blend(a, b, t)
	const digits = "0123456789abcdef"
	out := []byte{'#'}
	for _, v := range []uint8{c.R, c.G, c.B} {
		out = append(out, digits[v>>4], digits[v&15])
	}
	return string(out)
}

// iconSVG recolors web/public/icon.svg.
func iconSVG(svg []byte, accent string) []byte {
	a1, a2, a3, a4 := iconColors("")
	b1, b2, b3, b4 := iconColors(accent)
	return []byte(strings.NewReplacer(a1, b1, a2, b2, a3, b3, a4, b4).Replace(string(svg)))
}

// iconPNG draws the same gauge for the places that don't take SVG. It fills
// the square, because phones cut icons to their own shape.
func iconPNG(size int, accent string) []byte {
	type key struct {
		size   int
		accent string
	}
	if b, ok := drawnIcons.Load(key{size, accent}); ok {
		return b.([]byte)
	}
	t, a, v, n := iconColors(accent)
	tile, track, value, needle := parseHex(t), parseHex(a), parseHex(v), parseHex(n)
	img := image.NewRGBA(image.Rect(0, 0, size, size))
	scale := 64 / float64(size) / 0.9 // phones may cut off the outer tenth
	arc := func(x, y, sweep float64) float64 {
		// Distance to an arc of radius 22.5 that starts at the bottom left.
		a := math.Mod(math.Atan2(y, x)-0.75*math.Pi+4*math.Pi, 2*math.Pi)
		if a <= sweep {
			return math.Abs(math.Hypot(x, y) - 22.5)
		}
		end := func(t float64) float64 { return math.Hypot(x-22.5*math.Cos(t), y-22.5*math.Sin(t)) }
		return min(end(0.75*math.Pi), end(0.75*math.Pi+sweep))
	}
	hand := func(x, y float64) float64 { // from the middle to (8, -10)
		t := max(0, min(1, (x*8-y*10)/164))
		return math.Hypot(x-8*t, y+10*t)
	}
	for py := range size {
		for px := range size {
			x, y := (float64(px)+0.5-float64(size)/2)*scale, (float64(py)+0.5-float64(size)/2)*scale
			c := tile
			for _, s := range []struct {
				far, half float64
				color     color.RGBA
			}{{arc(x, y, 1.5*math.Pi), 3.5, track}, {arc(x, y, 0.875*math.Pi), 3.5, value}, {hand(x, y), 2.5, needle}} {
				if t := min(1, (s.half-s.far)/scale+0.5); t > 0 {
					c = blend(c, s.color, t)
				}
			}
			img.SetRGBA(px, py, c)
		}
	}
	var b bytes.Buffer
	png.Encode(&b, img)
	drawnIcons.Store(key{size, accent}, b.Bytes())
	return b.Bytes()
}

var drawnIcons sync.Map // drawing takes a while, and the tests start many servers
