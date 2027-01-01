package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"
)

// srvsocketRulesWriter hands out one end of a pipe, as Go's server hands out
// its connection. Pipes obey the fake clock; real connections don't.
type srvsocketRulesWriter struct {
	*httptest.ResponseRecorder
	conn  net.Conn
	early []byte // arrived together with the request
}

func (w *srvsocketRulesWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	w.conn.SetDeadline(time.Time{}) // so does Go's
	in := bufio.NewReader(io.MultiReader(bytes.NewReader(w.early), w.conn))
	return w.conn, bufio.NewReadWriter(in, bufio.NewWriter(w.conn)), nil
}
func (w *srvsocketRulesWriter) SetReadDeadline(t time.Time) error  { return w.conn.SetReadDeadline(t) }
func (w *srvsocketRulesWriter) SetWriteDeadline(t time.Time) error { return w.conn.SetWriteDeadline(t) }

// srvsocketRulesLine is a browser's end of a WebSocket.
type srvsocketRulesLine struct {
	net.Conn
	t         *testing.T
	handshake string
	done      chan struct{} // closed when the server is finished with it
}

func srvsocketRulesRequest(path string, headers ...string) *http.Request {
	r := httptest.NewRequest("GET", path, nil)
	r.Header.Set("Connection", "Upgrade")
	r.Header.Set("Upgrade", "websocket")
	r.Header.Set("Sec-WebSocket-Version", "13")
	r.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==") // from RFC 6455
	for i := 0; i < len(headers); i += 2 {
		if headers[i+1] == "" {
			r.Header.Del(headers[i])
		} else {
			r.Header.Set(headers[i], headers[i+1])
		}
	}
	return r
}

func srvsocketRulesHandler(c Config) (http.Handler, *registry) {
	return newHandler(fstest.MapFS(nil), c)
}

func srvsocketRulesOpen(t *testing.T, h http.Handler, path string, early ...byte) *srvsocketRulesLine {
	t.Helper()
	server, browser := net.Pipe()
	l := &srvsocketRulesLine{Conn: browser, t: t, done: make(chan struct{})}
	w := &srvsocketRulesWriter{httptest.NewRecorder(), server, early}
	go func() {
		defer close(l.done)
		defer server.Close()
		h.ServeHTTP(w, srvsocketRulesRequest(path))
	}()
	b := make([]byte, 1024)
	n, err := browser.Read(b)
	if err != nil {
		t.Fatalf("%s: no handshake: %v, answered %d %q", path, err, w.Code, w.Body)
	}
	l.handshake = string(b[:n])
	return l
}

// asks sends a message to the drop monitor, and says if it was answered.
func (l *srvsocketRulesLine) asks(size int) bool {
	l.t.Helper()
	if _, err := l.Write(masked(opBinary, make([]byte, size))); err != nil {
		return false
	}
	var b [3]byte
	if n, err := io.ReadFull(l, b[:]); err == io.EOF {
		return false
	} else if err != nil || b != [3]byte{0x82, 1, 0} {
		l.t.Fatalf("a message of %d bytes got %x, %v; want 820100", size, b[:n], err)
	}
	return true
}

func srvsocketRulesTest(t *testing.T, g *registry) (string, *speedTest) {
	t.Helper()
	id, no := g.begin("192.0.2.1", time.Now())
	if no != nil {
		t.Fatalf("no test: %+v", no)
	}
	return "/api/test/" + id, g.tests[id]
}

func TestRules_srvsocketFrameHeader(t *testing.T) {
	// Written out from RFC 6455, section 5.2: the shortest form must be used.
	for size, want := range map[int]string{
		125:   "827d",
		126:   "827e007e",
		65535: "827effff",
		65536: "827f0000000000010000",
	} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			if got := fmt.Sprintf("%x", frameHeader(opBinary, size)); got != want {
				t.Errorf("size %d: %s; want %s", size, got, want)
			}
		})
	}
}

func TestRules_srvsocketReadFrames(t *testing.T) {
	mask := "\x01\x02\x03\x04"
	good := "\x82\x83" + mask + "abc"
	for _, c := range []struct {
		name, in string
		want     []int
	}{
		{"text and unfinished messages are data too", "\x81\x82" + mask + "hi" + "\x02\x81" + mask + "a" + "\x80\x84" + mask + "tail", []int{2, 1, 4}},
		{"empty frames are reported, once each", "\x82\x80" + mask + good + "\x82\x80" + mask, []int{0, 3, 0}},
		{"nothing after a close counts", good + "\x88\x82" + mask + "\x03\xe8" + good, []int{3}},
		{"an unmasked frame ends it, but not what came before", good + "\x82\x03abc" + good, []int{3}},
		{"half a frame counts for what arrived", "\x82\xe4" + mask + "only this", []int{9}},
		{"a cut-off length is not data", good + "\x82\xfe\x01", []int{3}},
	} {
		t.Run(c.name, func(t *testing.T) {
			var got []int
			readFrames(bufio.NewReader(strings.NewReader(c.in)), io.Discard, func(n int) { got = append(got, n) })
			if !slices.Contains(c.want, 0) { // hearing of nothing does no harm there
				got = slices.DeleteFunc(got, func(n int) bool { return n == 0 })
			}
			if !slices.Equal(got, c.want) {
				t.Errorf("%q reported %v; want %v", c.in, got, c.want)
			}
		})
	}
}

type srvsocketRulesZeros struct{}

func (srvsocketRulesZeros) Read(b []byte) (int, error) { clear(b); return len(b), nil }

func TestRules_srvsocketLargestFrame(t *testing.T) {
	const limit = 16 << 20
	for size, want := range map[uint64]int{limit: limit, limit + 1: 0} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			h := binary.BigEndian.AppendUint64([]byte{0x82, 0xff}, size)
			h = append(h, 1, 2, 3, 4)
			got := 0
			readFrames(bufio.NewReader(io.MultiReader(bytes.NewReader(h), io.LimitReader(srvsocketRulesZeros{}, int64(size)))), io.Discard, func(n int) { got += n })
			if got != want {
				t.Errorf("a frame of %d bytes: %d counted; want %d", size, got, want)
			}
		})
	}
}

func TestRules_srvsocketNotAWebSocket(t *testing.T) {
	h, g := srvsocketRulesHandler(Config{})
	path, test := srvsocketRulesTest(t, g)
	for _, c := range []struct{ name, path, header, value string }{
		{"another protocol", path + "/socket/upload", "Upgrade", "h2c"},
		{"an old version", path + "/socket/download", "Sec-WebSocket-Version", "8"},
		{"no key", "/api/monitor", "Sec-WebSocket-Key", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, srvsocketRulesRequest(c.path, c.header, c.value))
			if w.Code != 426 || w.Header().Get("Upgrade") != "websocket" || w.Body.String() != "this address is for WebSockets\n" {
				t.Errorf("%s=%q: %d, Upgrade %q, %q", c.header, c.value, w.Code, w.Header().Get("Upgrade"), w.Body)
			}
			if test.transfers != 0 || g.monitors != 0 {
				t.Errorf("%s=%q: holds %d transfers, %d monitors", c.header, c.value, test.transfers, g.monitors)
			}
		})
	}
	t.Run("the protocol's name in any case", func(t *testing.T) {
		if w := httptest.NewRecorder(); !wantsSocket(w, srvsocketRulesRequest("/", "Upgrade", "WebSocket")) {
			t.Errorf("WebSocket was refused: %d %q", w.Code, w.Body)
		}
	})
}

// A connection that can't be taken over must give its place back each time.
func TestRules_srvsocketFailedUpgrades(t *testing.T) {
	h, g := srvsocketRulesHandler(Config{})
	path, _ := srvsocketRulesTest(t, g)
	for path, limit := range map[string]int{path + "/socket/download": maxTransfers, "/api/monitor": monitorsEach} {
		t.Run(path[strings.LastIndex(path, "/")+1:], func(t *testing.T) {
			for i := range limit + 1 {
				w := httptest.NewRecorder() // can't be hijacked
				h.ServeHTTP(w, srvsocketRulesRequest(path))
				if w.Code != 500 || w.Body.String() != "this connection can't be upgraded\n" {
					t.Fatalf("%s, try %d: %d %q", path, i+1, w.Code, w.Body)
				}
			}
		})
	}
}

func TestRules_srvsocketHandshake(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, _ := srvsocketRulesHandler(Config{})
		l := srvsocketRulesOpen(t, h, "/api/monitor")
		defer l.Close()
		want := "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n"
		if l.handshake != want {
			t.Errorf("got %q; want %q", l.handshake, want)
		}
	})
}

func TestRules_srvsocketTransfersShareOneLimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, g := srvsocketRulesHandler(Config{})
		path, _ := srvsocketRulesTest(t, g)
		first := srvsocketRulesOpen(t, h, path+"/socket/upload")
		for i := range maxTransfers - 1 {
			defer srvsocketRulesOpen(t, h, path+[]string{"/socket/download", "/socket/upload"}[i%2]).Close()
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, srvsocketRulesRequest(path+"/socket/download"))
		if w.Code != 429 || w.Body.String() != "too many transfers in this test\n" {
			t.Errorf("one too many: %d %q", w.Code, w.Body)
		}
		first.Close() // without a goodbye
		<-first.done
		srvsocketRulesOpen(t, h, path+"/socket/download").Close() // fails if refused
	})
}

func TestRules_srvsocketUploadCountsAsItArrives(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, g := srvsocketRulesHandler(Config{})
		path, test := srvsocketRulesTest(t, g)
		l := srvsocketRulesOpen(t, h, path+"/socket/upload")
		defer l.Close()
		want := int64(0)
		l.Write([]byte{0x82, 0xff, 0, 0, 0, 0, 0, 0x40, 0, 0, 1, 2, 3, 4}) // 4 MiB, as the page sends
		for _, size := range []int{1000, 1, 70000} {
			l.Write(make([]byte, size))
			want += int64(size)
			synctest.Wait()
			if got, all := test.received.Load(), g.received.Load(); got != want || all != want {
				t.Errorf("after %d more bytes: the test has %d, the server %d; want %d", size, got, all, want)
			}
		}
	})
}

func TestRules_srvsocketUploadKeepsEarlyData(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, g := srvsocketRulesHandler(Config{})
		path, test := srvsocketRulesTest(t, g)
		l := srvsocketRulesOpen(t, h, path+"/socket/upload", masked(opBinary, make([]byte, 321))...)
		defer l.Close()
		synctest.Wait()
		if got := test.received.Load(); got != 321 {
			t.Errorf("counted %d of 321 bytes that came with the request", got)
		}
	})
}

// Transfers end 90 s after their test began, however late they began themselves.
func TestRules_srvsocketTransferLife(t *testing.T) {
	for _, way := range []string{"upload", "download"} {
		t.Run(way, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h, g := srvsocketRulesHandler(Config{})
				path, test := srvsocketRulesTest(t, g)
				start := time.Now()
				time.Sleep(40 * time.Second)
				l := srvsocketRulesOpen(t, h, path+"/socket/"+way)
				defer l.Close()
				time.Sleep(50*time.Second - time.Millisecond) // well past the 30 s other requests get
				if way == "upload" {
					l.Write(masked(opBinary, make([]byte, 7)))
				} else if _, err := io.ReadFull(l, make([]byte, 7)); err != nil {
					t.Errorf("download cut off early: %v", err)
				}
				<-l.done
				if got := test.received.Load() + test.sent.Load(); (way == "upload" && got != 7) || got < 7 {
					t.Errorf("%s: %d bytes counted; want the 7 moved just before the end", way, got)
				}
				if got := time.Since(start); got != 90*time.Second {
					t.Errorf("%s ended after %v; want 1m30s", way, got)
				}
				if test.transfers != 0 {
					t.Errorf("%s: %d transfers still held", way, test.transfers)
				}
			})
		})
	}
}

func TestRules_srvsocketDownloadFrames(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, g := srvsocketRulesHandler(Config{})
		path, test := srvsocketRulesTest(t, g)
		l := srvsocketRulesOpen(t, h, path+"/socket/download")
		total, wire, last := 0, 0, 0
		buf := make([]byte, 1<<20)
		read := func(n int) []byte {
			if _, err := io.ReadFull(l, buf[:n]); err != nil {
				t.Fatalf("after %d bytes: %v", wire, err)
			}
			wire += n
			return buf[:n]
		}
		for total < 9<<20 {
			h := read(2)
			if h[0] != 0x82 {
				t.Fatalf("a frame after %d bytes starts with %x; want 82", total, h[0])
			}
			size := int(h[1])
			switch size {
			case 126:
				size = int(binary.BigEndian.Uint16(read(2)))
			case 127:
				size = int(binary.BigEndian.Uint64(read(8)))
			}
			switch {
			case total < 128<<10 && size != 4<<10:
				t.Fatalf("a frame of %d bytes after only %d; want 4096", size, total)
			case size < last:
				t.Fatalf("frames shrink from %d to %d after %d bytes", last, size, total)
			case size > 256<<10:
				t.Fatalf("a frame of %d bytes after %d; the most is 262144", size, total)
			case total >= 8<<20 && size != 256<<10:
				t.Fatalf("a frame of %d bytes after %d; want 262144", size, total)
			}
			read(size)
			total, last = total+size, size
		}
		// Hang up in the middle of a frame: what was sent of it still counts.
		read(1234)
		l.Close()
		<-l.done
		if got, all := test.sent.Load(), g.sent.Load(); got != int64(wire) || all != int64(wire) {
			t.Errorf("the test sent %d and the server %d; %d bytes arrived", got, all, wire)
		}
	})
}

// The browser stops reading before it says goodbye, so the server is stuck sending.
func TestRules_srvsocketDownloadStopsWhileStuck(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, g := srvsocketRulesHandler(Config{})
		path, test := srvsocketRulesTest(t, g)
		l := srvsocketRulesOpen(t, h, path+"/socket/download")
		defer l.Close()
		time.Sleep(time.Second)
		said := time.Now()
		l.Write(masked(opClose, []byte{3, 0xe8}))
		<-l.done
		if got := time.Since(said); got != 0 {
			t.Errorf("went on for %v after the goodbye", got)
		}
		if test.transfers != 0 {
			t.Errorf("%d transfers still held", test.transfers)
		}
	})
}

func TestRules_srvsocketFromOwnPage(t *testing.T) {
	for _, c := range []struct {
		name, host, site, origin string
		want                     bool
	}{
		{"the browser's word beats a host the proxy changed", "127.0.0.1:8080", "same-origin", "https://speed.example", true},
		{"a neighbor on the same domain", "speed.example", "same-site", "https://speed.example", false},
		{"own page through an HTTPS proxy", "speed.example", "", "https://speed.example", true},
		{"own page on a port", "[::1]:8080", "", "http://[::1]:8080", true},
		{"another port", "speed.example:8080", "", "http://speed.example:9090", false},
		{"our name as a user name", "speed.example", "", "https://speed.example@evil.example", false},
		{"a sandboxed page", "speed.example", "", "null", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := srvsocketRulesRequest("/api/monitor", "Sec-Fetch-Site", c.site, "Origin", c.origin)
			r.Host = c.host
			if got := fromOwnPage(r); got != c.want {
				t.Errorf("host %q, site %q, origin %q: %v; want %v", c.host, c.site, c.origin, got, c.want)
			}
		})
	}
}

func TestRules_srvsocketProxyThatChangesHost(t *testing.T) {
	h, _ := newHandler(fstest.MapFS{"index.html": {Data: []byte(titleTag)}}, Config{TrustProxy: true})
	var logged bytes.Buffer
	old := log.Writer()
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(old); warnHost = sync.Once{} })
	warnings := func(times int, host string, headers ...string) int {
		warnHost = sync.Once{}
		logged.Reset()
		for range times {
			for _, path := range []string{"/api/monitor", "/api/help"} {
				r := srvsocketRulesRequest(path, headers...)
				r.Host = host
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				if w.Code != http.StatusForbidden {
					t.Errorf("%s with %q: %d", path, headers, w.Code)
				}
			}
		}
		if strings.Contains(logged.String(), "203.0.113.9") {
			t.Error("the log has the visitor's address")
		}
		return strings.Count(logged.String(), "must pass it on as it is")
	}
	const page, from = "https://speed.example", "203.0.113.9"
	if n := warnings(3, "speedtest:8080", "Origin", page, "X-Forwarded-For", from); n != 1 {
		t.Errorf("%d warnings about the proxy, want 1", n)
	}
	for name, headers := range map[string][]string{
		"no proxy":                         {"Origin", page},
		"a sandboxed page":                 {"Origin", "null", "X-Forwarded-For", from},
		"the browser says it is another's": {"Origin", page, "X-Forwarded-For", from, "Sec-Fetch-Site", "cross-site"},
	} {
		if n := warnings(1, "speedtest:8080", headers...); n != 0 {
			t.Errorf("%s: %d warnings", name, n)
		}
	}
}

func TestRules_srvsocketMonitorPlaces(t *testing.T) {
	g := newRegistry(Limits{})
	var release []func()
	for i := range 16 {
		r, ok := g.openMonitor("a")
		if !ok {
			t.Fatalf("monitor %d of 16 was refused", i+1)
		}
		release = append(release, r)
	}
	for range 3 {
		if _, ok := g.openMonitor("a"); ok {
			t.Fatal("a 17th was allowed")
		}
	}
	if g.monitors != 16 || g.monitorsBy["a"] != 16 {
		t.Errorf("after refusals: %d in all, %d theirs; want 16", g.monitors, g.monitorsBy["a"])
	}
	if _, ok := g.openMonitor("b"); !ok {
		t.Error("one full visitor keeps out another")
	}
	release[0]()
	if g.monitors != 16 || g.monitorsBy["a"] != 15 {
		t.Errorf("after one closed: %d in all, %d theirs; want 16 and 15", g.monitors, g.monitorsBy["a"])
	}
	if _, ok := g.openMonitor("a"); !ok {
		t.Error("a freed place can't be used")
	}
}

// Whose limit applies: a home's whole IPv6 network, and only a trusted proxy's word.
func TestRules_srvsocketMonitorVisitor(t *testing.T) {
	const full = "2001:db8:1:2::/64"
	for _, c := range []struct {
		name, address string
		trust         bool
		status        int
		body          string
	}{
		{"same home", "2001:db8:1:2::99", true, 429, "too many monitors\n"},
		{"next home", "2001:db8:1:3::99", true, 500, "this connection can't be upgraded\n"}, // got past the limit
		{"no trusted proxy", "2001:db8:1:2::99", false, 500, "this connection can't be upgraded\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			h, g := srvsocketRulesHandler(Config{TrustProxy: c.trust})
			for range monitorsEach {
				g.openMonitor(full)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, srvsocketRulesRequest("/api/monitor", "X-Forwarded-For", c.address))
			if w.Code != c.status || w.Body.String() != c.body {
				t.Errorf("%s, trusted %v: %d %q; want %d %q", c.address, c.trust, w.Code, w.Body, c.status, c.body)
			}
		})
	}
}

func TestRules_srvsocketMonitorMessageSize(t *testing.T) {
	for size, want := range map[int]bool{0: true, 8: true, 9: false} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h, _ := srvsocketRulesHandler(Config{})
				l := srvsocketRulesOpen(t, h, "/api/monitor")
				defer l.Close()
				if got := l.asks(size); got != want {
					t.Errorf("a message of %d bytes answered: %v; want %v", size, got, want)
				}
			})
		})
	}
}

func TestRules_srvsocketMonitorRate(t *testing.T) {
	for _, c := range []struct {
		after time.Duration
		want  int // 20, and 2 for each second
	}{{0, 20}, {499 * time.Millisecond, 20}, {500 * time.Millisecond, 21}} {
		t.Run(c.after.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h, _ := srvsocketRulesHandler(Config{})
				l := srvsocketRulesOpen(t, h, "/api/monitor")
				defer l.Close()
				time.Sleep(c.after)
				got := 0
				for got < 100 && l.asks(1) {
					got++
				}
				if got != c.want {
					t.Errorf("%d answers at once after %v; want %d", got, c.after, c.want)
				}
			})
		})
	}
}

// A lost connection counts until 30 s after the last message, then not at all.
func TestRules_srvsocketMonitorIdle(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, g := srvsocketRulesHandler(Config{})
		l := srvsocketRulesOpen(t, h, "/api/monitor")
		defer l.Close()
		for i := range 3 {
			time.Sleep(30*time.Second - time.Millisecond)
			if !l.asks(1) {
				t.Fatalf("silence %d, just under 30 s, ended it", i+1)
			}
		}
		last := time.Now()
		time.Sleep(30*time.Second - time.Millisecond)
		if got := g.totals(time.Now()).monitors; got != 1 {
			t.Errorf("%d monitors just before the time is up; want 1", got)
		}
		<-l.done
		if got := time.Since(last); got != 30*time.Second {
			t.Errorf("given up after %v; want 30s", got)
		}
		if g.monitors != 0 || len(g.monitorsBy) != 0 {
			t.Errorf("still remembers %d monitors, %v", g.monitors, g.monitorsBy)
		}
	})
}

func TestRules_srvsocketMonitorLife(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, _ := srvsocketRulesHandler(Config{})
		l := srvsocketRulesOpen(t, h, "/api/monitor")
		defer l.Close()
		const step = 25 * time.Second
		for at := step; at <= 13*time.Hour; at += step {
			time.Sleep(step)
			if !l.asks(1) {
				t.Fatalf("cut off after %v; want 13h", at)
			}
		}
		time.Sleep(time.Second)
		if l.asks(1) {
			t.Error("still answers after 13 hours")
		}
	})
}
