package main

import (
	"net"
	"syscall"
)

func connected(i *net.Interface) connection {
	row := syscall.MibIfRow{Index: uint32(i.Index)}
	if syscall.GetIfEntry(&row) != nil {
		return connection{How: unsure}
	}
	return readWindows(row.Type, row.Speed, text(row.Descr[:]))
}

func tunnel(i *net.Interface) bool {
	row := syscall.MibIfRow{Index: uint32(i.Index)}
	return syscall.GetIfEntry(&row) == nil && windowsTunnel(row.Type, text(row.Descr[:]))
}
