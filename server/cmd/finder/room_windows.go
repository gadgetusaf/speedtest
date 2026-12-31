package main

import (
	"errors"
	"syscall"
)

// noRoom says if the disk is full, or this user's share of it.
func noRoom(err error) bool {
	const handleDiskFull, diskFull, quotaExceeded = syscall.Errno(39), syscall.Errno(112), syscall.Errno(1295)
	return errors.Is(err, handleDiskFull) || errors.Is(err, diskFull) || errors.Is(err, quotaExceeded)
}

func readOnly(err error) bool {
	const writeProtected = syscall.Errno(19)
	return errors.Is(err, writeProtected)
}
