package main

import (
	"net"
	"net/netip"
	"syscall"
)

const scoped = 0x1000000 // RTF_IFSCOPE: only for programs that ask for one interface

// defaultRoute finds the home router: the way out that isn't a VPN.
// Go prefers another package for this, but it isn't in the standard library.
func defaultRoute() (router netip.Addr, iface int) {
	rib, err := syscall.RouteRIB(syscall.NET_RT_DUMP, 0)
	if err != nil {
		return
	}
	msgs, err := syscall.ParseRoutingMessage(rib)
	if err != nil {
		return
	}
	for _, m := range msgs {
		r, ok := m.(*syscall.RouteMessage)
		if !ok || r.Header.Flags&syscall.RTF_UP == 0 || r.Header.Flags&syscall.RTF_GATEWAY == 0 {
			continue
		}
		as, err := syscall.ParseRoutingSockaddr(m)
		if err != nil || len(as) < 2 {
			continue
		}
		to, ok := as[0].(*syscall.SockaddrInet4)
		via, ok2 := as[1].(*syscall.SockaddrInet4)
		if !ok || !ok2 || to.Addr != [4]byte{} {
			continue
		}
		i, err := net.InterfaceByIndex(int(r.Header.Index))
		if err != nil || i.Flags&net.FlagPointToPoint != 0 {
			continue
		}
		if own := r.Header.Flags&scoped == 0; own || !router.IsValid() {
			router, iface = netip.AddrFrom4(via.Addr), i.Index
			if own {
				return
			}
		}
	}
	return
}
