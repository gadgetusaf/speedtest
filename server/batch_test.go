package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"runtime"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"
)

// bits hands out a little at a time, as a connection does.
type bits struct {
	size, left int
}

func (b *bits) Read(p []byte) (int, error) {
	if b.left == 0 {
		return 0, io.EOF
	}
	n := min(b.size, b.left, len(p))
	b.left -= n
	return n, nil
}

// On a clock that only moves while everything sleeps, so a slow machine can't change the answer.
func TestBatchedWaitsOnlyForMore(t *testing.T) {
	const reads = 20
	for _, c := range []struct {
		name              string
		had, left         int64
		size, room, waits int
	}{
		{"an emptied connection", batchBuffer, -1, 10, 1000, reads - 1},
		{"the same with a known length", batchBuffer, 1 << 30, 10, 1000, reads - 1},
		{"a full buffer", batchBuffer, -1, 1000, 1000, 0},
		// Waiting then could overflow the connection's buffer, which costs far more than it saves.
		{"a read that brought much", batchBuffer, -1, batchEnough, batchBuffer, 0},
		{"one just short of that", batchBuffer, -1, batchEnough - 1, batchBuffer, reads - 1},
		{"a small upload", 0, -1, 10, 1000, 0},
		{"the end of a request", batchBuffer, batchBuffer, 10, 1000, 0},
	} {
		synctest.Test(t, func(t *testing.T) {
			b := &batched{from: &bits{c.size, 1 << 30}, had: c.had, left: c.left}
			start := time.Now()
			for range reads {
				if _, err := b.Read(make([]byte, c.room)); err != nil {
					t.Fatal(err)
				}
			}
			if got, want := time.Since(start), time.Duration(c.waits)*batchWait; got != want {
				t.Errorf("%s: waited %v; want %v", c.name, got, want)
			}
		})
	}
}

func TestBatchedLosesNothing(t *testing.T) {
	want := payload[:300_001]
	got, err := io.ReadAll(&batched{from: bytes.NewReader(want), left: int64(len(want))})
	if err != nil || !bytes.Equal(got, want) {
		t.Errorf("got %d bytes, %v", len(got), err)
	}
}

// throughDoor serves as main does, as the door decides how data can be sent.
func throughDoor(t *testing.T) (address string, reg *registry) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	h, reg := newHandler(fstest.MapFS{}, Config{})
	srv := &http.Server{Handler: h}
	go srv.Serve(newDoor(ln, Config{}))
	t.Cleanup(func() { srv.Close() })
	return ln.Addr().String(), reg
}

func beginAt(t *testing.T, address string) string {
	res, err := http.Post("http://"+address+"/api/test", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var v struct{ ID string }
	if err := json.NewDecoder(res.Body).Decode(&v); err != nil || v.ID == "" {
		t.Fatalf("no test: %v", err)
	}
	return "/api/test/" + v.ID
}

func TestDownloadsThroughTheDoorAreThePayload(t *testing.T) {
	address, reg := throughDoor(t)
	test := beginAt(t, address)
	const size = 2<<20 + 7
	want := append(append(bytes.Clone(payload), payload...), payload[:7]...)
	// Several at once, as each must have a place of its own in the file.
	errs := make(chan error, 5)
	for range cap(errs) {
		go func() {
			res, err := http.Get(fmt.Sprintf("http://%s%s/download?bytes=%d", address, test, size))
			if err != nil {
				errs <- err
				return
			}
			defer res.Body.Close()
			got, err := io.ReadAll(res.Body)
			if err == nil && !bytes.Equal(got, want) {
				err = fmt.Errorf("got %d other bytes", len(got))
			}
			errs <- err
		}()
	}
	for range cap(errs) {
		if err := <-errs; err != nil {
			t.Error(err)
		}
	}
	for end := time.Now().Add(2 * time.Second); reg.sent.Load() != 5*size && time.Now().Before(end); {
		time.Sleep(time.Millisecond)
	}
	if got := reg.sent.Load(); got != 5*size {
		t.Errorf("counted %d bytes; want %d", got, 5*size)
	}
}

func TestSocketDownloadThroughTheDoorIsThePayload(t *testing.T) {
	address, _ := throughDoor(t)
	test := beginAt(t, address)
	conn, err := net.Dial("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	fmt.Fprintf(conn, "GET %s/socket/download HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n", test)
	r := bufio.NewReader(conn)
	res, err := http.ReadResponse(r, nil)
	if err != nil || res.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("no socket: %v %v", res, err)
	}
	biggest := 0
	for range 200 {
		var h [2]byte
		if _, err := io.ReadFull(r, h[:]); err != nil {
			t.Fatal(err)
		}
		size := int(h[1])
		switch size {
		case 126:
			var b [2]byte
			io.ReadFull(r, b[:])
			size = int(binary.BigEndian.Uint16(b[:]))
		case 127:
			var b [8]byte
			io.ReadFull(r, b[:])
			size = int(binary.BigEndian.Uint64(b[:]))
		}
		if h[0] != 0x80|opBinary || size < minFrame || size > maxFrame {
			t.Fatalf("a frame of kind %x with %d bytes", h[0], size)
		}
		data := make([]byte, size)
		if _, err := io.ReadFull(r, data); err != nil || !bytes.Equal(data, payload[:size]) {
			t.Fatalf("a frame of %d bytes holds something else, %v", size, err)
		}
		biggest = max(biggest, size)
	}
	if biggest != maxFrame {
		t.Errorf("frames grew to %d", biggest)
	}
}

func TestPayloadFile(t *testing.T) {
	file := openPayload()
	if file == nil {
		if runtime.GOOS == "linux" && (runtime.GOARCH == "amd64" || runtime.GOARCH == "arm64") {
			t.Fatal("there is none, so downloads are copied")
		}
		t.Skip("only on Linux")
	}
	defer file.Close()
	if got, err := io.ReadAll(file); err != nil || !bytes.Equal(got, payload) {
		t.Errorf("it holds %d other bytes, %v", len(got), err)
	}
}

type fromOnly struct{ bytes.Buffer }

func (*fromOnly) ReadFrom(io.Reader) (int64, error) { return 3, nil }

func TestSendPayload(t *testing.T) {
	var b bytes.Buffer
	if n, err := sendPayload(&b, nil, 1000); n != 1000 || err != nil || !bytes.Equal(b.Bytes(), payload[:1000]) {
		t.Errorf("from memory: %d, %v", n, err)
	}
	file := openPayload()
	if file == nil {
		t.Skip("only on Linux")
	}
	defer file.Close()
	if n, err := sendPayload(&fromOnly{}, file, 1000); n != 3 || !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Errorf("a file that ended early: %d, %v", n, err) // or the loop could go on for good
	}
}
