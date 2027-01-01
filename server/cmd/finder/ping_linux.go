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
	fromICMP6   = 3  // SO_EE_ORIGIN_ICMP6
)

// Linux lets users ping if net.ipv4.ping_group_range includes them. Otherwise it
// takes admin rights, or Docker's usual ones.
func pingSocket(six bool) (s int, raw bool, err error) {
	family, protocol, level, option := syscall.AF_INET, syscall.IPPROTO_ICMP, syscall.IPPROTO_IP, syscall.IP_RECVERR
	if six {
		family, protocol, level, option = syscall.AF_INET6, syscall.IPPROTO_ICMPV6, syscall.IPPROTO_IPV6, syscall.IPV6_RECVERR
	}
	s, err = syscall.Socket(family, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, protocol)
	if err == nil {
		// Needed to hear about routers' answers.
		if err = syscall.SetsockoptInt(s, level, option, 1); err != nil {
			syscall.Close(s)
		}
		return s, false, err
	}
	if s, err = syscall.Socket(family, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, protocol); errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		return s, true, errForbidden
	}
	return s, true, err
}

// receive returns a packet, for IPv4 with its header, or no bytes if a router
// answered that the ping had run out of steps.
func receive(s int, buf []byte, raw, six bool, id uint32) (int, netip.Addr, error) {
	if raw {
		n, from, err := syscall.Recvfrom(s, buf, 0)
		return n, address(from), err
	}
	// The kernel leaves the header out, and uses half of our id to tell which
	// socket gets the reply. Put both back, so there is one kind of packet to read.
	header := 20
	if six {
		header = 0 // IPv6 never has it
	}
	n, from, err := syscall.Recvfrom(s, buf[header:], 0)
	if err == nil {
		if !six {
			clear(buf[:header])
			buf[0], buf[9] = 0x45, 1
		}
		binary.BigEndian.PutUint16(buf[header+4:], uint16(id>>16))
		return n + header, address(from), nil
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
		if m.Header.Level == syscall.IPPROTO_IPV6 && m.Header.Type == syscall.IPV6_RECVERR && len(d) >= extendedErr+24 && d[4] == fromICMP6 && d[5] == icmp6Expired {
			return 0, netip.AddrFrom16([16]byte(d[extendedErr+8 : extendedErr+24])), nil
		}
	}
	return 0, netip.Addr{}, errNoReply
}

// dontSplit makes a packet that is too long for the way get lost instead of being split. If the
// system already knows that it is too long, it says so.
func dontSplit(s int) error {
	return syscall.SetsockoptInt(s, syscall.IPPROTO_IP, syscall.IP_MTU_DISCOVER, syscall.IP_PMTUDISC_DO)
}
