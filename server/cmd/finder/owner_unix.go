//go:build darwin || linux

package main

import (
	"errors"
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

// giveBack gives a file in a folder to whoever owns that folder.
func giveBack(folder *os.Root, name string) error {
	info, err := folder.Stat(".")
	if err != nil {
		return err
	}
	s, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return nil
	}
	return folder.Lchown(name, int(s.Uid), int(s.Gid))
}

// asAdmin is what to do for more rights.
const asAdmin = "use sudo"

// systemDir is only for Windows, where an administrator's finder keeps its results elsewhere.
func systemDir() string { return "" }

func serve([]string) error { return errors.ErrUnsupported }
