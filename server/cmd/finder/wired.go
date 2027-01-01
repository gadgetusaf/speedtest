package main

import (
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// connection is how this computer is connected to the home.
type connection struct {
	How  string `json:"how"`  // see below
	Port int    `json:"port"` // speed of its network port in Mbps; 0 if unknown
}

const (
	byCable = "cable"
	byWifi  = "wifi"
	unsure  = "unknown" // never taken for a cable
)

// connections remembers the answers for a minute, as some systems need a command for them.
type connections struct {
	mu   sync.Mutex
	at   time.Time
	own  netip.Addr
	last connection
}

// through says how the network connection with this address is made.
func (c *connections) through(own netip.Addr) connection {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.own == own && time.Since(c.at) < time.Minute {
		return c.last
	}
	c.own, c.at, c.last = own, time.Now(), connection{How: unsure}
	if i := interfaceOf(own); i != nil && i.Flags&(net.FlagLoopback|net.FlagPointToPoint) == 0 && !tunnel(i) {
		c.last = connected(i)
	}
	return c.last
}

// ownConnection is how this computer reaches the internet. Behind a VPN it stays unknown.
func ownConnection() connection {
	from, ok := wayOut(net.Dial)
	if !ok {
		from, ok = wayOut6(net.Dial)
	}
	if !ok {
		return connection{How: unsure}
	}
	return (&connections{}).through(from)
}

func interfaceOf(own netip.Addr) *net.Interface {
	all, _ := net.Interfaces()
	for _, i := range all {
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			if n, ok := a.(*net.IPNet); ok && n.IP.Equal(own.AsSlice()) {
				return &i
			}
		}
	}
	return nil
}

// readLinux reads what Linux says about a connection under /sys/class/net.
func readLinux(folder, name string) connection {
	at := func(parts ...string) string { return filepath.Join(append([]string{folder, name}, parts...)...) }
	there := func(path string) bool { _, err := os.Stat(path); return err == nil }
	if name == "" || filepath.Base(name) != name {
		return connection{How: unsure}
	}
	if there(at("wireless")) || there(at("phy80211")) {
		return connection{How: byWifi}
	}
	// Home servers often have a bridge, which is as good as the one real port in it.
	if ports, err := os.ReadDir(at("brif")); err == nil {
		found := connection{How: unsure}
		real := 0
		for _, p := range ports {
			if there(filepath.Join(folder, p.Name(), "brif")) {
				return connection{How: unsure}
			}
			if c := readLinux(folder, p.Name()); c.How != unsure {
				found = c
				real++
			}
		}
		if real != 1 {
			return connection{How: unsure}
		}
		return found
	}
	// Without a device it is a VPN or the like. In a virtual machine nobody knows what the
	// computer around it uses.
	driver, _ := os.Readlink(at("device", "driver"))
	switch filepath.Base(driver) {
	case ".", "virtio_net", "vmxnet3", "hv_netvsc", "vif", "xen_netfront", "e1000":
		return connection{How: unsure}
	}
	b, _ := os.ReadFile(at("speed"))
	return connection{byCable, readPort(string(b))}
}

// linuxTunnel finds interfaces that a program made, such as OpenVPN's and ZeroTier's: only
// those have this file, also if they look like Ethernet. Bridges, such as Docker's, don't.
func linuxTunnel(folder, name string) bool {
	if name == "" || filepath.Base(name) != name {
		return false
	}
	_, err := os.Stat(filepath.Join(folder, name, "tun_flags"))
	return err == nil
}

// linuxVPN also knows WireGuard, which the system itself makes. Not clat: that only carries IPv4
// over a line that has IPv6 alone.
func linuxVPN(folder, name string) bool {
	if name == "" || filepath.Base(name) != name || strings.HasPrefix(name, "clat") {
		return false
	}
	about, _ := os.ReadFile(filepath.Join(folder, name, "uevent"))
	return linuxTunnel(folder, name) || slices.Contains(strings.Fields(string(about)), "DEVTYPE=wireguard")
}

// readPorts finds a device, such as en0, in what macOS' networksetup lists.
func readPorts(list, device string) (kind string) {
	for line := range strings.Lines(list) {
		line = strings.TrimSpace(line)
		if name, ok := strings.CutPrefix(line, "Hardware Port: "); ok {
			kind = name
		} else if line == "Device: "+device {
			return kind
		}
	}
	return ""
}

var media = regexp.MustCompile(`(?m)^\s*media:.*?\(?\b(\d+(?:\.\d+)?)(G?)[Bb]ase-?T`)

// readMedia finds a cable's speed in what macOS' ifconfig prints, such as
// "media: autoselect (1000baseT <full-duplex>)". It is 0 without a cable.
func readMedia(text string) int {
	m := media.FindStringSubmatch(text)
	if m == nil {
		return 0
	}
	n, err := strconv.ParseFloat(m[1], 64)
	if m[2] != "" {
		n *= 1000
	}
	if err != nil || n > 1_000_000 {
		return 0
	}
	return int(n)
}

// readMac puts the two together.
func readMac(kind, ifconfig string) connection {
	if kind == "Wi-Fi" || kind == "AirPort" {
		return connection{How: byWifi}
	}
	if speed := readMedia(ifconfig); speed > 0 {
		return connection{byCable, speed}
	}
	return connection{How: unsure}
}

// madeUp is what network adapters of virtual machines call themselves. What the computer
// around one uses, nobody inside knows.
var madeUp = []string{"virtual", "hyper-v", "virtio", "vmxnet", "xen", "parallels", "pro/1000 mt", "aws pv"}

// readWindows reads the kind, speed in bits per second and name that Windows gives.
func readWindows(kind, speed uint32, about string) connection {
	const ethernet, wifi = 6, 71
	about = strings.ToLower(about)
	switch {
	case kind == wifi:
		return connection{How: byWifi}
	case kind != ethernet || strings.Contains(about, "vpn") || strings.Contains(about, "tap-"),
		slices.ContainsFunc(madeUp, func(s string) bool { return strings.Contains(about, s) }):
		return connection{How: unsure} // what is behind it could be anything
	case speed == 1<<32-1: // it has no room for more than 4.29 Gbps
		return connection{How: byCable}
	}
	return connection{byCable, int(speed / 1_000_000)}
}
