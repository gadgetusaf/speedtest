package main

import (
	"net/netip"
	"syscall"
	"time"
	"unsafe"
)

var (
	iphlpapi   = syscall.NewLazyDLL("iphlpapi.dll")
	icmpCreate = iphlpapi.NewProc("IcmpCreateFile")
	icmpSend   = iphlpapi.NewProc("IcmpSendEcho")
	icmpClose  = iphlpapi.NewProc("IcmpCloseHandle")
)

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
	start := time.Now()
	n, _, _ := icmpSend.Call(h, uintptr(*(*uint32)(unsafe.Pointer(&addr))),
		uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)), uintptr(unsafe.Pointer(&options)),
		uintptr(unsafe.Pointer(&buf[0])), unsafe.Sizeof(buf[0])*uintptr(len(buf)), uintptr(timeout.Milliseconds()))
	r := reply{from: netip.AddrFrom4(buf[0].address), rtt: time.Since(start), expired: buf[0].status == statusExpired}
	if (n == 0 || buf[0].status != 0) && !r.expired {
		return reply{}, errNoReply
	}
	return r, nil
}
