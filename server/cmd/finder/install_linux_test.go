package main

import (
	"strings"
	"testing"
)

func TestUnit(t *testing.T) {
	u := string(unit("/usr/local/bin/speedtest-finder", `https://example.com/a%20b?x="$HOME"`))
	want := `ExecStart=/usr/local/bin/speedtest-finder run -dir=/var/lib/speedtest-finder "-site=https://example.com/a%%20b?x=\"$$HOME\""` + "\n"
	if !strings.Contains(u, want) {
		t.Errorf("no %q in\n%s", want, u)
	}
}

func TestReadRoutes(t *testing.T) {
	const table = `Iface	Destination	Gateway 	Flags	RefCnt	Use	Metric	Mask		MTU	Window	IRTT
wg0	00000000	0100000A	0003	0	0	0	00000000	0	0	0
wlan0	00000000	0201A8C0	0003	0	0	600	00000000	0	0	0
eth0	00000000	0101A8C0	0003	0	0	100	00000000	0	0	0
eth0	0001A8C0	00000000	0001	0	0	100	00FFFFFF	0	0	0
broken	00000000
`
	router, i := readRoutes(table, func(n string) (int, bool) { return map[string]int{"eth0": 2, "wlan0": 3}[n], n != "wg0" })
	if router.String() != "192.168.1.1" || i != 2 {
		t.Errorf("%s on %d", router, i)
	}
	if router, _ := readRoutes("", nil); router.IsValid() {
		t.Error(router)
	}
}
