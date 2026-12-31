package main

import (
	"net/netip"
	"strconv"
	"syscall"
	"time"
	"unsafe"
)

var (
	iphlpapi   = syscall.NewLazyDLL("iphlpapi.dll")
	icmpCreate = iphlpapi.NewProc("IcmpCreateFile")
	icmpSend   = iphlpapi.NewProc("IcmpSendEcho")
	icmpClose  = iphlpapi.NewProc("IcmpCloseHandle")
	icmpNew6   = iphlpapi.NewProc("Icmp6CreateFile")
	icmpSend6  = iphlpapi.NewProc("Icmp6SendEcho2")

	kernel32  = syscall.NewLazyDLL("kernel32.dll")
	counter   = kernel32.NewProc("QueryPerformanceCounter")
	frequency = kernel32.NewProc("QueryPerformanceFrequency")
)

// Go's clock moves in steps here, which can be longer than a whole ping.
func init() {
	read := func(p *syscall.LazyProc) (n int64) {
		p.Call(uintptr(unsafe.Pointer(&n)))
		return n
	}
	perSecond := float64(read(frequency))
	stopwatch = func() func() time.Duration {
		start := read(counter)
		return func() time.Duration { return time.Duration(float64(read(counter)-start) / perSecond * 1e9) }
	}
}

const statusExpired = 11013 // IP_TTL_EXPIRED_TRANSIT

// IP_OPTION_INFORMATION
type ipOptions struct {
	ttl, tos, flags, size uint8
	data                  uintptr
}

// ICMP_ECHO_REPLY
type echoReply struct {
	address        [4]byte
	status, rtt    uint32
	size, reserved uint16
	data           uintptr
	options        ipOptions
}

// ping sends one ping that may take ttl steps. Windows does it for any user.
func ping(to netip.Addr, ttl int, timeout time.Duration) (reply, error) {
	if timeout <= 0 {
		return reply{}, errNoReply // Windows would take less than nothing for weeks
	}
	if to.Is6() {
		return ping6(to, ttl, timeout)
	}
	h, _, err := icmpCreate.Call()
	if syscall.Handle(h) == syscall.InvalidHandle {
		return reply{}, err
	}
	defer icmpClose.Call(h)
	data := []byte("speedtst")
	options := ipOptions{ttl: uint8(ttl)}
	addr := to.As4()
	// Room for the reply, its data and an error message, as Windows asks.
	buf := make([]echoReply, 4)
	elapsed := stopwatch()
	n, _, _ := icmpSend.Call(h, uintptr(*(*uint32)(unsafe.Pointer(&addr))),
		uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)), uintptr(unsafe.Pointer(&options)),
		uintptr(unsafe.Pointer(&buf[0])), unsafe.Sizeof(buf[0])*uintptr(len(buf)), uintptr(timeout.Milliseconds()))
	r := reply{from: netip.AddrFrom4(buf[0].address), rtt: elapsed(), expired: buf[0].status == statusExpired}
	if (n == 0 || buf[0].status != 0) && !r.expired {
		return reply{}, errNoReply
	}
	return r, nil
}

// socketAddress is SOCKADDR_IN6, and SOCKADDR_INET with an IPv6 address in it.
type socketAddress struct {
	family, port uint16
	flow         uint32
	address      [16]byte
	scope        uint32
}

func address6(a netip.Addr) socketAddress {
	scope, _ := strconv.ParseUint(a.Zone(), 10, 32) // defaultRoute6 writes a number
	return socketAddress{family: syscall.AF_INET6, address: a.As16(), scope: uint32(scope)}
}

// echoReply6 is ICMPV6_ECHO_REPLY. The address in it is packed, so its parts are by hand.
type echoReply6 struct {
	port    uint16
	flow    [4]byte
	address [16]byte
	scope   [4]byte
	_       [2]byte
	status  uint32
	rtt     uint32
}

func ping6(to netip.Addr, ttl int, timeout time.Duration) (reply, error) {
	h, _, err := icmpNew6.Call()
	if syscall.Handle(h) == syscall.InvalidHandle {
		return reply{}, err
	}
	defer icmpClose.Call(h)
	data := []byte("speedtst")
	options := ipOptions{ttl: uint8(ttl)}
	from, there := socketAddress{family: syscall.AF_INET6}, address6(to)
	buf := make([]uint64, 64) // for the reply, its data and an error message
	elapsed := stopwatch()
	n, _, _ := icmpSend6.Call(h, 0, 0, 0, uintptr(unsafe.Pointer(&from)), uintptr(unsafe.Pointer(&there)),
		uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)), uintptr(unsafe.Pointer(&options)),
		uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)*8), uintptr(timeout.Milliseconds()))
	got := (*echoReply6)(unsafe.Pointer(&buf[0]))
	r := reply{from: netip.AddrFrom16(got.address), rtt: elapsed(), expired: got.status == statusExpired}
	if (n == 0 || got.status != 0) && !r.expired {
		return reply{}, errNoReply
	}
	return r, nil
}
