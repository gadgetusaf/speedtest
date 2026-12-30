package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
)

func TestErrorCorrectionOfTheStandard(t *testing.T) {
	// The example in annex I of ISO/IEC 18004: "01234567" in version 1-M.
	data := []byte{0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11}
	want := []byte{0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55}
	if got := qrCheck(data, 10); !bytes.Equal(got, want) {
		t.Errorf("% x", got)
	}
	// Its published strings for level M with pattern 5, and for version 7.
	if got := fmt.Sprintf("%015b", (5<<10|qrRest(5, 0x537, 10))^0x5412); got != "100000011001110" {
		t.Error(got)
	}
	if got := fmt.Sprintf("%018b", 7<<12|qrRest(7, 0x1f25, 12)); got != "000111110010010100" {
		t.Error(got)
	}
}

// The page's own codes are checked by a reader in tests/unit/qr.rules.test.ts.
func TestCodesAreThePagesOwn(t *testing.T) {
	b, err := os.ReadFile("testdata/qr.json")
	if err != nil {
		t.Fatal(err)
	}
	var all []struct{ Text, Rows string }
	if err := json.Unmarshal(b, &all); err != nil || len(all) < 6 {
		t.Fatal(err, len(all))
	}
	for _, x := range all {
		var rows []string
		for _, row := range qrCode(x.Text) {
			var s strings.Builder
			for i := 0; i < len(row); i += 4 {
				n := 0
				for j := range 4 {
					n = n<<1 | b2i(i+j < len(row) && row[i+j])
				}
				fmt.Fprintf(&s, "%x", n)
			}
			rows = append(rows, s.String())
		}
		if got := strings.Join(rows, " "); got != x.Rows {
			t.Errorf("%.40q differs", x.Text)
		}
	}
	if qrCode(strings.Repeat("x", 213)) == nil || qrCode(strings.Repeat("x", 214)) != nil {
		t.Error("213 bytes are the most")
	}
}

func TestCodeInATerminal(t *testing.T) {
	code := qrCode("A")
	for _, colors := range []bool{false, true} {
		lines := strings.Split(strings.TrimSuffix(qrText(code, colors), "\n"), "\n")
		if len(lines) != (21+4+1)/2 {
			t.Errorf("%d lines", len(lines))
		}
		// The empty edge is light, and the corner's square starts dark.
		if first := lines[0]; !strings.Contains(first, strings.Repeat("█", 25)) {
			t.Errorf("%q", first)
		}
		if !strings.Contains(lines[1], "██ ▄▄▄▄▄ █") {
			t.Errorf("%q", lines[1])
		}
		if strings.Contains(lines[0], "\x1b") != colors {
			t.Error("colors")
		}
	}
}
