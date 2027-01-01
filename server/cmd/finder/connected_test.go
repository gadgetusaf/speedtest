package main

import (
	"strings"
	"testing"
	"time"
)

func contains(text string, parts ...string) bool {
	for _, p := range parts {
		if !strings.Contains(text, p) {
			return false
		}
	}
	return true
}

func TestLowTestsSayIfWifiOrThePortMayBeWhy(t *testing.T) {
	const wifi, port = "was on Wi-Fi, which may be the reason", "ran at 100 Mbps, which may be the reason"
	for name, c := range map[string]struct {
		low  speedTest
		want string
	}{
		"Wi-Fi":                  {speedTest{Down: 94, Up: 20, How: byWifi}, wifi},
		"a slow port":            {speedTest{Down: 94, Up: 20, How: byCable, Port: 100}, port},
		"both ways at the port":  {speedTest{Down: 94, Up: 93, How: byCable, Port: 100}, port},
		"only the upload is low": {speedTest{Down: 400, Up: 5, How: byCable, Port: 100}, ""},
		"not near the port":      {speedTest{Down: 50, Up: 20, How: byCable, Port: 100}, ""},
		"a fast port":            {speedTest{Down: 94, Up: 20, How: byCable, Port: 1000}, ""},
		"unknown":                {speedTest{Down: 94, Up: 20, How: unsure}, ""},
		"an older finder":        {speedTest{Down: 94, Up: 20}, ""},
	} {
		tests := []speedTest{{Down: 400, Up: 20}, {Down: 400, Up: 20}, {Down: 400, Up: 20}, {Down: 400, Up: 20}}
		if name == "both ways at the port" {
			for i := range tests {
				tests[i].Up = 400
			}
		}
		c.low.Low, c.low.Again, c.low.Home = true, true, "quiet"
		text := strings.Join(testsText(append(tests, c.low)), "\n")
		if c.want != "" && !strings.Contains(text, c.want) || c.want == "" && strings.Contains(text, "may be the reason") {
			t.Errorf("%s: want %q in\n%s", name, c.want, text)
		}
	}
}

func TestTestsSayHowTheComputerIsConnected(t *testing.T) {
	inHomes(t, func(t *testing.T) {
		h := &home{t: t, calm: true, perDay: 24, seed: 3, net: &fakeNet{}, how: connection{byCable, 100}}
		h.live(3 * time.Hour)
		r := h.results().Tests
		if len(r) == 0 || r[0].How != byCable || r[0].Port != 100 {
			t.Errorf("%+v", r)
		}
	})
}

func TestVirtualAdaptersSayNothingAboutTheirSpeed(t *testing.T) {
	for _, about := range []string{"Red Hat VirtIO Ethernet Adapter", "vmxnet3 Ethernet Adapter", "Microsoft Hyper-V Network Adapter", "Intel(R) PRO/1000 MT Desktop Adapter", "Xen Net Device Driver"} {
		if got := readWindows(6, 1_000_000_000, about); got != (connection{How: unsure}) {
			t.Errorf("%s: %+v", about, got)
		}
	}
}
