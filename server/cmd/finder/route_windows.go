package main

import (
	"net/netip"
	"syscall"
	"unsafe"
)

// defaultRoute finds the home router: the way out that isn't a VPN.
func defaultRoute() (router netip.Addr, iface int) {
	size := uint32(16 << 10)
	for range 3 {
		buf := make([]byte, size)
		first := (*syscall.IpAdapterInfo)(unsafe.Pointer(&buf[0]))
		err := syscall.GetAdaptersInfo(first, &size)
		if err == syscall.ERROR_BUFFER_OVERFLOW {
			continue // size now says how much it needs
		}
		if err != nil {
			return
		}
		for a := first; a != nil; a = a.Next {
			const ppp, tunnel, other = 23, 131, 53 // what VPNs show up as
			if a.Type == ppp || a.Type == tunnel || a.Type == other {
				continue
			}
			text := a.GatewayList.IpAddress.String[:]
			n := 0
			for n < len(text) && text[n] != 0 {
				n++
			}
			if ip, err := netip.ParseAddr(string(text[:n])); err == nil && ip.Is4() && !ip.IsUnspecified() {
				return ip, int(a.Index)
			}
		}
		return
	}
	return
}
