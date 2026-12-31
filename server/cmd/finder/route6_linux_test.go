package main

import (
	"testing"
)

func TestReadsIPv6Routes(t *testing.T) {
	const none = "00000000000000000000000000000000"
	line := func(to, bits, via, metric, name string) string {
		return to + " " + bits + " " + none + " 00 " + via + " " + metric + " 00000001 00000000 00000003 " + name + "\n"
	}
	const near, far = "fe800000000000000000000000000001", "20010db8000000000000000000000001"
	index := func(name string) (int, bool) { return map[string]int{"eth0": 2, "wlan0": 3}[name], name != "wg0" }
	for _, c := range []struct {
		name, table, want string
		iface             int
	}{
		{"the router", line(none, "00", near, "00000400", "eth0"), "fe80::1%eth0", 2},
		{"the best of two", line(none, "00", near, "00000400", "eth0") + line(none, "00", far, "00000100", "wlan0"), "2001:db8::1", 3},
		{"not a VPN", line(none, "00", far, "00000001", "wg0") + line(none, "00", near, "00000400", "eth0"), "fe80::1%eth0", 2},
		{"no router", line(none, "00", none, "ffffffff", "lo") + line(far, "40", none, "00000100", "eth0"), "invalid IP", 0},
		{"damaged", "x y\n" + line(none, "00", "zz", "00000400", "eth0"), "invalid IP", 0},
	} {
		router, iface := readRoutes6(c.table, index)
		if router.String() != c.want || iface != c.iface {
			t.Errorf("%s: %s on %d", c.name, router, iface)
		}
	}
}
