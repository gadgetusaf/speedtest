package main

import (
	"context"
	"net"
	"testing"
	"time"
)

// One dead name server of several slows lookups down, but they work.
func TestLookupPassesADeadServer(t *testing.T) {
	listen := func() *net.UDPConn {
		c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	dead, works := listen(), listen()
	go func() {
		b := make([]byte, 1500)
		for {
			n, from, err := works.ReadFromUDP(b)
			if err != nil {
				return
			}
			b[2], b[3] = b[2]|0x80, 0x83 // an answer: there is no such name
			works.WriteToUDP(b[:n], from)
		}
	}()
	// The first `n` tries go to the dead one, whatever this computer's own servers are.
	after := func(n int) *net.Resolver {
		return newResolver(func(context.Context, string, string) (net.Conn, error) {
			to := works
			if n--; n >= 0 {
				to = dead
			}
			return net.DialUDP("udp4", nil, to.LocalAddr().(*net.UDPAddr))
		})
	}
	for n, want := range map[int]bool{0: true, 1: true, 99: false} {
		start := time.Now()
		if got := lookup(after(n)); got != want || time.Since(start) > slowWait+time.Second {
			t.Errorf("%d dead: %v after %v", n, got, time.Since(start))
		}
	}
}
