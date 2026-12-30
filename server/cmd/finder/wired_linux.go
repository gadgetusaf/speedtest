package main

import "net"

func connected(i *net.Interface) connection { return readLinux("/sys/class/net", i.Name) }

func tunnel(i *net.Interface) bool { return linuxTunnel("/sys/class/net", i.Name) }
