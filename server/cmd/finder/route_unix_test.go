//go:build darwin || linux

package main

import (
	"net"
	"runtime"
	"testing"
)

// TestTunnelsAreNotHome has the ones that Linux tells apart by a file.
func TestVPNIsNotTheWayHome(t *testing.T) {
	for _, c := range []struct {
		i    net.Interface
		want bool
	}{
		{net.Interface{Name: "none0"}, true},
		{net.Interface{Name: "none0", Flags: net.FlagPointToPoint}, false},
		{net.Interface{Name: "feth1234"}, runtime.GOOS != "darwin"},
	} {
		if got := homeward(&c.i); got != c.want {
			t.Errorf("%s (%s): %t, want %t", c.i.Name, c.i.Flags, got, c.want)
		}
	}
}
