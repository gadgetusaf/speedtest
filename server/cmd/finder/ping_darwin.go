package main

import (
	"net/netip"
	"syscall"
)

// macOS lets anyone ping with this kind of socket, and passes on routers' answers.
func pingSocket(six bool) (s int, raw bool, err error) {
	if six {
		s, err = syscall.Socket(syscall.AF_INET6, syscall.SOCK_DGRAM, syscall.IPPROTO_ICMPV6)
		return s, true, err
	}
	s, err = syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, syscall.IPPROTO_ICMP)
	return s, true, err
}

func receive(s int, buf []byte, _, _ bool, _ uint32) (int, netip.Addr, error) {
	n, from, err := syscall.Recvfrom(s, buf, 0)
	return n, address(from), err
}

// dontSplit makes a packet that is too long for the way get lost instead of being split.
func dontSplit(s int) error {
	const dontFragment = 28 // IP_DONTFRAG, which Go's package doesn't have
	return syscall.SetsockoptInt(s, syscall.IPPROTO_IP, dontFragment, 1)
}
