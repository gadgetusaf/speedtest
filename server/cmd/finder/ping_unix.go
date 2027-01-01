//go:build darwin || linux

package main

import (
	"errors"
	"math/rand/v2"
	"net"
	"net/netip"
	"strconv"
	"syscall"
	"time"
)

// ping sends one ping that may take ttl steps. It opens a socket each time: at
// one every two seconds that costs nothing, and survives any network change.
func ping(to netip.Addr, ttl int, timeout time.Duration) (reply, error) {
	r, _, err := exchange(to, ttl, 0, timeout)
	return r, err
}

// exchange is a ping that can be as long as `whole` says, its IPv4 header included. It is then
// never split on its way. `told` means that it failed and something said so: a router on the way,
// or this system, which knows when a packet is too long. Without that, it just vanished.
func exchange(to netip.Addr, ttl, whole int, timeout time.Duration) (r reply, told bool, err error) {
	six := to.Is6()
	s, raw, err := pingSocket(six)
	if err != nil {
		return reply{}, false, err
	}
	defer syscall.Close(s)
	id := rand.Uint32()
	level, option, packet, read := syscall.IPPROTO_IP, syscall.IP_TTL, request(id), parse
	var there syscall.Sockaddr
	if six {
		level, option, packet, read = syscall.IPPROTO_IPV6, syscall.IPV6_UNICAST_HOPS, request6(id), parse6
		there = &syscall.SockaddrInet6{Addr: to.As16(), ZoneId: zoneIndex(to.Zone())}
	} else {
		there = &syscall.SockaddrInet4{Addr: to.As4()}
	}
	if err := syscall.SetsockoptInt(s, level, option, ttl); err != nil {
		return reply{}, false, err
	}
	if whole > 0 {
		if err := dontSplit(s); err != nil {
			return reply{}, false, err
		}
		packet = longRequest(id, whole-20)
	}
	start := time.Now()
	if err := syscall.Sendto(s, packet, 0, there); err != nil {
		return reply{}, errors.Is(err, syscall.EMSGSIZE), err
	}
	buf := make([]byte, 1500)
	for {
		left := timeout - time.Since(start)
		if left < time.Millisecond {
			return reply{}, false, errNoReply
		}
		tv := syscall.NsecToTimeval(left.Nanoseconds())
		if err := syscall.SetsockoptTimeval(s, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv); err != nil {
			return reply{}, false, err
		}
		n, from, err := receive(s, buf, raw, six, id)
		if errors.Is(err, syscall.EINTR) || errors.Is(err, syscall.EAGAIN) {
			continue // the time check above ends this
		}
		if err != nil {
			return reply{}, errors.Is(err, errNoReply) || errors.Is(err, syscall.EMSGSIZE), err
		}
		r := reply{from: from, rtt: time.Since(start)}
		if n == 0 { // Linux told us directly that a router answered
			r.expired = true
			return r, false, nil
		}
		if r.expired, err = read(buf[:n], id); errors.Is(err, errNotForUs) {
			continue
		}
		return r, err != nil, err
	}
}

func address(sa syscall.Sockaddr) netip.Addr {
	switch a := sa.(type) {
	case *syscall.SockaddrInet4:
		return netip.AddrFrom4(a.Addr)
	case *syscall.SockaddrInet6:
		return netip.AddrFrom16(a.Addr)
	}
	return netip.Addr{}
}

// zoneIndex is the number of the connection that an address like fe80::1%en0 is on.
func zoneIndex(zone string) uint32 {
	if zone == "" {
		return 0
	}
	if i, err := net.InterfaceByName(zone); err == nil {
		return uint32(i.Index)
	}
	n, _ := strconv.ParseUint(zone, 10, 32)
	return uint32(n)
}
