package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"testing/iotest"
	"testing/synctest"
	"time"
)

// These run the whole server on in-memory connections and a fake clock, so
// waiting for a timeout takes no time and ends at an exact moment.

type srvsocketHostileListener struct {
	conns  chan net.Conn
	closed chan struct{}
}

func (l *srvsocketHostileListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}
func (l *srvsocketHostileListener) Close() error   { close(l.closed); return nil }
func (l *srvsocketHostileListener) Addr() net.Addr { return &net.TCPAddr{} }

type srvsocketHostileSite struct {
	t   *testing.T
	reg *registry
	l   *srvsocketHostileListener
	// Browsers that sleep between messages. A bubble's clock stops when its
	// test returns, so they must have finished by then.
	slow *sync.WaitGroup
}

// srvsocketHostileRun gives f a server of its own.
func srvsocketHostileRun(t *testing.T, f func(*testing.T, srvsocketHostileSite)) {
	synctest.Test(t, func(t *testing.T) {
		h, reg := newHandler(fstest.MapFS(nil), Config{TrustProxy: true})
		l := &srvsocketHostileListener{make(chan net.Conn), make(chan struct{})}
		s := &http.Server{Handler: h, ErrorLog: log.New(io.Discard, "", 0)}
		go s.Serve(l)
		var slow sync.WaitGroup
		t.Cleanup(slow.Wait) // last, when every connection is closed
		t.Cleanup(func() { s.Close() })
		f(t, srvsocketHostileSite{t, reg, l, &slow})
	})
}

var srvsocketHostileUpgrade = []string{"Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="}

// ask sends a request, with more bytes right behind it, and reads the answer.
func (s srvsocketHostileSite) ask(path string, headers []string, behind ...byte) (*http.Response, net.Conn, *bufio.Reader) {
	s.t.Helper()
	conn, far := net.Pipe()
	s.t.Cleanup(func() { conn.Close() })
	s.l.conns <- far
	raw := "GET " + path + " HTTP/1.1\r\nHost: speed.example\r\nConnection: Upgrade\r\n" + strings.Join(headers, "\r\n") + "\r\n\r\n"
	go conn.Write(append([]byte(raw), behind...))
	r := bufio.NewReader(conn)
	res, err := http.ReadResponse(r, nil)
	if err != nil {
		s.t.Fatalf("%s: no answer: %v", path, err)
	}
	return res, conn, r
}

func (s srvsocketHostileSite) open(path string, behind ...byte) (net.Conn, *bufio.Reader) {
	s.t.Helper()
	res, conn, r := s.ask(path, srvsocketHostileUpgrade, behind...)
	if res.StatusCode != http.StatusSwitchingProtocols {
		s.t.Fatalf("%s: got %s", path, res.Status)
	}
	return conn, r
}

func (s srvsocketHostileSite) refused(path string, headers []string, status int, message string) http.Header {
	s.t.Helper()
	res, conn, _ := s.ask(path, headers)
	defer conn.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != status || string(body) != message+"\n" {
		s.t.Errorf("%s with %q: got %d %q; want %d %q", path, headers, res.StatusCode, body, status, message)
	}
	return res.Header
}

func (s srvsocketHostileSite) begin() (*speedTest, string) {
	s.t.Helper()
	id, no := s.reg.begin("visitor", time.Now())
	if no != nil {
		s.t.Fatal(no)
	}
	return s.reg.tests[id], "/api/test/" + id
}

func (s srvsocketHostileSite) transfers(t *speedTest) int {
	synctest.Wait()
	s.reg.mu.Lock()
	defer s.reg.mu.Unlock()
	return t.transfers
}

// monitors returns how many are open, and how many addresses are remembered.
func (s srvsocketHostileSite) monitors() [2]int {
	synctest.Wait()
	s.reg.mu.Lock()
	defer s.reg.mu.Unlock()
	return [2]int{s.reg.monitors, len(s.reg.monitorsBy)}
}

// srvsocketHostileFrame is written from the RFC, not with frameHeader, so that
// a mistake there can't cancel itself out. The size may be a lie.
func srvsocketHostileFrame(first byte, size uint64, data []byte) []byte {
	b := []byte{first}
	switch {
	case size <= 125:
		b = append(b, 0x80|byte(size))
	case size <= 0xffff:
		b = append(b, 0x80|126, byte(size>>8), byte(size))
	default:
		b = append(b, 0x80|127)
		for shift := 56; shift >= 0; shift -= 8 {
			b = append(b, byte(size>>shift))
		}
	}
	return append(append(b, 0xde, 0xad, 0xbe, 0xef), data...)
}

func srvsocketHostileData(size int) []byte {
	return srvsocketHostileFrame(0x82, uint64(size), bytes.Repeat([]byte{0x88}, size)) // looks like closing, if read as a header
}

// srvsocketHostileCount returns the bytes and the empty frames reported.
func srvsocketHostileCount(r io.Reader) (total, empty int) {
	readFrames(bufio.NewReader(r), io.Discard, func(n int) {
		total += n
		if n == 0 {
			empty++
		}
	})
	return
}

func TestHostileFrames_srvsocket(t *testing.T) {
	var stream []byte
	var isData []bool // for each byte of the stream
	var starts []int
	for _, size := range []int{3, 125, 126, 1000, 65535, 65536, 7} {
		starts = append(starts, len(stream))
		f := srvsocketHostileData(size)
		for i := range f {
			isData = append(isData, i >= len(f)-size)
		}
		stream = append(stream, f...)
	}
	dataIn := func(cut int) (n int) {
		for _, d := range isData[:cut] {
			if d {
				n++
			}
		}
		return
	}

	t.Run("cut off anywhere", func(t *testing.T) {
		rng := rand.New(rand.NewPCG(1, 1))
		var cuts []int
		for _, s := range starts {
			for i := range 16 { // inside and just after each header
				cuts = append(cuts, min(s+i, len(stream)))
			}
		}
		for range 100 {
			cuts = append(cuts, rng.IntN(len(stream)+1))
		}
		for _, cut := range cuts {
			if got, _ := srvsocketHostileCount(bytes.NewReader(stream[:cut])); got != dataIn(cut) {
				t.Errorf("cut after %d bytes: counted %d, want %d", cut, got, dataIn(cut))
			}
		}
	})
	t.Run("a byte at a time", func(t *testing.T) {
		if got, empty := srvsocketHostileCount(iotest.OneByteReader(bytes.NewReader(stream))); got != dataIn(len(stream)) || empty != 0 {
			t.Errorf("counted %d bytes and %d empty frames, want %d and 0", got, empty, dataIn(len(stream)))
		}
	})
	t.Run("the largest frame allowed", func(t *testing.T) {
		const most = 16 << 20
		r := io.MultiReader(bytes.NewReader(srvsocketHostileFrame(0x82, most, nil)), io.LimitReader(srvsocketHostileZeros{}, most), bytes.NewReader(srvsocketHostileData(9)))
		if got, _ := srvsocketHostileCount(r); got != most+9 {
			t.Errorf("counted %d, want %d", got, most+9)
		}
	})
	for name, size := range map[string]uint64{
		"a byte over the largest":        16<<20 + 1,
		"a size that is negative signed": 1<<63 + 5,
	} {
		t.Run(name, func(t *testing.T) {
			if got, empty := srvsocketHostileCount(bytes.NewReader(srvsocketHostileFrame(0x82, size, make([]byte, 50)))); got != 0 || empty != 0 {
				t.Errorf("size %d: counted %d bytes and %d empty frames, want none", size, got, empty)
			}
		})
	}
	t.Run("an empty frame without a mask", func(t *testing.T) {
		if got, empty := srvsocketHostileCount(bytes.NewReader([]byte{0x82, 0, 0, 0, 0, 0})); got != 0 || empty != 0 {
			t.Errorf("counted %d bytes and %d empty frames, want none", got, empty)
		}
	})
	t.Run("every control frame, finished or not", func(t *testing.T) {
		for op := byte(8); op < 16; op++ {
			for _, fin := range []byte{0, 0x80} {
				if fin != 0 && (op == opPing || op == opPong) {
					continue // allowed: see TestSocketsAnswerPings
				}
				in := slices.Concat(srvsocketHostileData(2), srvsocketHostileFrame(fin|op, 5, []byte("hello")), srvsocketHostileData(40))
				if got, _ := srvsocketHostileCount(bytes.NewReader(in)); got != 2 {
					t.Errorf("first byte %#x: counted %d, want only the 2 before it", fin|op, got)
				}
			}
		}
	})
	t.Run("random streams that turn bad", func(t *testing.T) {
		rng := rand.New(rand.NewPCG(2, 2))
		for i := range 300 {
			var in []byte
			want, wantEmpty := 0, 0
			for range rng.IntN(12) {
				size := rng.IntN(300) * rng.IntN(3)
				in = append(in, srvsocketHostileData(size)...)
				if want += size; size == 0 {
					wantEmpty++
				}
			}
			bad := [][]byte{
				srvsocketHostileFrame(0x88, 0, nil),
				{0x82, 5, 1, 2, 3, 4, 5},
				srvsocketHostileFrame(0x82, maxSent+1+rng.Uint64N(1<<40), nil),
			}[rng.IntN(3)]
			in = slices.Concat(in, bad, srvsocketHostileData(1+rng.IntN(200)))
			if got, empty := srvsocketHostileCount(bytes.NewReader(in)); got != want || empty != wantEmpty {
				t.Errorf("stream %d, bad part %x: counted %d bytes and %d empty frames, want %d and %d", i, bad, got, empty, want, wantEmpty)
			}
		}
	})
}

type srvsocketHostileZeros struct{}

func (srvsocketHostileZeros) Read(b []byte) (int, error) { clear(b); return len(b), nil }

func TestHostileFrameHeader_srvsocket(t *testing.T) {
	for name, sizes := range map[string]map[int]string{
		"around the 2-byte length": {0: "8200", 125: "827d", 126: "827e007e", 258: "827e0102"},
		"around the 8-byte length": {65535: "827effff", 65536: "827f0000000000010000", 0x01020304: "827f0000000001020304"},
	} {
		t.Run(name, func(t *testing.T) {
			for size, want := range sizes {
				if got := fmt.Sprintf("%x", frameHeader(opBinary, size)); got != want {
					t.Errorf("%d: got %s, want %s", size, got, want)
				}
			}
		})
	}
}

// srvsocketHostileWriter hands over a connection, or can't.
type srvsocketHostileWriter struct {
	*httptest.ResponseRecorder
	conn net.Conn
}

func (w srvsocketHostileWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.conn, bufio.NewReadWriter(bufio.NewReader(w.conn), bufio.NewWriter(w.conn)), nil
}

func TestHostileHandshake_srvsocket(t *testing.T) {
	const key, version = "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version: 13"
	for name, headers := range map[string][]string{
		"another protocol": {"Upgrade: h2c", version, key},
		"an old version":   {"Upgrade: websocket", "Sec-WebSocket-Version: 8", key},
		"a blank key":      {"Upgrade: websocket", version, "Sec-WebSocket-Key:   "},
	} {
		t.Run(name, func(t *testing.T) {
			srvsocketHostileRun(t, func(t *testing.T, s srvsocketHostileSite) {
				test, path := s.begin()
				for _, path := range []string{path + "/socket/upload", path + "/socket/download", "/api/monitor"} {
					h := s.refused(path, headers, 426, "this address is for WebSockets")
					if got := h.Get("Upgrade"); got != "websocket" {
						t.Errorf("%s: told to upgrade to %q", path, got)
					}
				}
				if n, m := s.transfers(test), s.monitors(); n != 0 || m != [2]int{} {
					t.Errorf("left %d transfers and %v monitors behind", n, m)
				}
			})
		})
	}
	t.Run("capitals in the protocol", func(t *testing.T) {
		srvsocketHostileRun(t, func(t *testing.T, s srvsocketHostileSite) {
			if res, _, _ := s.ask("/api/monitor", []string{"Upgrade: WebSocket", version, key}); res.StatusCode != 101 {
				t.Errorf("got %s", res.Status)
			}
		})
	})
	// The accept value was worked out elsewhere (Python's hashlib).
	for name, c := range map[string]struct{ key, accept string }{
		"a key that tries to add headers": {"a\r\nSet-Cookie: x=1\r\n\r\n<script>", "WKfcNXX0VGvZQPr3OsHK87l712A="},
	} {
		t.Run(name, func(t *testing.T) {
			near, far := net.Pipe()
			go func() {
				upgrade(srvsocketHostileWriter{httptest.NewRecorder(), far}, &http.Request{Header: http.Header{"Sec-Websocket-Key": {c.key}}})
				far.Close()
			}()
			got, _ := io.ReadAll(near)
			want := "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + c.accept + "\r\n\r\n"
			if string(got) != want {
				t.Errorf("answered %q, want %q", got, want)
			}
		})
	}
	t.Run("a connection that can't be taken over", func(t *testing.T) {
		h, reg := newHandler(fstest.MapFS(nil), Config{})
		id, _ := reg.begin("visitor", time.Now())
		test := reg.tests[id]
		for _, path := range []string{"/api/test/" + id + "/socket/upload", "/api/test/" + id + "/socket/download", "/api/monitor"} {
			r := httptest.NewRequest("GET", path, nil)
			for _, line := range srvsocketHostileUpgrade {
				k, v, _ := strings.Cut(line, ": ")
				r.Header.Set(k, v)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != 500 || w.Body.String() != "this connection can't be upgraded\n" {
				t.Errorf("%s: got %d %q", path, w.Code, w.Body)
			}
			if test.transfers != 0 || reg.monitors != 0 || len(reg.monitorsBy) != 0 {
				t.Errorf("%s: left %d transfers, %d monitors, addresses %v", path, test.transfers, reg.monitors, reg.monitorsBy)
			}
		}
	})
}

func TestHostileUpload_srvsocket(t *testing.T) {
	run := func(name string, f func(*testing.T, srvsocketHostileSite, *speedTest, string)) {
		t.Run(name, func(t *testing.T) {
			srvsocketHostileRun(t, func(t *testing.T, s srvsocketHostileSite) {
				test, path := s.begin()
				f(t, s, test, path+"/socket/upload")
			})
		})
	}
	run("data right behind the handshake", func(t *testing.T, s srvsocketHostileSite, test *speedTest, path string) {
		s.open(path, srvsocketHostileData(700)...)
		synctest.Wait()
		if got := test.received.Load(); got != 700 {
			t.Errorf("counted %d, want 700", got)
		}
	})
	run("a frame that is never finished", func(t *testing.T, s srvsocketHostileSite, test *speedTest, path string) {
		conn, _ := s.open(path)
		conn.Write(srvsocketHostileFrame(0x82, 1<<20, make([]byte, 1000)))
		synctest.Wait()
		if a, b := test.received.Load(), s.reg.received.Load(); a != 1000 || b != 1000 {
			t.Errorf("counted %d for the test and %d for the server while the frame was arriving, want 1000", a, b)
		}
		conn.Close()
		if n := s.transfers(test); n != 0 {
			t.Errorf("%d transfers left after the browser vanished", n)
		}
	})
	run("dripping to hold a place", func(t *testing.T, s srvsocketHostileSite, test *speedTest, path string) {
		start := time.Now()
		conn, r := s.open(path)
		s.slow.Go(func() {
			for range 200 {
				if _, err := conn.Write(srvsocketHostileData(1)); err != nil {
					return
				}
				time.Sleep(700 * time.Millisecond)
			}
			conn.Close() // the server should have, long ago
		})
		io.Copy(io.Discard, r)
		if took := time.Since(start); took != 90*time.Second {
			t.Errorf("hung up after %v, want when the test expires, 90 s", took)
		}
		if n := s.transfers(test); n != 0 {
			t.Errorf("%d transfers left", n)
		}
	})
	run("more data after closing", func(t *testing.T, s srvsocketHostileSite, test *speedTest, path string) {
		conn, r := s.open(path)
		reason := append([]byte{0x03, 0xe8}, "до свидания 👋"...)
		go conn.Write(slices.Concat(srvsocketHostileData(10), srvsocketHostileFrame(0x88, uint64(len(reason)), reason), srvsocketHostileData(500)))
		if rest, _ := io.ReadAll(r); !bytes.Equal(rest, []byte{0x88, 0}) {
			t.Errorf("answered %x, want 8800", rest)
		}
		if got := test.received.Load(); got != 10 {
			t.Errorf("counted %d, want the 10 before closing", got)
		}
	})
	run("the test is deleted meanwhile", func(t *testing.T, s srvsocketHostileSite, test *speedTest, path string) {
		conn, r := s.open(path)
		conn.Write(srvsocketHostileData(100))
		synctest.Wait()
		s.reg.finish(strings.Split(path, "/")[3])
		synctest.Wait()
		go conn.Write(append(srvsocketHostileData(50), srvsocketHostileFrame(0x88, 0, nil)...))
		io.Copy(io.Discard, r)
		if n, got := s.transfers(test), s.reg.received.Load(); n != 0 || got != 100 {
			t.Errorf("%d transfers left and %d bytes counted, want 0 and the 100 from before", n, got)
		}
		s.refused(path, srvsocketHostileUpgrade, 404, "unknown or expired test")
	})
}

func TestHostileDownload_srvsocket(t *testing.T) {
	t.Run("never reading", func(t *testing.T) {
		srvsocketHostileRun(t, func(t *testing.T, s srvsocketHostileSite) {
			test, path := s.begin()
			start := time.Now()
			s.open(path + "/socket/download")
			time.Sleep(90*time.Second - 1)
			if n := s.transfers(test); n != 1 {
				t.Errorf("%d transfers just before the test expires, want 1", n)
			}
			time.Sleep(1)
			if n, sent := s.transfers(test), s.reg.sent.Load(); n != 0 || sent != 0 {
				t.Errorf("after %v: %d transfers and %d bytes counted as sent, want none", time.Since(start), n, sent)
			}
		})
	})
	t.Run("hanging up in the middle of a frame", func(t *testing.T) {
		rng := rand.New(rand.NewPCG(3, 3))
		takes := []int{1, 3, 4, 5, 4099, 4100, 4101}
		for range 20 {
			takes = append(takes, rng.IntN(300_000))
		}
		srvsocketHostileRun(t, func(t *testing.T, s srvsocketHostileSite) {
			for _, take := range takes {
				before := s.reg.sent.Load()
				test, path := s.begin()
				conn, far := net.Pipe()
				s.l.conns <- far
				go io.WriteString(conn, "GET "+path+"/socket/download HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\n"+strings.Join(srvsocketHostileUpgrade, "\r\n")+"\r\n\r\n")
				// Unbuffered, so that not a byte more is taken.
				var head []byte
				for b := make([]byte, 1); !bytes.HasSuffix(head, []byte("\r\n\r\n")); head = append(head, b[0]) {
					if _, err := conn.Read(b); err != nil {
						t.Fatal(err)
					}
				}
				io.ReadFull(conn, make([]byte, take))
				conn.Close()
				n := s.transfers(test)
				if own, all := test.sent.Load(), s.reg.sent.Load()-before; n != 0 || own != int64(take) || all != int64(take) {
					t.Errorf("took %d bytes: counted %d for the test and %d for the server, %d transfers left", take, own, all, n)
				}
			}
		})
	})
	t.Run("whole frames only, whatever their size", func(t *testing.T) {
		srvsocketHostileRun(t, func(t *testing.T, s srvsocketHostileSite) {
			_, path := s.begin()
			_, r := s.open(path + "/socket/download")
			last := 0
			for i, total := 0, 0; total < 12<<20; i++ {
				var h [10]byte
				io.ReadFull(r, h[:2])
				size := int(h[1])
				switch h[1] {
				case 126:
					io.ReadFull(r, h[2:4])
					size = int(binary.BigEndian.Uint16(h[2:]))
				case 127:
					io.ReadFull(r, h[2:])
					size = int(binary.BigEndian.Uint64(h[2:]))
				}
				if h[0] != 0x82 || size < max(last, 4<<10) || size > 256<<10 {
					t.Fatalf("frame %d after %d bytes starts %x: size %d after one of %d", i, total, h, size, last)
				}
				if n, err := r.Discard(size); err != nil {
					t.Fatalf("frame %d ends after %d of %d bytes: %v", i, n, size, err)
				}
				total, last = total+size, size
			}
			if last != 256<<10 {
				t.Errorf("frames only grew to %d, want %d", last, 256<<10)
			}
		})
	})
	for name, say := range map[string][]byte{
		"sending data the wrong way":   srvsocketHostileData(300),
		"goodbye behind the handshake": srvsocketHostileFrame(0x88, 0, nil),
	} {
		t.Run(name, func(t *testing.T) {
			srvsocketHostileRun(t, func(t *testing.T, s srvsocketHostileSite) {
				test, path := s.begin()
				start := time.Now()
				s.open(path+"/socket/download", say...)
				time.Sleep(time.Second) // not reading: only what we said can end it
				if n := s.transfers(test); n != 0 {
					t.Errorf("after %x the download still runs %v later", say, time.Since(start))
				}
				if got := s.reg.received.Load(); got != 0 {
					t.Errorf("counted %d bytes as uploaded", got)
				}
			})
		})
	}
}

func TestHostileMonitor_srvsocket(t *testing.T) {
	run := func(name string, f func(*testing.T, srvsocketHostileSite)) {
		t.Run(name, func(t *testing.T) { srvsocketHostileRun(t, f) })
	}
	beat := srvsocketHostileData(1)
	// answers sends count messages, a pause apart, and returns how many were answered.
	answers := func(s srvsocketHostileSite, conn net.Conn, r io.Reader, count int, pause func(i int) time.Duration) int {
		s.slow.Go(func() {
			for i := range count {
				if _, err := conn.Write(beat); err != nil {
					return
				}
				time.Sleep(pause(i))
			}
			conn.Close() // the server should have, before the last
		})
		all, _ := io.ReadAll(r)
		return len(all) / 3
	}

	run("messages too long for the page", func(t *testing.T, s srvsocketHostileSite) {
		conn, r := s.open("/api/monitor")
		conn.Write(srvsocketHostileData(8))
		var b [3]byte
		if io.ReadFull(r, b[:]); b != [3]byte{0x82, 1, 0} {
			t.Errorf("8 bytes were answered with %x, want 820100", b)
		}
		start := time.Now()
		conn.Write(srvsocketHostileData(9))
		if rest, _ := io.ReadAll(r); len(rest) != 0 || time.Since(start) != 0 {
			t.Errorf("9 bytes were answered with %x and hung up on after %v, want nothing and at once", rest, time.Since(start))
		}
	})
	run("a flood in one packet", func(t *testing.T, s srvsocketHostileSite) {
		conn, r := s.open("/api/monitor")
		go conn.Write(bytes.Repeat(beat, 500))
		all, _ := io.ReadAll(r)
		if want := bytes.Repeat([]byte{0x82, 1, 0}, 20); !bytes.Equal(all, want) {
			t.Errorf("answered %d messages (%x), want the first 20", len(all)/3, all)
		}
	})
	run("slightly too fast", func(t *testing.T, s srvsocketHostileSite) {
		// 3 a second where 20 and 2 a second are allowed: message 57, sent
		// after 18 seconds, is the first over 20+2*18.
		conn, r := s.open("/api/monitor")
		got := answers(s, conn, r, 200, func(i int) time.Duration {
			if i%3 == 2 {
				return time.Second
			}
			return 0
		})
		if want := 56; got != want {
			t.Errorf("answered %d, want %d", got, want)
		}
	})
	run("staying for ever", func(t *testing.T, s srvsocketHostileSite) {
		conn, r := s.open("/api/monitor")
		start := time.Now()
		got := answers(s, conn, r, 2500, func(int) time.Duration { return 20 * time.Second })
		// 13 hours hold 2340 pauses of 20 s, and there is a message at each end.
		if took := time.Since(start); got != 2341 || took != 13*time.Hour+20*time.Second {
			t.Errorf("answered %d and hung up after %v, want 2341 and 13h0m20s", got, took)
		}
	})
	run("never reading the answers", func(t *testing.T, s srvsocketHostileSite) {
		conn, _ := s.open("/api/monitor")
		conn.Write(beat)
		time.Sleep(30*time.Second - 1)
		if got := s.monitors(); got != [2]int{1, 1} {
			t.Errorf("just before 30 s: %v open, want 1", got)
		}
		time.Sleep(1)
		if got := s.monitors(); got != [2]int{} {
			t.Errorf("after 30 s: %v still open or remembered", got)
		}
	})
	run("dripping a header", func(t *testing.T, s srvsocketHostileSite) {
		start := time.Now()
		conn, r := s.open("/api/monitor")
		s.slow.Go(func() {
			for _, b := range srvsocketHostileFrame(0x82, 1<<20, nil) {
				if _, err := conn.Write([]byte{b}); err != nil {
					return
				}
				time.Sleep(7 * time.Second)
			}
		})
		io.Copy(io.Discard, r)
		if took := time.Since(start); took != 30*time.Second {
			t.Errorf("hung up after %v, want 30s: half a header is no sign of life", took)
		}
	})
	for name, c := range map[string]struct{ full, forwarded string }{
		"forged addresses don't add monitors": {"198.51.100.7", "203.0.113.%d, 198.51.100.7"},
		"nor do addresses of one IPv6 home":   {"2001:db8:1:2::/64", "2001:db8:1:2::%d"},
	} {
		run(name, func(t *testing.T, s srvsocketHostileSite) {
			for range 16 {
				s.reg.openMonitor(c.full)
			}
			for i := 1; i < 4; i++ {
				s.refused("/api/monitor", append(slices.Clone(srvsocketHostileUpgrade), "X-Forwarded-For: "+fmt.Sprintf(c.forwarded, i)), 429, "too many monitors")
			}
			if got := s.monitors(); got != [2]int{16, 1} {
				t.Errorf("counted %v after refusing, want 16 of 1 visitor", got)
			}
		})
	}
	run("a full server remembers nobody it refuses", func(t *testing.T, s srvsocketHostileSite) {
		for i := range 200 {
			s.reg.openMonitor(fmt.Sprint("visitor ", i))
		}
		s.refused("/api/monitor", append(slices.Clone(srvsocketHostileUpgrade), "X-Forwarded-For: 198.51.100.7"), 429, "too many monitors")
		if n, known := s.reg.monitorsBy["198.51.100.7"]; known {
			t.Errorf("the refused address is kept, with %d monitors", n)
		}
	})
	run("another site can't use up places", func(t *testing.T, s srvsocketHostileSite) {
		for range 20 {
			s.refused("/api/monitor", append(slices.Clone(srvsocketHostileUpgrade), "Origin: https://evil.example"), 403, "only for this site's own page")
		}
		if got := s.monitors(); got != [2]int{} {
			t.Errorf("%v are counted as open", got)
		}
	})
	t.Run("random opening and closing", func(t *testing.T) {
		rng := rand.New(rand.NewPCG(4, 4))
		g := newRegistry(Limits{})
		open, total := map[string][]func(){}, 0
		for step := range 20_000 {
			who := fmt.Sprint("visitor ", rng.IntN(25))
			// Mostly opening at first, then mostly closing, and so on.
			if rng.IntN(10) < 3+4*(step/2000%2) {
				if n := len(open[who]); n > 0 {
					open[who][n-1]()
					open[who] = open[who][:n-1]
					total--
				}
			} else {
				release, ok := g.openMonitor(who)
				if want := total < 200 && len(open[who]) < 16; ok != want {
					t.Fatalf("step %d: opened=%v with %d open, %d by %s", step, ok, total, len(open[who]), who)
				}
				if ok {
					open[who] = append(open[who], release)
					total++
				}
			}
			n, known := g.monitorsBy[who]
			if g.monitors != total || n != len(open[who]) || known != (n > 0) {
				t.Fatalf("step %d: %d open, %s has %d (known: %v); want %d and %d", step, g.monitors, who, n, known, total, len(open[who]))
			}
		}
	})
}

func TestHostileOrigin_srvsocket(t *testing.T) {
	for name, c := range map[string]struct {
		host, origin, site string
		want               bool
	}{
		"a sandboxed page":                            {"speed.example", "null", "", false},
		"our name at the end":                         {"speed.example", "https://evilspeed.example", "", false},
		"our name as the user":                        {"speed.example", "https://speed.example@evil.test", "", false},
		"another port":                                {"speed.example", "https://speed.example:8443", "", false},
		"broken escapes":                              {"speed.example", "https://speed.example%zz", "", false},
		"our own IPv6 address and port":               {"[2001:db8::1]:8080", "http://[2001:db8::1]:8080", "", true},
		"a neighbor under the same name":              {"speed.example", "https://speed.example", "same-site", false},
		"our own page behind a proxy that renames us": {"10.0.0.5:8080", "https://speed.example", "same-origin", true},
	} {
		t.Run(name, func(t *testing.T) {
			r := &http.Request{Host: c.host, Header: http.Header{"Origin": {c.origin}}}
			if c.site != "" {
				r.Header.Set("Sec-Fetch-Site", c.site)
			}
			if got := fromOwnPage(r); got != c.want {
				t.Errorf("Host %q, Origin %q, Sec-Fetch-Site %q: got %v, want %v", c.host, c.origin, c.site, got, c.want)
			}
		})
	}
}
