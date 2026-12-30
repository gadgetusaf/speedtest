//go:build darwin || linux

package main

import (
	"os"
	"syscall"
)

// giveToOwner gives a new file to whoever owns its folder. Only root needs that.
func giveToOwner(f *os.File, folder *os.Root) error {
	info, err := folder.Stat(".")
	if err != nil {
		return err
	}
	s, ok := info.Sys().(*syscall.Stat_t)
	if !ok || os.Geteuid() != 0 {
		return nil
	}
	return f.Chown(int(s.Uid), int(s.Gid))
}
