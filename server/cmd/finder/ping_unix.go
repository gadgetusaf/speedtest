//go:build darwin || linux

package main

import (
	"errors"
	"math/rand/v2"
	"net/netip"
	"syscall"
	"time"
)

// ping sends one ping that may take ttl steps. It opens a socket each time: at
// one every two seconds that costs nothing, and survives any network change.
func ping(to netip.Addr, ttl int, timeout time.Duration) (reply, error) {
	s, raw, err := pingSocket()
	if err != nil {
		return reply{}, err
	}
	defer syscall.Close(s)
	if err := syscall.SetsockoptInt(s, syscall.IPPROTO_IP, syscall.IP_TTL, ttl); err != nil {
		return reply{}, err
	}
	id := rand.Uint32()
	start := time.Now()
	if err := syscall.Sendto(s, request(id), 0, &syscall.SockaddrInet4{Addr: to.As4()}); err != nil {
		return reply{}, err
	}
	buf := make([]byte, 1500)
	for {
		left := timeout - time.Since(start)
		if left < time.Millisecond {
			return reply{}, errNoReply
		}
		tv := syscall.NsecToTimeval(left.Nanoseconds())
		if err := syscall.SetsockoptTimeval(s, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv); err != nil {
			return reply{}, err
		}
		n, from, err := receive(s, buf, raw, id)
		if errors.Is(err, syscall.EINTR) || errors.Is(err, syscall.EAGAIN) {
			continue // the time check above ends this
		}
		if err != nil {
			return reply{}, err
		}
		r := reply{from: from, rtt: time.Since(start)}
		if n == 0 { // Linux told us directly that a router answered
			r.expired = true
			return r, nil
		}
		if r.expired, err = parse(buf[:n], id); errors.Is(err, errNotForUs) {
			continue
		}
		return r, err
	}
}

func address(sa syscall.Sockaddr) netip.Addr {
	if v4, ok := sa.(*syscall.SockaddrInet4); ok {
		return netip.AddrFrom4(v4.Addr)
	}
	return netip.Addr{}
}
