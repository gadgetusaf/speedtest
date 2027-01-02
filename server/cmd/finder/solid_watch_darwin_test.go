package main

import (
	"net"
	"net/netip"
	"syscall"
	"testing"
)

// Some VPNs take half of all addresses, and macOS lists that before the real way out.
func TestHalfOfAllAddressesIsNoWayOut(t *testing.T) {
	all, _ := net.Interfaces()
	iface := 0
	for _, i := range all {
		if homeward(&i) && i.Flags&net.FlagLoopback != 0 {
			iface = i.Index // any that counts as one that can lead home
		}
	}
	if iface == 0 {
		t.Skip("no connection to use")
	}
	four := func(a ...byte) []byte {
		return append([]byte{16, syscall.AF_INET, 0, 0}, append(a, make([]byte, 8)...)...)
	}
	six := func(first, last byte) []byte {
		b := make([]byte, 28)
		b[0], b[1], b[8], b[23] = 28, syscall.AF_INET6, first, last
		return b
	}
	route := func(parts ...[]byte) syscall.RoutingMessage {
		m := &syscall.RouteMessage{Header: syscall.RtMsghdr{Type: syscall.RTM_GET, Index: uint16(iface), Flags: syscall.RTF_UP | syscall.RTF_GATEWAY, Addrs: 1<<len(parts) - 1}}
		for _, p := range parts {
			m.Data = append(m.Data, p...)
		}
		return m
	}
	read4 := func(_, via syscall.Sockaddr) netip.Addr { return netip.AddrFrom4(via.(*syscall.SockaddrInet4).Addr) }
	read6 := func(_, via syscall.Sockaddr) netip.Addr { return netip.AddrFrom16(via.(*syscall.SockaddrInet6).Addr) }
	half := []byte{5, 0, 0, 0, 128, 0, 0, 0} // the system leaves out the zeros at the end
	half6 := []byte{9, 0, 0, 0, 0, 0, 0, 0, 128, 0, 0, 0}
	none := []byte{0, 0, 0, 0}
	if got, _ := homeRoute([]syscall.RoutingMessage{route(four(0, 0, 0, 0), four(10, 8, 0, 1), half), route(four(0, 0, 0, 0), four(192, 168, 1, 1), none)}, read4); got != netip.MustParseAddr("192.168.1.1") {
		t.Errorf("the router is %v", got)
	}
	if got, _ := homeRoute([]syscall.RoutingMessage{route(six(0, 0), six(0xfd, 1), half6), route(six(0, 0), six(0xfd, 2), none)}, read6); got != netip.MustParseAddr("fd00::2") {
		t.Errorf("over IPv6 the router is %v", got)
	}
	if got, _ := homeRoute([]syscall.RoutingMessage{route(four(0, 0, 0, 0), four(192, 168, 1, 1))}, read4); !got.IsValid() {
		t.Error("a route without a mask doesn't count")
	}
}

func TestAVPNInPlaceOfTheRouter(t *testing.T) {
	from := netip.MustParseAddr("10.9.0.2")
	for name, want := range map[string]bool{"utun4": true, "ipsec0": true, "feth1": true, "ppp0": false, "en0": false, "pdp_ip0": false} {
		if got := leavesByVPN(from, 0, func(netip.Addr) *net.Interface { return &net.Interface{Name: name} }); got != want {
			t.Errorf("only a way out through %s: a VPN is %t", name, got)
		}
	}
	if leavesByVPN(from, 0, func(netip.Addr) *net.Interface { return nil }) {
		t.Error("nobody has that address")
	}
}
