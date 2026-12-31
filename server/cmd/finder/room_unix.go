//go:build darwin || linux

package main

import (
	"errors"
	"syscall"
)

// noRoom says if the disk is full, or this user's share of it.
func noRoom(err error) bool {
	return errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT)
}

// readOnly is what a failing SD card becomes.
func readOnly(err error) bool { return errors.Is(err, syscall.EROFS) }
