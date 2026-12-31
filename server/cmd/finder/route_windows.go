package main

import (
	"bytes"
	"net"
	"net/netip"
	"strconv"
	"syscall"
	"unsafe"
)

// defaultRoute finds the home router: the way out that isn't a VPN.
func defaultRoute() (router netip.Addr, iface int) {
	from, _ := wayOut(net.Dial)
	return homeAdapter(adapters(), from)
}

// adapters lists the network connections, with their IPv4 addresses.
func adapters() (list []adapter) {
	size := uint32(16 << 10)
	for range 3 {
		buf := make([]byte, size)
		first := (*syscall.IpAdapterInfo)(unsafe.Pointer(&buf[0]))
		err := syscall.GetAdaptersInfo(first, &size)
		if err == syscall.ERROR_BUFFER_OVERFLOW {
			continue // size now says how much it needs
		}
		if err != nil {
			return nil
		}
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
		return list
	}
	return nil
}

var bestRoute = iphlpapi.NewProc("GetBestRoute2")

// routeRow is MIB_IPFORWARD_ROW2.
type routeRow struct {
	luid      uint64
	index     uint32
	to        socketAddress
	length    uint32
	via       socketAddress
	remaining [32]byte
}

// defaultRoute6 is the same for IPv6. It asks for the way to a public service by each connection.
func defaultRoute6() (router netip.Addr, iface int) {
	from, _ := wayOut6(net.Dial)
	for _, a := range adapters() {
		if windowsTunnel(a.kind, a.about) {
			continue
		}
		to := address6(publicServices6[0])
		var row routeRow
		var own socketAddress
		if status, _, _ := bestRoute.Call(0, uintptr(a.index), 0, uintptr(unsafe.Pointer(&to)), 0, uintptr(unsafe.Pointer(&row)), uintptr(unsafe.Pointer(&own))); status != 0 {
			continue
		}
		via := netip.AddrFrom16(row.via.address)
		if row.via.family != syscall.AF_INET6 || via.IsUnspecified() {
			continue
		}
		if via.IsLinkLocalUnicast() {
			via = via.WithZone(strconv.Itoa(a.index))
		}
		if netip.AddrFrom16(own.address) == from {
			return via, a.index
		}
		if iface == 0 {
			router, iface = via, a.index
		}
	}
	return
}

// text reads a string that ends with a zero.
func text(b []byte) string {
	b, _, _ = bytes.Cut(b, []byte{0})
	return string(b)
}
