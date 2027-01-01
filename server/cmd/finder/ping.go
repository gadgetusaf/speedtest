package main

import (
	"encoding/binary"
	"errors"
	"net/netip"
	"time"
)

// reply is what came back from a ping.
type reply struct {
	from netip.Addr
	rtt  time.Duration
	// expired means a router on the way answered, because the ping had run out
	// of steps, and not the address that was pinged.
	expired bool
}

var (
	errNoReply   = errors.New("no reply")
	errNotForUs  = errors.New("another program's ping")
	errForbidden = errors.New("this system doesn't let the finder ping without admin rights")
)

const (
	icmpReply       = 0
	icmpUnreachable = 3
	icmpRequest     = 8
	icmpExpired     = 11

	icmp6Unreachable = 1
	icmp6Expired     = 3
	icmp6Request     = 128
	icmp6Reply       = 129
)

// request builds a ping. The id tells our replies from other programs'.
func request(id uint32) []byte { return longRequest(id, 16) }

// longRequest is one of that many bytes, an even number.
func longRequest(id uint32, size int) []byte {
	p := make([]byte, size)
	p[0] = icmpRequest
	binary.BigEndian.PutUint32(p[4:], id)
	copy(p[8:], "speedtst")
	var sum uint32
	for i := 0; i < len(p); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(p[i:]))
	}
	sum = sum>>16 + sum&0xffff
	binary.BigEndian.PutUint16(p[2:], ^uint16(sum+sum>>16))
	return p
}

// request6 is the same for IPv6. There the system works out the checksum.
func request6(id uint32) []byte {
	p := request(id)
	p[0], p[2], p[3] = icmp6Request, 0, 0
	return p
}

// parse6 reads an ICMPv6 message. Systems leave out the IPv6 header before it.
func parse6(b []byte, id uint32) (expired bool, err error) {
	if len(b) < 8 {
		return false, errNotForUs
	}
	switch b[0] {
	case icmp6Reply:
		if binary.BigEndian.Uint32(b[4:]) == id {
			return false, nil
		}
	case icmp6Expired, icmp6Unreachable:
		// The start of our own ping comes back inside, behind its header of 40 bytes.
		const header = 40
		ours := b[8:]
		if len(ours) >= header+8 && ours[0]>>4 == 6 && ours[6] == 58 && ours[header] == icmp6Request && binary.BigEndian.Uint32(ours[header+4:]) == id {
			if b[0] == icmp6Expired {
				return true, nil
			}
			return false, errNoReply
		}
	}
	return false, errNotForUs
}

// parse reads a packet that begins with its IPv4 header.
func parse(b []byte, id uint32) (expired bool, err error) {
	icmp, ok := payload(b)
	if !ok {
		return false, errNotForUs
	}
	switch icmp[0] {
	case icmpReply:
		if binary.BigEndian.Uint32(icmp[4:]) == id {
			return false, nil
		}
	case icmpExpired, icmpUnreachable:
		// The start of our own ping comes back inside.
		if ours, ok := payload(icmp[8:]); ok && ours[0] == icmpRequest && binary.BigEndian.Uint32(ours[4:]) == id {
			if icmp[0] == icmpExpired {
				return true, nil
			}
			return false, errNoReply
		}
	}
	return false, errNotForUs
}

// payload skips an IPv4 header and returns at least the 8 bytes every ICMP message has.
func payload(b []byte) ([]byte, bool) {
	if len(b) < 20 || b[0]>>4 != 4 || b[9] != 1 {
		return nil, false
	}
	n := int(b[0]&15) * 4
	if n < 20 || len(b) < n+8 {
		return nil, false
	}
	return b[n:], true
}
