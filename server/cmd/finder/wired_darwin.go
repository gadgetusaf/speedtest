package main

import (
	"context"
	"net"
	"os/exec"
	"slices"
	"strings"
	"syscall"
	"time"
)

// connected asks two of the system's own tools, which need no rights.
func connected(i *net.Interface) connection {
	if inside, err := syscall.SysctlUint32("kern.hv_vmm_present"); err == nil && inside == 1 {
		return connection{How: unsure} // a virtual machine doesn't know what the computer around it uses
	}
	ask := func(name string, args ...string) string {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		c := exec.CommandContext(ctx, name, args...)
		c.WaitDelay = time.Second
		out, _ := c.Output()
		return string(out)
	}
	return readMac(readPorts(ask("/usr/sbin/networksetup", "-listallhardwareports"), i.Name), ask("/sbin/ifconfig", i.Name))
}

// tunnel knows feth, a made-up Ethernet that ZeroTier uses here. No real network has that
// name. This is from ZeroTier's source and not tried on a Mac with it.
func tunnel(i *net.Interface) bool { return strings.HasPrefix(i.Name, "feth") }

// surelyVPN leaves out the other links without a router, which can be the home's own line.
func surelyVPN(i *net.Interface) bool {
	return tunnel(i) || slices.ContainsFunc([]string{"utun", "tun", "ipsec"}, func(s string) bool { return strings.HasPrefix(i.Name, s) })
}
