package main

import (
	"net"
	"net/netip"
	"os"
	"runtime"
	"syscall"
	"testing"
)

// A step that refuses to connect is there, also as Windows says it.
func TestGapsFndwatchRefused(t *testing.T) {
	for err, want := range map[error]bool{
		syscall.ECONNREFUSED: true, syscall.Errno(10061): true, // WSAECONNREFUSED
		syscall.EHOSTUNREACH: false, syscall.Errno(10065): false, // WSAEHOSTUNREACH
		os.ErrDeadlineExceeded: false,
	} {
		err = &net.OpError{Op: "dial", Net: "tcp4", Err: os.NewSyscallError("connect", err)}
		if refused(err) != want {
			t.Errorf("%v: refused is %v, want %v", err, !want, want)
		}
	}
}

// On macOS 0.0.0.0 is this computer, but can't be pinged, like a router that ignores pings.
func TestGapsFndwatchConnectingDecides(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("only macOS has such an address")
	}
	port := func(l net.Listener) uint16 { return uint16(l.Addr().(*net.TCPAddr).Port) }
	var l [2]net.Listener
	for i := range l {
		var err error
		if l[i], err = net.Listen("tcp4", "127.0.0.1:0"); err != nil {
			t.Fatal(err)
		}
		defer l[i].Close()
	}
	l[1].Close()
	a := netip.IPv4Unspecified()
	for _, c := range []struct {
		name   string
		second bool
		ports  []uint16
		want   bool
	}{
		{"only pinged", false, []uint16{port(l[0])}, false},
		{"no port to try", true, nil, false},
		{"connected", true, []uint16{port(l[0])}, true},
		{"refused", true, []uint16{port(l[1])}, true},
	} {
		if _, ok := ask(a, c.second, c.ports...); ok != c.want {
			t.Errorf("%s: answered is %v, want %v", c.name, ok, c.want)
		}
	}
}
