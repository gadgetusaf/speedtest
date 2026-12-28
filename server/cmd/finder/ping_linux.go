package main

import (
	"encoding/binary"
	"errors"
	"net/netip"
	"syscall"
)

const (
	extendedErr = 16 // size of struct sock_extended_err
	fromICMP    = 2  // SO_EE_ORIGIN_ICMP
)

// Linux lets users ping if net.ipv4.ping_group_range includes them. Otherwise it
// takes admin rights, or Docker's usual ones.
func pingSocket() (s int, raw bool, err error) {
	s, err = syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, syscall.IPPROTO_ICMP)
	if err == nil {
		// Needed to hear about routers' answers.
		if err = syscall.SetsockoptInt(s, syscall.IPPROTO_IP, syscall.IP_RECVERR, 1); err != nil {
			syscall.Close(s)
		}
		return s, false, err
	}
	if s, err = syscall.Socket(syscall.AF_INET, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, syscall.IPPROTO_ICMP); errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		return s, true, errForbidden
	}
	return s, true, err
}

// receive returns a packet with its IPv4 header, or no bytes if a router
// answered that the ping had run out of steps.
func receive(s int, buf []byte, raw bool, id uint32) (int, netip.Addr, error) {
	if raw {
		n, from, err := syscall.Recvfrom(s, buf, 0)
		return n, address(from), err
	}
	// The kernel leaves the header out, and uses half of our id to tell which
	// socket gets the reply. Put both back, so there is one kind of packet to read.
	n, from, err := syscall.Recvfrom(s, buf[20:], 0)
	if err == nil {
		clear(buf[:20])
		buf[0], buf[9] = 0x45, 1
		binary.BigEndian.PutUint16(buf[24:], uint16(id>>16))
		return n + 20, address(from), nil
	}
	if errors.Is(err, syscall.EAGAIN) || errors.Is(err, syscall.EINTR) {
		return 0, netip.Addr{}, err
	}
	oob := make([]byte, 512)
	_, oobn, _, _, e := syscall.Recvmsg(s, buf, oob, syscall.MSG_ERRQUEUE|syscall.MSG_DONTWAIT)
	if e != nil {
		return 0, netip.Addr{}, err
	}
	msgs, e := syscall.ParseSocketControlMessage(oob[:oobn])
	if e != nil {
		return 0, netip.Addr{}, err
	}
	for _, m := range msgs {
		d := m.Data
		// The error, then the address of the router that sent it.
		if m.Header.Level == syscall.IPPROTO_IP && m.Header.Type == syscall.IP_RECVERR && len(d) >= extendedErr+8 && d[4] == fromICMP && d[5] == icmpExpired {
			return 0, netip.AddrFrom4([4]byte(d[extendedErr+4 : extendedErr+8])), nil
		}
	}
	return 0, netip.Addr{}, errNoReply
}
