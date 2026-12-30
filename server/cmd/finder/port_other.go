//go:build !linux

package main

// portSpeed isn't known here.
func portSpeed() int { return 0 }
