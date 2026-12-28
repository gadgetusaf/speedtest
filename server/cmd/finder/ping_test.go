package main

import (
	"net/netip"
	"testing"
	"time"
)

func packet(kind byte, rest ...byte) []byte {
	b := make([]byte, 20, 80)
	b[0], b[9] = 0x45, 1
	return append(append(b, kind, 0, 0, 0), rest...)
}

func TestParse(t *testing.T) {
	const id = 0x01020304
	ours := packet(icmpRequest, 1, 2, 3, 4)
	inside := append([]byte{0, 0, 0, 0}, ours...)
	for _, c := range []struct {
		name    string
		b       []byte
		expired bool
		err     error
	}{
		{"our reply", packet(icmpReply, 1, 2, 3, 4), false, nil},
		{"another's reply", packet(icmpReply, 1, 2, 3, 5), false, errNotForUs},
		{"our own request", ours, false, errNotForUs},
		{"ran out of steps", packet(icmpExpired, inside...), true, nil},
		{"unreachable", packet(icmpUnreachable, inside...), false, errNoReply},
		{"another's error", packet(icmpExpired, append([]byte{0, 0, 0, 0}, packet(icmpRequest, 9, 9, 9, 9)...)...), false, errNotForUs},
	} {
		if expired, err := parse(c.b, id); expired != c.expired || err != c.err {
			t.Errorf("%s: %v, %v", c.name, expired, err)
		}
		for n := range c.b {
			parse(c.b[:n], id) // cut short, it must not crash
		}
	}
}

func FuzzParse(f *testing.F) {
	f.Add(packet(icmpExpired, append([]byte{0, 0, 0, 0}, packet(icmpRequest, 0, 0, 0, 1)...)...))
	f.Fuzz(func(t *testing.T, b []byte) { parse(b, 1) })
}

func TestPingsThisComputer(t *testing.T) {
	r, err := ping(netip.MustParseAddr("127.0.0.1"), 64, time.Second)
	if err == errForbidden {
		t.Skip(err)
	}
	if err != nil || r.expired || r.from != netip.MustParseAddr("127.0.0.1") {
		t.Errorf("%+v, %v", r, err)
	}
}
