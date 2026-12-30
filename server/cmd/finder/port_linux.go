package main

import (
	"net"
	"os"
)

// portSpeed is how fast this computer's network port runs, in Mbps; 0 if the system doesn't
// say, as for Wi-Fi.
func portSpeed() int {
	_, iface := defaultRoute()
	i, err := net.InterfaceByIndex(iface)
	if err != nil {
		return 0
	}
	b, _ := os.ReadFile("/sys/class/net/" + i.Name + "/speed")
	return readPort(string(b))
}
