package main

import (
	"log"
	"os"
	"runtime"
	"strconv"
	"sync"
	"syscall"
	"unsafe"
)

// payloadPath leads to a copy of the payload in a file that is only in memory. Linux can send a file
// without copying it for each visitor. It is empty if that doesn't work here.
var payloadPath = sync.OnceValue(func() string {
	number, ok := map[string]uintptr{"amd64": 319, "arm64": 279}[runtime.GOARCH] // memfd_create, which syscall lacks
	if !ok {
		return ""
	}
	name := []byte("payload\x00")
	const closeOnExec = 1
	fd, _, e := syscall.Syscall(number, uintptr(unsafe.Pointer(&name[0])), closeOnExec, 0)
	if e != 0 {
		log.Printf("downloads take a little more of the processor, as there is no file in memory: %v", e)
		return ""
	}
	payloadFile = os.NewFile(fd, "payload")
	if _, err := payloadFile.Write(payload); err != nil {
		log.Printf("downloads take a little more of the processor, as the file in memory can't be written: %v", err)
		payloadFile.Close()
		return ""
	}
	return "/proc/self/fd/" + strconv.Itoa(int(fd))
})

// payloadFile stays open, or its memory would be freed.
var payloadFile *os.File

// openPayload returns nil if the payload has to be sent from memory. Each transfer needs a file of
// its own, as the place in it is what sending moves.
func openPayload() *os.File {
	path := payloadPath()
	if path == "" {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	return f
}
