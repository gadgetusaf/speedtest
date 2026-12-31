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
	return routeOut(func(to, via syscall.Sockaddr) (a netip.Addr) {
		all, ok := to.(*syscall.SockaddrInet4)
		if by, ok2 := via.(*syscall.SockaddrInet4); ok && ok2 && all.Addr == [4]byte{} {
			a = netip.AddrFrom4(by.Addr)
		}
		return a
	})
}

// defaultRoute6 is the same for IPv6.
func defaultRoute6() (router netip.Addr, iface int) {
	return routeOut(func(to, via syscall.Sockaddr) (a netip.Addr) {
		all, ok := to.(*syscall.SockaddrInet6)
		by, ok2 := via.(*syscall.SockaddrInet6)
		if !ok || !ok2 || all.Addr != [16]byte{} {
			return a
		}
		if a = netip.AddrFrom16(by.Addr); a.IsLinkLocalUnicast() {
			b := by.Addr
			b[2], b[3] = 0, 0 // macOS keeps the number of the connection here
			a = netip.AddrFrom16(b)
		}
		return a
	})
}

// routeOut finds a route to everywhere. `read` returns its router, or nothing if it is another kind.
func routeOut(read func(to, via syscall.Sockaddr) netip.Addr) (router netip.Addr, iface int) {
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
		by := read(as[0], as[1])
		if !by.IsValid() {
			continue
		}
		i, err := net.InterfaceByIndex(int(r.Header.Index))
		if err != nil || !homeward(i) {
			continue
		}
		if by.Is6() && by.IsLinkLocalUnicast() {
			by = by.WithZone(i.Name)
		}
		if own := r.Header.Flags&scoped == 0; own || !router.IsValid() {
			router, iface = by, i.Index
			if own {
				return
			}
		}
	}
	return
}
