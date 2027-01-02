package main

import "net"

func connected(i *net.Interface) connection { return readLinux("/sys/class/net", i.Name) }

func tunnel(i *net.Interface) bool { return linuxTunnel("/sys/class/net", i.Name) }

// surelyVPN leaves out the other links without a router, which can be the home's own line.
func surelyVPN(i *net.Interface) bool { return linuxVPN("/sys/class/net", i.Name) }
