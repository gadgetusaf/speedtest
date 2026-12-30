package main

import (
	"bufio"
	"bytes"
	"io"
	"net/http"
	"net/netip"
	"testing"
)

// Whatever arrives, a frame reader must end and never report more than it got.
func FuzzReadFrames(f *testing.F) {
	f.Add(masked(opBinary, []byte("hello")))
	f.Add(append(masked(opBinary, nil), masked(opClose, nil)...))
	f.Add([]byte{0x82, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0})
	f.Fuzz(func(t *testing.T, data []byte) {
		total := 0
		readFrames(bufio.NewReader(bytes.NewReader(data)), io.Discard, func(n int) {
			if n < 0 {
				t.Fatalf("reported %d bytes", n)
			}
			total += n
		})
		if total > len(data) {
			t.Fatalf("reported %d of %d bytes", total, len(data))
		}
	})
}

// The key decides whose limit applies, so only the proxy's own entry may matter.
func FuzzClientKey(f *testing.F) {
	f.Add("203.0.113.9", "198.51.100.1")
	f.Add("a, b", "2001:db8::1")
	f.Add("::ffff:1.2.3.4%x", "::ffff:198.51.100.1")
	f.Fuzz(func(t *testing.T, forged, real string) {
		if _, err := netip.ParseAddr(real); err != nil {
			t.Skip()
		}
		key := func(v string) string {
			return clientKey(&http.Request{RemoteAddr: "10.0.0.1:1", Header: http.Header{"X-Forwarded-For": {v}}}, true)
		}
		if a, b := key(forged+", "+real), key(real); a != b {
			t.Fatalf("%q changed the key from %q to %q", forged, b, a)
		}
	})
}

func FuzzAcceptsGzip(f *testing.F) {
	f.Add("gzip;q=0, *")
	f.Fuzz(func(_ *testing.T, v string) { acceptsGzip(&http.Request{Header: http.Header{"Accept-Encoding": {v}}}) })
}
