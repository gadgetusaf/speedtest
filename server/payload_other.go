//go:build !linux

package main

import "os"

// openPayload is for Linux, which the site runs on.
func openPayload() *os.File { return nil }
