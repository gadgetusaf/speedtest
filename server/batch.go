package main

import (
	"io"
	"time"
)

const (
	batchBuffer = 256 << 10 // for an upload
	// Long enough to gather many packets, and far too short to change a speed or fill a connection's buffer.
	batchWait = 2 * time.Millisecond
)

// batched reads an upload in fewer, bigger pieces, as each read costs the processor about the same.
// Once it has emptied the connection, it waits a moment before it asks again. Small and slow uploads
// cost next to nothing, so it only begins with that after a buffer's worth.
type batched struct {
	from  io.Reader
	had   int64
	left  int64 // bytes until the end, or negative if unknown
	empty bool
}

func (b *batched) Read(p []byte) (int, error) {
	// The browser waits for an answer to the end of a request, so that must not come late.
	if b.empty && b.had >= batchBuffer && (b.left < 0 || b.left > batchBuffer) {
		time.Sleep(batchWait)
	}
	n, err := b.from.Read(p)
	b.empty = n < len(p)
	b.had += int64(n)
	if b.left > 0 {
		b.left -= int64(n)
	}
	return n, err
}
