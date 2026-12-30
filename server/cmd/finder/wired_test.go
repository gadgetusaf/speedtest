package main

import (
	"net/netip"
	"os"
	"path/filepath"
	"testing"
)

func TestLinuxConnections(t *testing.T) {
	dir := t.TempDir()
	put := func(name, text string) {
		p := filepath.Join(dir, name)
		os.MkdirAll(filepath.Dir(p), 0o700)
		if err := os.WriteFile(p, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	device := func(name, driver string) {
		os.MkdirAll(filepath.Join(dir, name, "device"), 0o700)
		if err := os.Symlink("../../drivers/"+driver, filepath.Join(dir, name, "device", "driver")); err != nil {
			t.Skip("needs links")
		}
	}
	device("eth0", "r8169")
	put("eth0/speed", "1000\n")
	device("usb0", "r8152")
	put("usb0/speed", "-1\n")
	device("ens3", "virtio_net")
	put("ens3/speed", "10000\n")
	device("wlan0", "brcmfmac")
	put("wlan0/wireless/x", "")
	put("tun0/speed", "10\n")
	put("veth1/speed", "10000\n")
	put("br0/brif/eth0", "")
	put("br0/brif/veth1", "")
	put("br1/brif/veth1", "")
	put("br2/brif/eth0", "")
	put("br2/brif/usb0", "")
	put("br3/brif/br3", "") // a circle must end
	for name, want := range map[string]connection{
		"eth0": {byCable, 1000}, "usb0": {byCable, 0}, "ens3": {unsure, 0}, "wlan0": {byWifi, 0}, "tun0": {unsure, 0}, "veth1": {unsure, 0},
		"br0": {byCable, 1000}, "br1": {unsure, 0}, "br2": {unsure, 0}, "br3": {unsure, 0}, "none": {unsure, 0}, "": {unsure, 0}, "../eth0": {unsure, 0},
	} {
		if got := readLinux(dir, name); got != want {
			t.Errorf("%q: %+v", name, got)
		}
	}
}

func TestMacConnections(t *testing.T) {
	list := "\nHardware Port: Ethernet Adapter (en3)\nDevice: en3\nEthernet Address: 26:d3\n\nHardware Port: Wi-Fi\nDevice: en0\nEthernet Address: c0\n\nHardware Port: Thunderbolt Bridge\nDevice: bridge0\n"
	for _, x := range []struct {
		device, media string
		want          connection
	}{
		{"en0", "\tmedia: autoselect\n", connection{byWifi, 0}},
		{"en3", "\tmedia: autoselect (1000baseT <full-duplex>)\n", connection{byCable, 1000}},
		{"en3", "\tmedia: autoselect (2500Base-T <full-duplex>)\n", connection{byCable, 2500}},
		{"en3", "\tmedia: 10Gbase-T <full-duplex>\n", connection{byCable, 10000}},
		{"en3", "\tmedia: autoselect (none)\n", connection{unsure, 0}},
		{"bridge0", "\tmedia: <unknown type>\n", connection{unsure, 0}},
		{"en9", "", connection{unsure, 0}},
		{"en3", "\tmedia: (99999999999999999999999baseT)\n", connection{unsure, 0}},
	} {
		if got := readMac(readPorts(list, x.device), x.media); got != x.want {
			t.Errorf("%s %q: %+v", x.device, x.media, got)
		}
	}
}

func TestWindowsConnections(t *testing.T) {
	for _, x := range []struct {
		kind, speed uint32
		about       string
		want        connection
	}{
		{71, 866_000_000, "Intel Wi-Fi 6", connection{byWifi, 0}},
		{6, 1_000_000_000, "Realtek PCIe GbE", connection{byCable, 1000}},
		{6, 1<<32 - 1, "Marvell 10G", connection{byCable, 0}},
		{6, 1<<32 - 1, "Hyper-V Virtual Ethernet Adapter", connection{unsure, 0}},
		{53, 100, "Some VPN", connection{unsure, 0}},
	} {
		if got := readWindows(x.kind, x.speed, x.about); got != x.want {
			t.Errorf("%s: %+v", x.about, got)
		}
	}
}

func TestLoopbackIsNoCable(t *testing.T) {
	c := connections{}
	if got := c.through(netip.MustParseAddr("127.0.0.1")); got.How != unsure || got.Port != 0 {
		t.Errorf("%+v", got)
	}
	if got := c.through(netip.MustParseAddr("203.0.113.1")); got.How != unsure {
		t.Errorf("%+v", got)
	}
}

func TestTunnelsAreNotHome(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"zt0", "eth0", "docker0"} {
		os.MkdirAll(filepath.Join(dir, name, "bridge"), 0o755)
	}
	os.WriteFile(filepath.Join(dir, "zt0", "tun_flags"), []byte("0x1002\n"), 0o644)
	for name, want := range map[string]bool{"zt0": true, "eth0": false, "docker0": false, "gone": false, "": false, "../x/zt0": false, "..": false} {
		if linuxTunnel(dir, name) != want {
			t.Errorf("Linux, %q: not %v", name, want)
		}
	}
	for _, c := range []struct {
		kind  uint32
		about string
		want  bool
	}{
		{6, "Intel(R) Ethernet Connection I219-V", false}, {71, "Intel(R) Wi-Fi 6 AX201 160MHz", false}, {6, "Realtek PCIe GbE Family Controller", false}, {6, "Hyper-V Virtual Ethernet Adapter", false}, {6, "", false},
		{53, "WireGuard Tunnel", true}, {53, "Wintun Userspace Tunnel", true}, {6, "TAP-Windows Adapter V9", true}, {6, "ZeroTier Virtual Port", true}, {23, "WAN Miniport (PPTP)", true}, {131, "Teredo", true},
	} {
		if windowsTunnel(c.kind, c.about) != c.want {
			t.Errorf("Windows, %d %q: not %v", c.kind, c.about, c.want)
		}
	}
}
