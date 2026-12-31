//go:build darwin || linux

package main

import "net"

// homeward says if a connection can lead to the home router. Some VPNs look like a cable, and
// their far end would be taken for the router.
func homeward(i *net.Interface) bool { return i.Flags&net.FlagPointToPoint == 0 && !tunnel(i) }
