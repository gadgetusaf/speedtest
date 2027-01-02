package main

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
)

// Transfers over WebSockets, for browsers that reach us through an HTTP/2
// proxy. HTTP/2 puts all of a test's transfers on one connection; every
// WebSocket still gets its own, unless the proxy offers WebSockets over HTTP/2
// (RFC 8441). Nothing here can see that, so the README tells owners to turn it
// off. This is only the part of RFC 6455 that needs: data one way, answering
// pings, and closing.

const (
	opText   = 0x1
	opBinary = 0x2
	opClose  = 0x8
	opPing   = 0x9
	opPong   = 0xa

	minFrame = 4 << 10
	maxFrame = 256 << 10
	maxSent  = 16 << 20 // largest frame accepted from a browser
	maxPings = 1000     // per connection: they aren't counted as data
	maxEmpty = 1000     // the same for empty frames, besides one for each with data: a browser may end a message with one
)

// wantsSocket answers the request itself if it isn't asking for a WebSocket.
func wantsSocket(w http.ResponseWriter, r *http.Request) bool {
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") && r.Header.Get("Sec-WebSocket-Version") == "13" && r.Header.Get("Sec-WebSocket-Key") != "" {
		return true
	}
	w.Header().Set("Upgrade", "websocket")
	http.Error(w, "this address is for WebSockets", http.StatusUpgradeRequired)
	return false
}

// upgrade takes over the connection. On failure it has answered the request.
func upgrade(w http.ResponseWriter, r *http.Request) (net.Conn, *bufio.Reader) {
	conn, buf, err := http.NewResponseController(w).Hijack()
	if err != nil {
		http.Error(w, "this connection can't be upgraded", http.StatusInternalServerError)
		return nil, nil
	}
	r.ContentLength = 0 // what comes now is no body, and nobody else may read it: see fair
	accept := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	fmt.Fprintf(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n",
		base64.StdEncoding.EncodeToString(accept[:]))
	return conn, buf.Reader
}

// socket opens a WebSocket for one transfer. On failure it has answered the request.
func (a *api) socket(w http.ResponseWriter, r *http.Request) (*speedTest, net.Conn, *bufio.Reader, func()) {
	if !wantsSocket(w, r) {
		return nil, nil, nil, nil
	}
	t, release := a.startTransfer(w, r)
	if t == nil {
		return nil, nil, nil, nil
	}
	conn, in := upgrade(w, r)
	if conn == nil {
		release()
		return nil, nil, nil, nil
	}
	conn.SetDeadline(t.start.Add(testLife))
	if t.over.Err() != nil {
		conn.Close() // the test ended just before that deadline was set
	}
	return t, conn, in, func() { conn.Close(); release() }
}

func (a *api) socketDownload(w http.ResponseWriter, r *http.Request) {
	t, conn, in, done := a.socket(w, r)
	if t == nil {
		return
	}
	defer done()
	t.sockets.Store(true)
	answers := make(pongs, 1)
	go func() {
		// The browser sends no data, only goodbye. Hanging up at once stops the data,
		// which would otherwise run on into the next part of the test.
		readFrames(in, answers, func(int) { conn.Close() })
		conn.Close()
	}()
	file := openPayload()
	if file != nil {
		defer file.Close()
	}
	var total int
	for {
		select {
		case pong := <-answers:
			conn.Write(pong) // if that fails, so does the next frame
		default:
		}
		// The browser counts whole frames, so they start small for slow links.
		size := min(max(total/32, minFrame), maxFrame)
		head, err := conn.Write(frameHeader(opBinary, size))
		var n int64
		if err == nil {
			n, err = sendPayload(conn, file, size)
		}
		a.countSent(t, int64(head)+n)
		if err != nil {
			return
		}
		total += size
	}
}

// pongs holds the latest answer to a ping until the download can send it between two
// frames. Written straight to the connection, it could wait for many seconds, as the
// download never leaves a gap, and Firefox gives up after ten.
type pongs chan []byte

func (p pongs) Write(b []byte) (int, error) {
	select {
	case <-p: // only the latest ping needs an answer
	default:
	}
	p <- b
	return len(b), nil
}

func (a *api) socketUpload(w http.ResponseWriter, r *http.Request) {
	t, conn, in, done := a.socket(w, r)
	if t == nil {
		return
	}
	defer done()
	wire := &batched{from: in, left: -1}
	in = bufio.NewReaderSize(wire, batchBuffer)
	var data, extra int64
	count := func(n int) {
		if n > 0 && data == 0 { // the page also opens one just to see if it can
			t.sockets.Store(true)
		}
		data += int64(n)
		more := wire.had - int64(in.Buffered()) - data - extra // heads of frames, and pings
		extra += more
		a.countExtra(t, more)
		a.countReceived(t, int64(n))
	}
	readFrames(in, conn, count)
	count(0) // what came after the last data
	conn.Write(frameHeader(opClose, 0))
}

// frameHeader starts a whole, unmasked message, as servers send them.
func frameHeader(op byte, size int) []byte {
	h := []byte{0x80 | op}
	switch {
	case size < 126:
		return append(h, byte(size))
	case size < 1<<16:
		return binary.BigEndian.AppendUint16(append(h, 126), uint16(size))
	default:
		return binary.BigEndian.AppendUint64(append(h, 127), uint64(size))
	}
}

// closeFrame says goodbye, and why.
func closeFrame(why int) []byte {
	return binary.BigEndian.AppendUint16(frameHeader(opClose, 2), uint16(why))
}

// frameHead is the start of a frame from a browser.
type frameHead struct {
	op   byte
	last bool // of its message
	size uint64
	mask [4]byte
}

func (h frameHead) unmask(data []byte) {
	for i := range data {
		data[i] ^= h.mask[i%4]
	}
}

// readHead fails if the connection does, or if the frame isn't masked, as browsers' always are.
func readHead(r *bufio.Reader) (h frameHead, ok bool) {
	var b [14]byte
	if _, err := io.ReadFull(r, b[:2]); err != nil || b[1]&0x80 == 0 {
		return h, false
	}
	h.op, h.last, h.size = b[0]&0x0f, b[0]&0x80 != 0, uint64(b[1]&0x7f)
	long := 0
	switch h.size {
	case 126:
		long = 2
	case 127:
		long = 8
	}
	if _, err := io.ReadFull(r, b[2:2+long+4]); err != nil {
		return h, false
	}
	switch long {
	case 2:
		h.size = uint64(binary.BigEndian.Uint16(b[2:]))
	case 8:
		h.size = binary.BigEndian.Uint64(b[2:])
	}
	copy(h.mask[:], b[2+long:])
	return h, true
}

// readFrames reports data as it arrives, until the browser closes or breaks
// the rules. The data is random, so there is no need to unmask it. Empty frames
// are reported too, and it ends after too many, as they count as no data. Firefox
// pings when the network changes, and takes silence for a lost connection. It
// says whether the browser said goodbye, which deserves an answer.
func readFrames(r *bufio.Reader, w io.Writer, received func(int)) (goodbye bool) {
	buf := make([]byte, 125) // the most in a ping
	pings, empty := 0, 0
	for {
		h, ok := readHead(r)
		if !ok {
			return false
		}
		op, size := h.op, h.size
		if op == opPing || op == opPong {
			if pings++; pings > maxPings || size > 125 || !h.last {
				return false
			}
			data := buf[:size]
			if _, err := io.ReadFull(r, data); err != nil {
				return false
			}
			h.unmask(data)
			if op == opPing {
				if _, err := w.Write(append(frameHeader(opPong, len(data)), data...)); err != nil {
					return false
				}
			}
			continue
		}
		if op >= opClose || size > maxSent {
			return op == opClose
		}
		if size == 0 {
			if empty++; empty > maxEmpty {
				return false
			}
			received(0)
		} else if empty > 0 {
			empty--
		}
		for size > 0 {
			if _, err := r.Peek(1); err != nil {
				return false
			}
			n, _ := r.Discard(int(min(size, uint64(r.Buffered()))))
			received(n)
			size -= uint64(n)
		}
	}
}
