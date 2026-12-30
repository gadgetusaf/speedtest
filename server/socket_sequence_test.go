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

// The real server on connections in memory, so that inside a synctest bubble
// time is fake and "at once" can be checked exactly.
type srvsocketSequenceSite struct {
	t     *testing.T
	reg   *registry
	conns chan net.Conn
}

// Accept, Close and Addr make it the server's listener.
func (s *srvsocketSequenceSite) Accept() (net.Conn, error) {
	if c, ok := <-s.conns; ok {
		return c, nil
	}
	return nil, net.ErrClosed
}
func (s *srvsocketSequenceSite) Close() error   { return nil }
func (s *srvsocketSequenceSite) Addr() net.Addr { return srvsocketSequenceAddr("server") }

type srvsocketSequenceAddr string

func (a srvsocketSequenceAddr) Network() string { return "memory" }
func (a srvsocketSequenceAddr) String() string  { return string(a) }

// srvsocketSequenceEnd is the server's end of a connection.
type srvsocketSequenceEnd struct {
	net.Conn
	from   string
	broken bool // nothing can be sent
}

func (e *srvsocketSequenceEnd) RemoteAddr() net.Addr { return srvsocketSequenceAddr(e.from + ":1") }
func (e *srvsocketSequenceEnd) Write(b []byte) (int, error) {
	if e.broken {
		return 0, errors.New("broken")
	}
	return e.Conn.Write(b)
}

// srvsocketSequenceVisitor is the browser's end. It counts what arrives.
type srvsocketSequenceVisitor struct {
	net.Conn
	t    *testing.T
	in   *bufio.Reader
	read int64
}

func (v *srvsocketSequenceVisitor) Read(b []byte) (int, error) {
	n, err := v.Conn.Read(b)
	v.read += int64(n)
	return n, err
}

// srvsocketSequenceRun runs f in a bubble. It also fails if anything is left running.
func srvsocketSequenceRun(t *testing.T, c Config, f func(*testing.T, *srvsocketSequenceSite)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		h, reg := newHandler(fstest.MapFS{}, c)
		s := &srvsocketSequenceSite{t: t, reg: reg, conns: make(chan net.Conn)}
		srv := &http.Server{Handler: h}
		go srv.Serve(s)
		t.Cleanup(func() { close(s.conns); srv.Close() })
		f(t, s)
	})
}

func (s *srvsocketSequenceSite) connect(from string, broken bool) *srvsocketSequenceVisitor {
	near, far := net.Pipe()
	v := &srvsocketSequenceVisitor{Conn: near, t: s.t}
	v.in = bufio.NewReader(v)
	near.SetDeadline(time.Now().Add(24 * time.Hour)) // a hang becomes an error
	s.t.Cleanup(func() { near.Close() })
	s.conns <- &srvsocketSequenceEnd{far, from, broken}
	return v
}

const srvsocketSequenceUpgrade = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"

// ask sends a request, with more right behind it, and returns the answer.
func (v *srvsocketSequenceVisitor) ask(method, path, headers string, more []byte) (int, string) {
	v.t.Helper()
	v.send(append([]byte(method+" "+path+" HTTP/1.1\r\nHost: x\r\n"+headers+"\r\n"), more...))
	res, err := http.ReadResponse(v.in, &http.Request{Method: method})
	if err != nil {
		v.t.Fatalf("%s %s: %v", method, path, err)
	}
	if res.StatusCode == http.StatusSwitchingProtocols {
		return res.StatusCode, ""
	}
	b, err := io.ReadAll(res.Body)
	if err != nil {
		v.t.Fatalf("%s %s: %v", method, path, err)
	}
	return res.StatusCode, string(b)
}

func (v *srvsocketSequenceVisitor) send(b []byte) {
	v.t.Helper()
	if _, err := v.Write(b); err != nil {
		v.t.Fatalf("sending %d bytes: %v", len(b), err)
	}
}

// call makes one ordinary request.
func (s *srvsocketSequenceSite) call(method, path string) (int, string) {
	s.t.Helper()
	v := s.connect("192.0.2.200", false)
	defer v.Close()
	return v.ask(method, path, "", nil)
}

func (s *srvsocketSequenceSite) begin() string {
	s.t.Helper()
	status, body := s.call("POST", "/api/test")
	var got struct{ ID string }
	if json.Unmarshal([]byte(body), &got); status != http.StatusCreated || got.ID == "" {
		s.t.Fatalf("starting a test: %d %s", status, body)
	}
	return "/api/test/" + got.ID
}

func (s *srvsocketSequenceSite) open(from, path string, more ...byte) *srvsocketSequenceVisitor {
	s.t.Helper()
	v := s.connect(from, false)
	if status, body := v.ask("GET", path, srvsocketSequenceUpgrade, more); status != http.StatusSwitchingProtocols {
		s.t.Fatalf("opening %s: %d %s", path, status, body)
	}
	return v
}

// try reports how an attempt to open a socket is answered, and closes it.
func (s *srvsocketSequenceSite) try(from, path string) string {
	s.t.Helper()
	v := s.connect(from, false)
	status, body := v.ask("GET", path, srvsocketSequenceUpgrade, nil)
	v.Close()
	synctest.Wait()
	return strings.TrimSpace(fmt.Sprint(status, " ", body))
}

func (s *srvsocketSequenceSite) test(path string) *speedTest {
	s.t.Helper()
	s.reg.mu.Lock()
	defer s.reg.mu.Unlock()
	t := s.reg.tests[strings.TrimPrefix(path, "/api/test/")]
	if t == nil {
		s.t.Fatalf("%s is gone", path)
	}
	return t
}

func (s *srvsocketSequenceSite) transfers(t *speedTest) int {
	synctest.Wait()
	s.reg.mu.Lock()
	defer s.reg.mu.Unlock()
	return t.transfers
}

// monitors returns how many are open: in all, and per visitor.
func (s *srvsocketSequenceSite) monitors() string {
	synctest.Wait()
	s.reg.mu.Lock()
	defer s.reg.mu.Unlock()
	return fmt.Sprint(s.reg.monitors, s.reg.monitorsBy)
}

// ping asks a monitor once and says if it was answered rightly.
func (v *srvsocketSequenceVisitor) ping() bool {
	v.t.Helper()
	v.send(masked(opBinary, []byte{0}))
	var b [3]byte
	n, err := io.ReadFull(v.in, b[:])
	if err == nil && b != [3]byte{0x82, 1, 0} {
		v.t.Fatalf("a ping was answered with %x", b)
	}
	if n > 0 && err != nil {
		v.t.Fatalf("half an answer: %x", b[:n])
	}
	return err == nil
}

// frame reads the start of a frame from the server and returns its size.
func (v *srvsocketSequenceVisitor) frame() int {
	v.t.Helper()
	var h [10]byte
	if _, err := io.ReadFull(v.in, h[:2]); err != nil {
		v.t.Fatalf("no frame: %v", err)
	}
	if h[0] != 0x82 {
		v.t.Fatalf("a frame starts with %x", h[:2])
	}
	switch h[1] {
	case 126:
		io.ReadFull(v.in, h[2:4])
		return int(binary.BigEndian.Uint16(h[2:]))
	case 127:
		io.ReadFull(v.in, h[2:10])
		return int(binary.BigEndian.Uint64(h[2:]))
	}
	return int(h[1])
}

// What a monitor connection is sent, and when it must end.
func TestSequenceMonitorHangsUp_srvsocket(t *testing.T) {
	type step struct {
		at   time.Duration
		send []byte
	}
	ping := masked(opBinary, []byte{0})
	for _, c := range []struct {
		name    string
		first   []byte // in one packet with the handshake
		steps   []step
		answers int
		ends    time.Duration
	}{
		{name: "a silent one after 30 s", ends: 30 * time.Second},
		{name: "30 s after the last ping, not the first", steps: []step{{10 * time.Second, ping}, {39 * time.Second, ping}}, answers: 2, ends: 69 * time.Second},
		{name: "half a frame header doesn't count as a sign of life", steps: []step{{29 * time.Second, ping[:3]}}, ends: 30 * time.Second},
		{name: "a ping in pieces is answered once it is whole", steps: []step{{20 * time.Second, ping[:1]}, {21 * time.Second, ping[1:6]}, {22 * time.Second, ping[6:]}}, answers: 1, ends: 52 * time.Second},
		{name: "a ping sent along with the handshake is answered", first: ping, answers: 1, ends: 30 * time.Second},
		{name: "goodbye is obeyed at once", steps: []step{{5 * time.Second, masked(opClose, nil)}}, ends: 5 * time.Second},
		{name: "pings behind a goodbye are not answered", steps: []step{{5 * time.Second, slices.Concat(ping, masked(opClose, nil), ping)}}, answers: 1, ends: 5 * time.Second},
		{name: "a ping that never fully arrived is not answered", steps: []step{{10 * time.Second, ping[:6]}}, ends: 30 * time.Second},
	} {
		t.Run(c.name, func(t *testing.T) {
			srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
				start := time.Now()
				v := s.open("192.0.2.1", "/api/monitor", c.first...)
				var sending sync.WaitGroup
				sending.Go(func() {
					for _, step := range c.steps {
						time.Sleep(time.Until(start.Add(step.at)))
						v.Write(step.send)
					}
				})
				defer sending.Wait()
				got, err := io.ReadAll(v.in)
				want := bytes.Repeat([]byte{0x82, 1, 0}, c.answers)
				if strings.Contains(c.name, "goodbye") {
					want = append(want, 0x88, 0) // answered in kind
				}
				if err != nil || !bytes.Equal(got, want) {
					t.Errorf("answered %x, %v; want %x", got, err, want)
				}
				if took := time.Since(start); took != c.ends {
					t.Errorf("ended after %v; want %v", took, c.ends)
				}
				if got := s.monitors(); got != "0 map[]" {
					t.Errorf("still counted: %s", got)
				}
			})
		})
	}
}

// The page watches for up to 12 hours; an hour later the server has had enough.
func TestSequenceMonitorLife_srvsocket(t *testing.T) {
	srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
		start := time.Now()
		v := s.open("192.0.2.1", "/api/monitor")
		for {
			time.Sleep(25 * time.Second)
			now := time.Since(start)
			answered := v.ping()
			if want := now <= 13*time.Hour; answered != want {
				t.Fatalf("ping after %v answered: %v; want %v", now, answered, want)
			}
			if !answered {
				return
			}
		}
	})
}

// A monitor may ask 20 times at once, and twice a second on top of that.
func TestSequenceMonitorAllowance_srvsocket(t *testing.T) {
	type round struct {
		after time.Duration
		pings int
	}
	for _, c := range []struct {
		name   string
		rounds []round
	}{
		{"all at once", []round{{0, 20}}},
		{"unused time is saved up", []round{{10 * time.Second, 40}}},
		{"once spent, only time brings more", []round{{0, 20}, {5 * time.Second, 10}, {time.Second, 2}}},
	} {
		t.Run(c.name, func(t *testing.T) {
			srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
				v := s.open("192.0.2.1", "/api/monitor")
				for i, r := range c.rounds {
					time.Sleep(r.after)
					for n := range r.pings {
						if !v.ping() {
							t.Fatalf("round %d: cut off at ping %d of %d", i+1, n+1, r.pings)
						}
					}
				}
				if v.ping() {
					t.Error("one ping too many was answered")
				}
				// Being cut off isn't held against the next connection.
				if !s.open("192.0.2.1", "/api/monitor").ping() {
					t.Error("a new connection was not answered")
				}
			})
		})
	}
	t.Run("twice a second is fine for as long as you like", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			v := s.open("192.0.2.1", "/api/monitor")
			for n := range 1000 {
				if !v.ping() {
					t.Fatalf("cut off at ping %d", n+1)
				}
				time.Sleep(500 * time.Millisecond)
			}
		})
	})
}

func TestSequenceMonitorPlaces_srvsocket(t *testing.T) {
	const home, full = "192.0.2.1", "429 too many monitors"
	fill := func(s *srvsocketSequenceSite) (all []*srvsocketSequenceVisitor) {
		for range 16 {
			all = append(all, s.open(home, "/api/monitor"))
		}
		return all
	}
	expect := func(t *testing.T, s *srvsocketSequenceSite, when, from, want string) {
		t.Helper()
		if got := s.try(from, "/api/monitor"); got != want {
			t.Errorf("%s: %s; want %s", when, got, want)
		}
	}
	t.Run("lost connections count until they time out", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			fill(s)
			time.Sleep(30*time.Second - time.Nanosecond)
			expect(t, s, "just before", home, full)
			time.Sleep(time.Nanosecond)
			synctest.Wait()
			expect(t, s, "after 30 s", home, "101")
		})
	})
	t.Run("one leaving makes room for exactly one", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			all := fill(s)
			expect(t, s, "before", home, full)
			all[7].Close()
			synctest.Wait()
			s.open(home, "/api/monitor")
			expect(t, s, "after its place was taken", home, full)
			expect(t, s, "another household", "192.0.2.2", "101")
			if got := s.monitors(); got != "16 map[192.0.2.1:16]" {
				t.Errorf("counted %s", got)
			}
		})
	})
	t.Run("tidying up doesn't forget open ones", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			fill(s)
			s.reg.sweep(time.Now().Add(48 * time.Hour))
			expect(t, s, "after the sweep", home, full)
		})
	})
	t.Run("a full server has room once anyone leaves", func(t *testing.T) {
		g := newRegistry(Limits{})
		var leave []func()
		for i := range 200 {
			release, ok := g.openMonitor(fmt.Sprint(i / 2))
			if !ok {
				t.Fatalf("refused monitor %d", i+1)
			}
			leave = append(leave, release)
		}
		if _, ok := g.openMonitor("new"); ok {
			t.Fatal("monitor 201 was let in")
		}
		leave[0]()
		if g.monitorsBy["0"] != 1 {
			t.Errorf("visitor 0 closed one of two and has %d", g.monitorsBy["0"])
		}
		if _, ok := g.openMonitor("new"); !ok {
			t.Error("refused although one had left")
		}
		if _, ok := g.openMonitor("newer"); ok {
			t.Error("two were let in for one that left")
		}
	})
	t.Run("a rush lets in 16 and forgets them all", func(t *testing.T) {
		g := newRegistry(Limits{})
		var wg sync.WaitGroup
		let := make(chan func(), 100)
		for range 100 {
			wg.Go(func() {
				if release, ok := g.openMonitor(home); ok {
					let <- release
				}
			})
		}
		wg.Wait()
		close(let)
		if len(let) != 16 {
			t.Errorf("let in %d", len(let))
		}
		for release := range let {
			wg.Go(release)
		}
		wg.Wait()
		if g.monitors != 0 || len(g.monitorsBy) != 0 {
			t.Errorf("left behind %d, %v", g.monitors, g.monitorsBy)
		}
	})
	t.Run("a visitor who stops reading is let go", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			v := s.open(home, "/api/monitor")
			time.Sleep(10 * time.Second)
			v.send(masked(opBinary, []byte{0})) // the answer is never read
			time.Sleep(29 * time.Second)
			if got := s.monitors(); got != "1 map[192.0.2.1:1]" {
				t.Errorf("29 s after the ping: %s", got)
			}
			time.Sleep(time.Second)
			if got := s.monitors(); got != "0 map[]" {
				t.Errorf("30 s after the ping: %s", got)
			}
		})
	})
}

// Refusals and failures must not use up places, however often they happen.
func TestSequenceFailuresKeepNoPlace_srvsocket(t *testing.T) {
	const evil = srvsocketSequenceUpgrade + "Origin: https://evil.example\r\n"
	for _, c := range []struct {
		name, path, headers, want string
		status                    int
	}{
		{"monitor for another site", "/api/monitor", evil, "only for this site's own page\n", 403},
		{"monitor without upgrade", "/api/monitor", "", "this address is for WebSockets\n", 426},
		{"transfer without upgrade", "/socket/upload", "", "this address is for WebSockets\n", 426},
	} {
		t.Run(c.name+", then a good one on the same connection", func(t *testing.T) {
			srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
				if c.path != "/api/monitor" {
					c.path = s.begin() + c.path
				}
				v := s.connect("192.0.2.1", false)
				for i := range 20 {
					if status, body := v.ask("GET", c.path, c.headers, nil); status != c.status || body != c.want {
						t.Fatalf("attempt %d: %d %q; want %d %q", i+1, status, body, c.status, c.want)
					}
				}
				if status, body := v.ask("GET", c.path, srvsocketSequenceUpgrade, nil); status != 101 {
					t.Errorf("then refused: %d %s", status, body)
				}
			})
		})
	}
	for _, path := range []string{"/api/monitor", "/socket/download", "/socket/upload"} {
		t.Run("a connection that can't be taken over: "+path, func(t *testing.T) {
			h, reg := newHandler(fstest.MapFS{}, Config{})
			if path != "/api/monitor" {
				id, _ := reg.begin("a", time.Now())
				path = "/api/test/" + id + path
			}
			for i := range 20 { // more than there are places
				r := httptest.NewRequest("GET", path, nil)
				r.Header.Set("Upgrade", "websocket")
				r.Header.Set("Sec-WebSocket-Version", "13")
				r.Header.Set("Sec-WebSocket-Key", "a")
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				if w.Code != 500 || w.Body.String() != "this connection can't be upgraded\n" {
					t.Fatalf("attempt %d: %d %q", i+1, w.Code, w.Body)
				}
			}
		})
	}
	t.Run("a connection that breaks during the handshake", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			path := s.begin()
			start := time.Now()
			v := s.connect("192.0.2.1", true)
			v.send([]byte("GET " + path + "/socket/download HTTP/1.1\r\nHost: x\r\n" + srvsocketSequenceUpgrade + "\r\n"))
			if got, err := io.ReadAll(v.in); err != nil || len(got) != 0 || time.Since(start) != 0 {
				t.Errorf("read %q, %v after %v; want a hang-up at once", got, err, time.Since(start))
			}
			if n := s.transfers(s.test(path)); n != 0 {
				t.Errorf("%d transfers still counted", n)
			}
			if n := s.reg.sent.Load(); n != 0 {
				t.Errorf("counted %d bytes that were never sent", n)
			}
		})
	})
}

// However an upload is cut up or cut off, what arrived is counted, once.
func TestSequenceUploadCounts_srvsocket(t *testing.T) {
	data := func(n int) []byte { return masked(opBinary, make([]byte, n)) }
	part := func(first byte, n int) []byte { f := data(n); f[0] = first; return f }
	for _, c := range []struct {
		name   string
		first  []byte // in one packet with the handshake
		sends  [][]byte
		closes bool // says goodbye itself, so it is owed an answer
		want   int64
	}{
		{name: "data along with the handshake", first: data(1000), sends: [][]byte{data(24), masked(opClose, nil)}, closes: true, want: 1024},
		{name: "a message in fragments", sends: [][]byte{part(0x02, 300), part(0x00, 200), part(0x80, 100), masked(opClose, nil)}, closes: true, want: 600},
		{name: "data behind the goodbye", sends: [][]byte{slices.Concat(data(70), masked(opClose, nil), data(500), masked(opClose, nil))}, closes: true, want: 70},
		{name: "cut off inside the data", sends: [][]byte{data(100), data(70000)[:14+50000]}, want: 50100},
		{name: "cut off inside a long header", sends: [][]byte{data(100), data(70000)[:9]}, want: 100},
	} {
		t.Run(c.name, func(t *testing.T) {
			srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
				path := s.begin()
				test := s.test(path)
				v := s.open("192.0.2.1", path+"/socket/upload", c.first...)
				for _, b := range c.sends {
					v.send(b)
				}
				if c.closes {
					if got, err := io.ReadAll(v.in); err != nil || !bytes.Equal(got, []byte{0x88, 0}) {
						t.Errorf("the goodbye was answered with %x, %v", got, err)
					}
				}
				v.Close()
				if n := s.transfers(test); n != 0 {
					t.Errorf("%d transfers still counted", n)
				}
				if own, all := test.received.Load(), s.reg.received.Load(); own != c.want || all != c.want {
					t.Errorf("counted %d for the test, %d for the server; want %d", own, all, c.want)
				}
			})
		})
	}
}

func TestSequenceUploads_srvsocket(t *testing.T) {
	bytesOf := func(s *srvsocketSequenceSite, path string) int64 {
		s.t.Helper()
		synctest.Wait()
		_, body := s.call("GET", path)
		var got uploadSample
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			s.t.Fatalf("%s: %v", body, err)
		}
		return got.Bytes
	}
	t.Run("progress shows before a frame is complete", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			path := s.begin()
			v := s.open("192.0.2.1", path+"/socket/upload")
			frame := masked(opBinary, make([]byte, 60000))
			v.send(frame[:8+20000])
			if got := bytesOf(s, path); got != 20000 {
				t.Errorf("a third in, the page is told %d", got)
			}
			v.send(frame[8+20000:])
			if got := bytesOf(s, path); got != 60000 {
				t.Errorf("at the end, the page is told %d", got)
			}
		})
	})
	t.Run("a lost upload is picked up by another", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			path := s.begin()
			a, b := s.open("192.0.2.1", path+"/socket/upload"), s.open("192.0.2.1", path+"/socket/upload")
			a.send(masked(opBinary, make([]byte, 5000))[:8+3000])
			a.Close()
			b.send(masked(opBinary, make([]byte, 400)))
			s.open("192.0.2.1", path+"/socket/upload").send(masked(opBinary, make([]byte, 77)))
			if got := bytesOf(s, path); got != 3477 {
				t.Errorf("the page is told %d; want 3000 + 400 + 77", got)
			}
		})
	})
	t.Run("ending the test doesn't break an upload still running", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			path := s.begin()
			v := s.open("192.0.2.1", path+"/socket/upload")
			v.send(masked(opBinary, make([]byte, 10)))
			synctest.Wait()
			for range 2 {
				if status, body := s.call("DELETE", path); status != 204 || body != "" {
					t.Errorf("ending it: %d %q", status, body)
				}
			}
			v.Close()
			synctest.Wait()
			if got := s.reg.completed.Load(); got != 1 {
				t.Errorf("counted as %d finished tests", got)
			}
			if got := s.try("192.0.2.1", path+"/socket/upload"); got != "404 unknown or expired test" {
				t.Errorf("a late upload: %s", got)
			}
		})
	})
}

// However the reader is fed, frames after frames must be told apart.
func TestSequenceReadFrames_srvsocket(t *testing.T) {
	sizes := []int{1, 125, 126, 0, 65535, 65536, 3}
	var stream []byte
	want := 0
	for _, n := range sizes {
		stream = append(stream, masked(opBinary, bytes.Repeat([]byte{0xff}, n))...) // read as a header, it would end the stream
		want += n
	}
	for name, feed := range map[string]func(io.Reader) io.Reader{
		"byte by byte":            iotest.OneByteReader,
		"the last with the error": iotest.DataErrReader,
	} {
		t.Run(name, func(t *testing.T) {
			got, empty := 0, 0
			readFrames(bufio.NewReader(feed(bytes.NewReader(stream))), io.Discard, func(n int) {
				got += n
				if n == 0 {
					empty++
				}
			})
			if got != want || empty != 1 {
				t.Errorf("reported %d bytes and %d empty frames; want %d and 1", got, empty, want)
			}
		})
	}
}

func TestSequenceDownloads_srvsocket(t *testing.T) {
	// Whatever the browser says or does, it wants no more data.
	for name, leave := range map[string]func(*srvsocketSequenceVisitor){
		"goodbye":      func(v *srvsocketSequenceVisitor) { v.send(masked(opClose, nil)) },
		"a message":    func(v *srvsocketSequenceVisitor) { v.send(masked(opBinary, []byte("stop"))) },
		"no more data": func(v *srvsocketSequenceVisitor) { v.Close() },
	} {
		t.Run("ends in the middle of a frame: "+name, func(t *testing.T) {
			srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
				path := s.begin()
				test := s.test(path)
				v := s.open("192.0.2.1", path+"/socket/download")
				handshake := v.read
				v.frame()
				synctest.Wait() // the server now waits for us to read on
				if _, err := io.ReadFull(v, make([]byte, 1000)); err != nil {
					t.Fatal(err)
				}
				leave(v)
				synctest.Wait()
				if n, err := v.Read(make([]byte, 1)); n != 0 || err == nil {
					t.Errorf("more data arrived")
				}
				if n := s.transfers(test); n != 0 {
					t.Errorf("%d transfers still counted", n)
				}
				// Only what got through counts: 4 bytes of header, and the data.
				if own, all := test.sent.Load(), s.reg.sent.Load(); v.read-handshake != 1004 || own != 1004 || all != 1004 {
					t.Errorf("counted %d for the test, %d for the server; want 1004 (read %d)", own, all, v.read-handshake)
				}
			})
		})
	}
	t.Run("frames grow with what was sent, and start small again", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			path := s.begin()
			for round := range 2 {
				v := s.open("192.0.2.1", path+"/socket/download")
				for total, last := 0, 0; last < 256<<10; {
					size := v.frame()
					// Never more than a few percent on top of what is there already.
					if size < last || size > max(4<<10, total/32) || total == 0 && size != 4<<10 {
						t.Fatalf("download %d: a frame of %d after %d bytes, the last was %d", round+1, size, total, last)
					}
					if total > 9<<20 {
						t.Fatalf("download %d: frames are still %d after %d bytes", round+1, size, total)
					}
					if _, err := io.CopyN(io.Discard, v.in, int64(size)); err != nil {
						t.Fatal(err)
					}
					total, last = total+size, size
				}
				v.Close()
			}
		})
	})
	t.Run("stopping one leaves the other running", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			path := s.begin()
			a, b := s.open("192.0.2.1", path+"/socket/download"), s.open("192.0.2.1", path+"/socket/download")
			a.send(masked(opClose, nil))
			if n := s.transfers(s.test(path)); n != 1 {
				t.Errorf("%d transfers counted; want 1", n)
			}
			for i := range 50 {
				if _, err := io.CopyN(io.Discard, b.in, int64(b.frame())); err != nil {
					t.Fatalf("frame %d of the other: %v", i+1, err)
				}
			}
		})
	})
}

// A test lasts 90 s from its start, whenever its sockets were opened.
func TestSequenceTestLife_srvsocket(t *testing.T) {
	const opened = 80 * time.Second
	for _, kind := range []string{"download", "upload"} {
		t.Run("a stuck "+kind+" opened late", func(t *testing.T) {
			srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
				path := s.begin()
				test := s.test(path)
				time.Sleep(opened)
				s.open("192.0.2.1", path+"/socket/"+kind) // and nothing more is read or sent
				time.Sleep(90*time.Second - opened - time.Nanosecond)
				if n := s.transfers(test); n != 1 {
					t.Errorf("just before 90 s: %d transfers; want 1", n)
				}
				time.Sleep(time.Nanosecond)
				if n := s.transfers(test); n != 0 {
					t.Errorf("after 90 s: %d transfers; want 0", n)
				}
				if got := s.try("192.0.2.1", path+"/socket/"+kind); got != "404 unknown or expired test" {
					t.Errorf("one more after 90 s: %s", got)
				}
			})
		})
	}
}

func TestSequenceTransferPlaces_srvsocket(t *testing.T) {
	t.Run("both directions share the places, and a freed one is reused", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{}, func(t *testing.T, s *srvsocketSequenceSite) {
			path := s.begin()
			var all []*srvsocketSequenceVisitor
			for i := range maxTransfers {
				all = append(all, s.open("192.0.2.1", path+[]string{"/socket/download", "/socket/upload"}[i%2]))
			}
			for _, kind := range []string{"download", "upload", "download"} {
				if got := s.try("192.0.2.1", path+"/socket/"+kind); got != "429 too many transfers in this test" {
					t.Errorf("one too many, %s: %s", kind, got)
				}
			}
			all[0].Close()
			synctest.Wait()
			s.open("192.0.2.1", path+"/socket/upload")
			if n := s.transfers(s.test(path)); n != maxTransfers {
				t.Errorf("%d transfers counted; want %d", n, maxTransfers)
			}
		})
	})
	t.Run("an open socket keeps the test's place, and 5 s longer", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{Limits: Limits{MaxTests: 1}}, func(t *testing.T, s *srvsocketSequenceSite) {
			v := s.open("192.0.2.1", s.begin()+"/socket/upload")
			const busy = `503 {"reason":"busy","retryAfter":30}`
			another := func() string {
				status, body := s.call("POST", "/api/test")
				return strings.TrimSpace(fmt.Sprint(status, " ", body))
			}
			time.Sleep(20 * time.Second)
			if got := another(); got != busy {
				t.Errorf("while it is open: %s", got)
			}
			v.Close()
			synctest.Wait()
			time.Sleep(5*time.Second - time.Nanosecond)
			if got := another(); got != busy {
				t.Errorf("just after it closed: %s", got)
			}
			time.Sleep(time.Nanosecond)
			if got := another(); !strings.HasPrefix(got, "201 ") {
				t.Errorf("5 s after it closed: %s", got)
			}
		})
	})
	t.Run("ending a test early doesn't let its sockets run beside the next", func(t *testing.T) {
		srvsocketSequenceRun(t, Config{Limits: Limits{MaxTests: 1}}, func(t *testing.T, s *srvsocketSequenceSite) {
			path := s.begin()
			old := s.test(path)
			v := s.open("192.0.2.1", path+"/socket/download")
			s.call("DELETE", path)
			status, _ := s.call("POST", "/api/test")
			// Either the old download has stopped or the new test must wait.
			if n := s.transfers(old); status == http.StatusCreated && n > 0 {
				before := old.sent.Load()
				io.CopyN(io.Discard, v.in, 1<<20)
				t.Errorf("limit 1: a second test began while the first had %d transfer, which sent another %d bytes", n, old.sent.Load()-before)
			}
		})
	})
}
