package main

import (
	"encoding/binary"
	"encoding/hex"
	"net"
	"net/netip"
	"os"
	"strconv"
	"strings"
)

// defaultRoute finds the home router: the way out that isn't a VPN.
func defaultRoute() (router netip.Addr, iface int) {
	b, _ := os.ReadFile("/proc/net/route")
	return readRoutes(string(b), func(name string) (int, bool) {
		i, err := net.InterfaceByName(name)
		if err != nil || !homeward(i) {
			return 0, false
		}
		return i.Index, true
	})
}

func readRoutes(table string, index func(string) (int, bool)) (router netip.Addr, iface int) {
	best := int(^uint(0) >> 1)
	for line := range strings.Lines(table) {
		f := strings.Fields(line) // interface, destination, gateway, flags, ..., metric, mask
		if len(f) < 8 || f[1] != "00000000" || f[7] != "00000000" {
			continue
		}
		gateway, err := hex.DecodeString(f[2])
		metric, err2 := strconv.Atoi(f[6])
		if err != nil || err2 != nil || len(gateway) != 4 || metric >= best {
			continue
		}
		i, ok := index(f[0])
		if !ok {
			continue
		}
		// The kernel prints the address as a number in the processor's own order.
		var a [4]byte
		binary.NativeEndian.PutUint32(a[:], binary.BigEndian.Uint32(gateway))
		if a == [4]byte{} {
			continue
		}
		router, iface, best = netip.AddrFrom4(a), i, metric
	}
	return
}

// defaultRoute6 is the same for IPv6.
func defaultRoute6() (router netip.Addr, iface int) {
	b, _ := os.ReadFile("/proc/net/ipv6_route")
	return readRoutes6(string(b), func(name string) (int, bool) {
		i, err := net.InterfaceByName(name)
		if err != nil || !homeward(i) {
			return 0, false
		}
		return i.Index, true
	})
}

func readRoutes6(table string, index func(string) (int, bool)) (router netip.Addr, iface int) {
	const everywhere = "00000000000000000000000000000000"
	best := uint64(1 << 32)
	for line := range strings.Lines(table) {
		// to, its length, from, its length, router, metric, references, uses, flags, interface
		f := strings.Fields(line)
		if len(f) != 10 || f[0] != everywhere || f[1] != "00" || f[3] != "00" || f[4] == everywhere {
			continue
		}
		b, err := hex.DecodeString(f[4])
		metric, err2 := strconv.ParseUint(f[5], 16, 32)
		if err != nil || err2 != nil || len(b) != 16 || metric >= best {
			continue
		}
		i, ok := index(f[9])
		if !ok {
			continue
		}
		if router = netip.AddrFrom16([16]byte(b)); router.IsLinkLocalUnicast() {
			router = router.WithZone(f[9])
		}
		iface, best = i, metric
	}
	return
}
