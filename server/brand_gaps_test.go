package main

import (
	"bytes"
	"image/color"
	"image/png"
	"testing"
)

// The PNG icon has the shapes of icon.svg, measured from its middle.
func TestGapsServerIconShape(t *testing.T) {
	const size = 512
	img, err := png.Decode(bytes.NewReader(iconPNG(size, "")))
	if err != nil {
		t.Fatal(err)
	}
	tile, track, value, needle := iconColors("")
	for _, p := range []struct {
		what string
		x, y float64
		want string
	}{
		{"value, outer edge", 0, -25.7, value}, {"value, inner edge", 0, -19.3, value},
		{"outside the value", 0, -26.3, tile}, {"inside the value", 0, -18.7, tile},
		{"track, outer edge", 25.7, 0, track}, {"track, inner edge", 19.3, 0, track},
		{"outside the track", 26.3, 0, tile}, {"inside the track", 18.7, 0, tile},
		{"needle, one side", 5.7, -3.6, needle}, {"needle, other side", 2.3, -6.4, needle},
		{"beside the needle", 6.2, -3.2, tile}, {"on its other side", 1.8, -6.8, tile},
		{"needle's tip", 9.3, -11.7, needle}, {"past its tip", 9.8, -12.2, tile},
	} {
		at := func(v float64) int { return int(v*0.9*size/64 + size/2) }
		if got := color.RGBAModel.Convert(img.At(at(p.x), at(p.y))); got != parseHex(p.want) {
			t.Errorf("%s: %v, want %s", p.what, got, p.want)
		}
	}
}
