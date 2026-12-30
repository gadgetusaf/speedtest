package main

import (
	"bytes"
	"net"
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
		var list []adapter
		for a := first; a != nil; a = a.Next {
			one := adapter{kind: a.Type, about: text(a.Description[:]), index: int(a.Index)}
			one.router, _ = netip.ParseAddr(text(a.GatewayList.IpAddress.String[:]))
			for ip := &a.IpAddressList; ip != nil; ip = ip.Next {
				if own, err := netip.ParseAddr(text(ip.IpAddress.String[:])); err == nil {
					one.own = append(one.own, own)
				}
			}
			list = append(list, one)
		}
		from, _ := wayOut(net.Dial)
		return homeAdapter(list, from)
	}
	return
}

// text reads a string that ends with a zero.
func text(b []byte) string {
	b, _, _ = bytes.Cut(b, []byte{0})
	return string(b)
}
