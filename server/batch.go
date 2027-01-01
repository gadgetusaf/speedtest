package main

import (
	"io"
	"time"
)

const (
	batchBuffer = 256 << 10 // for an upload
	// Long enough to gather a few packets. It must stay far below 2 ms: through a WireGuard tunnel, whose
	// small packets take much room, a new connection's buffer overflowed in that time. The sender took the
	// losses for a slow line, and one upload of 720 Mbps fell to 110.
	batchWait = 200 * time.Microsecond
	// A read that brought this much was worth it, and there may be more than the buffer can hold for long.
	batchEnough = 32 << 10
)

// batched reads an upload in fewer, bigger pieces, as each read costs the processor about the same.
// Once a read brought little, it waits a moment before it asks again. Small and slow uploads
// cost next to nothing, so it only begins with that after a buffer's worth.
type batched struct {
	from   io.Reader
	had    int64
	left   int64 // bytes until the end, or negative if unknown
	little bool  // the last read emptied the connection, and brought little
}

func (b *batched) Read(p []byte) (int, error) {
	// The browser waits for an answer to the end of a request, so that must not come late.
	if b.little && b.had >= batchBuffer && (b.left < 0 || b.left > batchBuffer) {
		time.Sleep(batchWait)
	}
	n, err := b.from.Read(p)
	b.little = n < min(len(p), batchEnough)
	b.had += int64(n)
	if b.left > 0 {
		b.left -= int64(n)
	}
	return n, err
}
