package main

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

// dial opens a WebSocket by hand and returns it after the handshake.
func (c client) dial(path string) (net.Conn, *bufio.Reader) {
	c.t.Helper()
	conn, err := net.Dial("tcp", strings.TrimPrefix(c.url, "http://"))
	if err != nil {
		c.t.Fatal(err)
	}
	c.t.Cleanup(func() { conn.Close() })
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	// The key and the answer are the example in RFC 6455.
	fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n", path)
	r := bufio.NewReader(conn)
	res, err := http.ReadResponse(r, nil)
	if err != nil || res.StatusCode != http.StatusSwitchingProtocols || res.Header.Get("Sec-WebSocket-Accept") != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
		c.t.Fatalf("handshake failed: %v %v", res, err)
	}
	return conn, r
}

// masked builds a frame the way a browser does.
func masked(op byte, data []byte) []byte {
	h := frameHeader(op, len(data))
	h[1] |= 0x80
	return append(append(h, 1, 2, 3, 4), data...)
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for range 200 {
		if ok() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Error("never happened: " + what)
}

func TestSocketUploadCountsOnlyData(t *testing.T) {
	c := serve(t, Config{}, nil)
	test := c.begin()
	conn, _ := c.dial(test + "/socket/upload")
	want := 0
	for _, size := range []int{5, 125, 126, 65535, 65536, 300000} { // each way to write a length
		conn.Write(masked(opBinary, make([]byte, size)))
		want += size
	}
	conn.Write(ping("ping")) // not test data
	conn.Write(masked(opClose, nil))
	if rest, _ := io.ReadAll(conn); !bytes.Equal(rest, append(append(frameHeader(opPong, 4), "ping"...), frameHeader(opClose, 0)...)) {
		t.Errorf("answered the close with %x", rest)
	}
	if got := c.reg.received.Load(); got != int64(want) {
		t.Errorf("counted %d bytes; want %d", got, want)
	}
	if _, _, body := c.do("GET", test, nil); !strings.Contains(body, fmt.Sprintf(`"bytes":%d`, want)) {
		t.Errorf("the ping reports %s", body)
	}
}

func TestSocketDownloadStopsWhenClosed(t *testing.T) {
	c := serve(t, Config{}, nil)
	conn, r := c.dial(c.begin() + "/socket/download")
	var h [4]byte
	io.ReadFull(r, h[:])
	if h[0] != 0x80|opBinary || h[1] != 126 || int(h[2])<<8|int(h[3]) != minFrame {
		t.Fatalf("first frame starts %x", h)
	}
	conn.Write(masked(opClose, nil))
	io.Copy(io.Discard, r) // returns once the server hangs up
	eventually(t, "the transfer ends", func() bool {
		c.reg.mu.Lock()
		defer c.reg.mu.Unlock()
		for _, t := range c.reg.tests {
			if t.transfers != 0 {
				return false
			}
		}
		return true
	})
}

func TestSocketRefusals(t *testing.T) {
	c := serve(t, Config{}, nil)
	test := c.begin()
	upgrade := []string{"Connection", "Upgrade", "Upgrade", "websocket", "Sec-WebSocket-Version", "13", "Sec-WebSocket-Key", "a"}
	if status, _, _ := c.do("GET", test+"/socket/upload", nil); status != http.StatusUpgradeRequired {
		t.Errorf("plain request: %d", status)
	}
	if status, _, _ := c.do("GET", "/api/test/nope/socket/download", nil, upgrade...); status != http.StatusNotFound {
		t.Errorf("unknown test: %d", status)
	}
	for range maxTransfers {
		c.dial(test + "/socket/upload")
	}
	if status, _, _ := c.do("GET", test+"/socket/upload", nil, upgrade...); status != http.StatusTooManyRequests {
		t.Errorf("one transfer too many: %d", status)
	}
}

func TestSocketRejectsBadFrames(t *testing.T) {
	c := serve(t, Config{}, nil)
	for name, frame := range map[string][]byte{
		"unmasked": append(frameHeader(opBinary, 4), 1, 2, 3, 4),
		"huge":     {0x82, 0xff, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 2, 3, 4},
	} {
		conn, r := c.dial(c.begin() + "/socket/upload")
		conn.Write(frame)
		if _, err := io.ReadAll(r); err != nil && !strings.Contains(err.Error(), "reset") {
			t.Errorf("%s: the server didn't hang up: %v", name, err)
		}
	}
	if got := c.reg.received.Load(); got != 0 {
		t.Errorf("counted %d bytes", got)
	}
}

// They count as no data, so no limit would ever stop them.
func TestSocketEndsAfterManyEmptyFrames(t *testing.T) {
	read := func(frames ...[]byte) (data, empty int, goodbye bool) {
		in := append(bytes.Join(frames, nil), masked(opClose, nil)...)
		goodbye = readFrames(bufio.NewReader(bytes.NewReader(in)), io.Discard, func(n int) {
			if data += n; n == 0 {
				empty++
			}
		})
		return
	}
	none := masked(opBinary, nil)
	if _, n, goodbye := read(bytes.Repeat(none, 5*maxEmpty)); n != maxEmpty || goodbye {
		t.Errorf("read %d empty frames", n)
	}
	if _, _, goodbye := read(bytes.Repeat(none, maxEmpty)); !goodbye {
		t.Error("a few are no harm")
	}
	// A message may end with an empty frame, as often as there are messages.
	part := masked(opBinary, []byte("data"))
	part[0] &^= 0x80
	last := masked(0, nil)
	if data, n, goodbye := read(bytes.Repeat(append(part, last...), 3*maxEmpty)); data != 12*maxEmpty || n != 3*maxEmpty || !goodbye {
		t.Errorf("messages in two frames: %d bytes and %d empty ones", data, n)
	}
}
