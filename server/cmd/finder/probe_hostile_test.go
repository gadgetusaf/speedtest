package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

const fndprobeHostileID = 0xA1B2C3D4

// fndprobeHostileIP puts an IPv4 header of `words` 32-bit words before an ICMP message.
func fndprobeHostileIP(words int, icmp []byte) []byte {
	b := bytes.Repeat([]byte{0xEE}, words*4) // junk, so that a wrong offset can't look right
	b[0], b[9] = 0x40|byte(words), 1
	return append(b, icmp...)
}

func fndprobeHostileReply(id uint32) []byte {
	b := request(id)
	b[0] = icmpReply
	return b
}

// fndprobeHostileError is a router's message with a packet quoted inside.
func fndprobeHostileError(kind, code byte, quoted []byte) []byte {
	return append([]byte{kind, code, 0, 0, 0, 0, 0, 0}, quoted...)
}

func fndprobeHostileWith(b []byte, at int, v byte) []byte {
	b = bytes.Clone(b)
	b[at] = v
	return b
}

func TestHostileParse_fndprobe(t *testing.T) {
	const id = fndprobeHostileID
	ours := fndprobeHostileIP(5, request(id))
	reply := fndprobeHostileIP(5, fndprobeHostileReply(id))
	expired := fndprobeHostileIP(5, fndprobeHostileError(icmpExpired, 0, ours))
	for _, c := range []struct {
		name    string
		b       []byte
		expired bool
		err     error
	}{
		{"an IPv6 version number", fndprobeHostileWith(reply, 0, 0x65), false, errNotForUs},
		{"UDP that looks like our reply", fndprobeHostileWith(reply, 9, 17), false, errNotForUs},
		{"a router quoting UDP that looks like our ping", fndprobeHostileWith(expired, 28+9, 17), false, errNotForUs},
		{"a router quoting our id in a reply, not a request", fndprobeHostileWith(expired, 28+20, icmpReply), false, errNotForUs},
	} {
		t.Run(c.name, func(t *testing.T) {
			if expired, err := parse(c.b, id); expired != c.expired || err != c.err {
				t.Errorf("got %v, %v; want %v, %v", expired, err, c.expired, c.err)
			}
		})
	}

	t.Run("header options of every length", func(t *testing.T) {
		for words := 5; words <= 15; words++ {
			if exp, err := parse(fndprobeHostileIP(words, fndprobeHostileReply(id)), id); exp || err != nil {
				t.Errorf("reply, %d words: %v, %v", words, exp, err)
			}
			for inner := 5; inner <= 15; inner++ {
				b := fndprobeHostileIP(words, fndprobeHostileError(icmpExpired, 0, fndprobeHostileIP(inner, request(id))))
				if exp, err := parse(b, id); !exp || err != nil {
					t.Errorf("expired, %d words outside and %d inside: %v, %v", words, inner, exp, err)
				}
			}
		}
	})
	t.Run("header lengths too short to be true", func(t *testing.T) {
		// If the length were believed, our reply would be found at that place.
		for words := range 5 {
			b := make([]byte, 60)
			copy(b[words*4:], fndprobeHostileReply(id))
			b[0], b[9] = 0x40|byte(words), 1
			if exp, err := parse(b, id); exp || err != errNotForUs {
				t.Errorf("%d words: %v, %v", words, exp, err)
			}
		}
	})
	t.Run("every kind of message", func(t *testing.T) {
		for kind := range 256 {
			wantReply, wantExpired, wantError := errNotForUs, false, errNotForUs
			switch kind {
			case 0:
				wantReply = nil
			case 3:
				wantError = errNoReply
			case 11:
				wantExpired, wantError = true, nil
			}
			if exp, err := parse(fndprobeHostileWith(reply, 20, byte(kind)), id); exp || err != wantReply {
				t.Errorf("type %d with our id: %v, %v; want %v", kind, exp, err, wantReply)
			}
			if exp, err := parse(fndprobeHostileWith(expired, 20, byte(kind)), id); exp != wantExpired || err != wantError {
				t.Errorf("type %d quoting our ping: %v, %v; want %v, %v", kind, exp, err, wantExpired, wantError)
			}
		}
	})
	t.Run("every reason for being unreachable", func(t *testing.T) {
		for code := range 256 {
			b := fndprobeHostileIP(5, fndprobeHostileError(icmpUnreachable, byte(code), ours))
			if exp, err := parse(b, id); exp || err != errNoReply {
				t.Errorf("code %d: %v, %v; want %v", code, exp, err, errNoReply)
			}
		}
	})
	t.Run("a reply whose id is one bit off", func(t *testing.T) {
		for bit := range 32 {
			if exp, err := parse(fndprobeHostileIP(5, fndprobeHostileReply(id^1<<bit)), id); exp || err != errNotForUs {
				t.Errorf("bit %d: %v, %v", bit, exp, err)
			}
		}
	})
	t.Run("a quoted id one bit off", func(t *testing.T) {
		for bit := range 32 {
			b := fndprobeHostileIP(5, fndprobeHostileError(icmpExpired, 0, fndprobeHostileIP(5, request(id^1<<bit))))
			if exp, err := parse(b, id); exp || err != errNotForUs {
				t.Errorf("bit %d: %v, %v", bit, exp, err)
			}
		}
	})
	t.Run("what an earlier packet left in the buffer", func(t *testing.T) {
		// ping reads every packet into one buffer, so old bytes follow a short one.
		for n := range len(expired) {
			want := n >= 56
			if exp, err := parse(expired[:n:len(expired)], id); exp != want || (err == nil) != want {
				t.Errorf("%d bytes: %v, %v", n, exp, err)
			}
		}
	})
	t.Run("random packets are ours only with our id", func(t *testing.T) {
		r := rand.New(rand.NewPCG(1, 2))
		var key [4]byte
		binary.BigEndian.PutUint32(key[:], id)
		accepted := 0
		for i := range 50000 {
			b := make([]byte, r.IntN(120))
			for j := range b {
				b[j] = byte(r.Uint32())
			}
			// Mostly right headers get it past the first checks.
			for _, at := range []int{0, 28} {
				if len(b) > at+24 {
					b[at], b[at+9], b[at+20] = 0x45, 1, []byte{0, 3, 8, 11}[r.IntN(4)]
				}
			}
			if at := 24 + 28*r.IntN(2); r.IntN(2) == 0 && len(b) >= at+4 {
				copy(b[at:], key[:])
			}
			before := bytes.Clone(b)
			exp, err := parse(b, id)
			if err != errNotForUs {
				accepted++
				if !bytes.Contains(b, key[:]) {
					t.Fatalf("input %d, %x: %v, %v", i, b, exp, err)
				}
			}
			if exp && err != nil {
				t.Fatalf("input %d, %x: expired and %v", i, b, err)
			}
			if !bytes.Equal(b, before) {
				t.Fatalf("input %d, %x was changed to %x", i, before, b)
			}
		}
		if accepted < 1000 {
			t.Errorf("only %d packets got through, so this checked little", accepted)
		}
	})
}

// A router drops a ping with a wrong checksum, which would look like an outage.
func TestHostileChecksum_fndprobe(t *testing.T) {
	r := rand.New(rand.NewPCG(3, 4))
	ids := []uint32{0, 1, 0xffff, 0x10000, 0xffff0000, 0x7fffffff, 0x80000000, 0xffffffff}
	for hi := range uint32(1 << 16) { // every sum there is, so every way to carry
		ids = append(ids, hi<<16|0xffff)
	}
	for range 20000 {
		ids = append(ids, r.Uint32())
	}
	for _, id := range ids {
		p := request(id)
		sum := 0
		for i := 0; i < len(p); i += 2 {
			sum += int(p[i])<<8 | int(p[i+1])
		}
		if sum%0xffff != 0 { // ones' complement: all bits set, however it carries
			t.Fatalf("id %#x: %x doesn't add up", id, p)
		}
		if p[0] != 8 || p[1] != 0 || binary.BigEndian.Uint32(p[4:]) != id {
			t.Fatalf("id %#x: %x isn't a ping with that id", id, p)
		}
	}
}

func fndprobeHostileCanPing(t *testing.T) {
	t.Helper()
	if _, err := ping(netip.MustParseAddr("127.0.0.1"), 64, time.Second); errors.Is(err, errForbidden) {
		t.Skip(err)
	}
}

func TestHostilePing_fndprobe(t *testing.T) {
	fndprobeHostileCanPing(t)
	self := netip.MustParseAddr("127.0.0.1")
	t.Run("no time to wait", func(t *testing.T) {
		for _, wait := range []time.Duration{0, -1, -time.Hour} {
			if r, err := ping(self, 64, wait); err != errNoReply || r != (reply{}) {
				t.Errorf("%v: %+v, %v; want %v", wait, r, err, errNoReply)
			}
		}
	})
	t.Run("many at once", func(t *testing.T) {
		var wg sync.WaitGroup
		for i := range 20 {
			wg.Go(func() {
				r, err := ping(self, 64, 5*time.Second)
				if err != nil || r.from != self || r.expired || r.rtt <= 0 || r.rtt > 5*time.Second {
					t.Errorf("ping %d: %+v, %v", i, r, err)
				}
			})
		}
		wg.Wait()
	})
}

func TestHostileAsk_fndprobe(t *testing.T) {
	listen := func(t *testing.T) (*net.TCPListener, uint16) {
		l, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
		return l, uint16(l.Addr().(*net.TCPAddr).Port)
	}
	self := netip.MustParseAddr("127.0.0.1")
	t.Run("a router that wasn't found", func(t *testing.T) {
		for _, second := range []bool{false, true} {
			if rtt, ok := (realProber{}).router(netip.Addr{}, second); ok || rtt != 0 {
				t.Errorf("second try %v: %v, %v", second, rtt, ok)
			}
		}
	})
	t.Run("a second try knocks on every port and says nothing", func(t *testing.T) {
		l1, p1 := listen(t)
		l2, p2 := listen(t)
		if _, ok := ask(self, true, p1, p2); !ok {
			t.Error("no answer")
		}
		for i, l := range []*net.TCPListener{l1, l2} {
			l.SetDeadline(time.Now().Add(5 * time.Second))
			c, err := l.Accept()
			if err != nil {
				t.Errorf("port %d: %v", i, err)
				continue
			}
			c.SetDeadline(time.Now().Add(5 * time.Second))
			if b, err := io.ReadAll(c); err != nil || len(b) > 0 {
				t.Errorf("port %d: %q, %v; want it closed without a word", i, b, err)
			}
			c.Close()
		}
	})
	t.Run("a first try only pings", func(t *testing.T) {
		fndprobeHostileCanPing(t)
		l, port := listen(t)
		if _, ok := ask(self, false, port); !ok {
			t.Error("no answer")
		}
		// Our own connection comes first, unless ask made one before it.
		c, err := net.Dial("tcp4", l.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		l.SetDeadline(time.Now().Add(5 * time.Second))
		got, err := l.Accept()
		if err != nil {
			t.Fatal(err)
		}
		defer got.Close()
		if got.RemoteAddr().String() != c.LocalAddr().String() {
			t.Error("it also connected")
		}
	})
}

// fndprobeHostileAnswer turns a question into an answer with that result code.
func fndprobeHostileAnswer(q []byte, code byte) []byte {
	b := bytes.Clone(q)
	b[2], b[3] = b[2]|0x80, 0x80|code
	return b
}

func fndprobeHostileQuestionEnd(q []byte) int {
	n := 12
	for q[n] != 0 {
		n += int(q[n]) + 1
	}
	return n + 5
}

// fndprobeHostileDNS is a resolver whose only server sends these packets back
// to the n-th question, counting from 0.
func fndprobeHostileDNS(t *testing.T, answers func(n int, q []byte) [][]byte) *net.Resolver {
	s, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	go func() {
		b := make([]byte, 1500)
		for i := 0; ; i++ {
			n, from, err := s.ReadFromUDP(b)
			if err != nil {
				return
			}
			for _, a := range answers(i, bytes.Clone(b[:n])) {
				s.WriteToUDP(a, from)
			}
		}
	}()
	return newResolver(func(_ context.Context, network, _ string) (net.Conn, error) {
		if !strings.HasPrefix(network, "udp") {
			return nil, errors.New("only UDP here")
		}
		return net.DialUDP("udp4", nil, s.LocalAddr().(*net.UDPAddr))
	})
}

// fndprobeHostileStream is a connection to a name server over TCP, which sends
// back these bytes and hangs up, or never answers if there are none.
func fndprobeHostileStream(answer func(q []byte) []byte) net.Conn {
	c, s := net.Pipe()
	go func() {
		defer s.Close()
		var size [2]byte
		if _, err := io.ReadFull(s, size[:]); err != nil {
			return
		}
		q := make([]byte, binary.BigEndian.Uint16(size[:]))
		if _, err := io.ReadFull(s, q); err != nil {
			return
		}
		if a := answer(q); a != nil {
			s.Write(a)
			return
		}
		io.Copy(io.Discard, s)
	}()
	return c
}

func fndprobeHostileSized(b []byte) []byte {
	return append(binary.BigEndian.AppendUint16(nil, uint16(len(b))), b...)
}

func TestHostileLookup_fndprobe(t *testing.T) {
	const ok, failed, noName = 0, 2, 3
	one := func(b []byte) [][]byte { return [][]byte{b} }
	for _, c := range []struct {
		name    string
		answers func(n int, q []byte) [][]byte
		want    bool
	}{
		{"a provider that invents an address", func(_ int, q []byte) [][]byte {
			end := fndprobeHostileQuestionEnd(q)
			a := fndprobeHostileAnswer(q[:end], ok)
			a[7], a[11] = 1, 0 // one answer, nothing additional
			return one(append(a, 0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 10, 0, 0, 1))
		}, true},
		{"a name without addresses", func(_ int, q []byte) [][]byte {
			return one(fndprobeHostileAnswer(q, ok))
		}, true},
		{"a server that can't reach the others", func(_ int, q []byte) [][]byte {
			return one(fndprobeHostileAnswer(q, failed))
		}, false},
		{"failing once, then working", func(n int, q []byte) [][]byte {
			if n == 0 {
				return one(fndprobeHostileAnswer(q, failed))
			}
			return one(fndprobeHostileAnswer(q, noName))
		}, true},
		{"forged failures before the real answer", func(_ int, q []byte) [][]byte {
			id := fndprobeHostileAnswer(q, failed)
			id[0] ^= 0xff
			name := fndprobeHostileAnswer(q, failed)
			name[13] ^= 1
			return [][]byte{id, name, fndprobeHostileAnswer(q, noName)}
		}, true},
		{"junk before the real answer", func(_ int, q []byte) [][]byte {
			return [][]byte{{}, {0}, q[:11], q, bytes.Repeat([]byte{0xff}, 1200), fndprobeHostileAnswer(q, noName)}
		}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := lookup(fndprobeHostileDNS(t, c.answers)); got != c.want {
				t.Errorf("got %v, want %v", got, c.want)
			}
		})
	}

	t.Run("an answer too long for UDP", func(t *testing.T) {
		for _, tcpWorks := range []bool{true, false} {
			cut := fndprobeHostileDNS(t, func(_ int, q []byte) [][]byte {
				a := fndprobeHostileAnswer(q, ok)
				a[2] |= 2 // cut short: ask again over TCP
				return one(a)
			})
			got := lookup(newResolver(func(ctx context.Context, network, address string) (net.Conn, error) {
				if strings.HasPrefix(network, "udp") {
					c, err := cut.Dial(ctx, network, address)
					if err != nil {
						return nil, err
					}
					return c.(hasty).UDPConn, nil
				}
				if !tcpWorks {
					return nil, errors.New("blocked")
				}
				return fndprobeHostileStream(func(q []byte) []byte {
					return fndprobeHostileSized(fndprobeHostileAnswer(q, noName))
				}), nil
			}))
			if got != tcpWorks {
				t.Errorf("TCP works %v: got %v", tcpWorks, got)
			}
		}
	})
	t.Run("damaged answers over TCP", func(t *testing.T) {
		for name, answer := range map[string]func(q []byte) []byte{
			"nothing in it":        func([]byte) []byte { return []byte{0, 0} },
			"half a length":        func([]byte) []byte { return []byte{0} },
			"shorter than it says": func(q []byte) []byte { return append([]byte{0xff, 0xff}, fndprobeHostileAnswer(q, noName)...) },
			"our own question":     fndprobeHostileSized,
			"another's answer": func(q []byte) []byte {
				a := fndprobeHostileAnswer(q, noName)
				a[1] ^= 1
				return fndprobeHostileSized(a)
			},
		} {
			if lookup(newResolver(func(context.Context, string, string) (net.Conn, error) {
				return fndprobeHostileStream(answer), nil
			})) {
				t.Errorf("%s: counts as working", name)
			}
		}
	})
	t.Run("a failed dial that hands back a nil connection", func(t *testing.T) {
		var none *net.UDPConn
		dials := 0
		if lookup(newResolver(func(context.Context, string, string) (net.Conn, error) {
			dials++
			return none, errors.New("no network")
		})) || dials == 0 {
			t.Errorf("works, or never tried: %d dials", dials)
		}
	})
	// These wait on a made-up clock. The lookups above made Go read this
	// computer's settings, which must not happen for the first time in there.
	for name, dial := range map[string]dialer{
		"a server that never answers": func(context.Context, string, string) (net.Conn, error) {
			return fndprobeHostileStream(func([]byte) []byte { return nil }), nil
		},
		"a dial that never ends": func(ctx context.Context, _, _ string) (net.Conn, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		},
	} {
		t.Run(name, func(t *testing.T) {
			lookup(newResolver(func(context.Context, string, string) (net.Conn, error) { return nil, errors.New("no") }))
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				if got, took := lookup(newResolver(dial)), time.Since(start); got || took > slowWait {
					t.Errorf("%v after %v; want false within %v", got, took, slowWait)
				}
				time.Sleep(time.Minute) // Go's own part of it finishes by itself
			})
		})
	}
	t.Run("never the same name twice", func(t *testing.T) {
		var mu sync.Mutex
		var names []string
		r := fndprobeHostileDNS(t, func(_ int, q []byte) [][]byte {
			mu.Lock()
			defer mu.Unlock()
			names = append(names, string(q[12:fndprobeHostileQuestionEnd(q)]))
			return one(fndprobeHostileAnswer(q, noName))
		})
		const times = 40
		for i := range times {
			if !lookup(r) {
				t.Fatalf("lookup %d failed", i)
			}
		}
		mu.Lock()
		defer mu.Unlock()
		seen := map[string]bool{}
		for _, n := range names {
			// 15 letters, example, com, the root; then an IPv4 address on the internet.
			if len(n) != 1+15+13+4 || !strings.HasPrefix(n, "\x0ffinder-") || !strings.HasSuffix(n, "\x07example\x03com\x00\x00\x01\x00\x01") {
				t.Errorf("asked for %q", n)
			}
			seen[n] = true
		}
		if len(names) != times || len(seen) != times {
			t.Errorf("%d lookups asked %d questions for %d names", times, len(names), len(seen))
		}
	})
}

func TestHostileDeadline_fndprobe(t *testing.T) {
	// Only a deadline that is too late may be moved.
	u, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer u.Close()
	start := time.Now()
	if err := (hasty{u}).SetDeadline(start.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	_, err = u.Read(make([]byte, 1))
	var late net.Error
	if took := time.Since(start); !errors.As(err, &late) || !late.Timeout() || took > serverWait/2 {
		t.Errorf("a deadline an hour ago: %v after %v", err, took)
	}
}

// fndprobeHostileSite answers each connection with these bytes and hangs up.
func fndprobeHostileSite(t *testing.T, answer string) string {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				if _, err := http.ReadRequest(bufio.NewReader(c)); err == nil {
					io.WriteString(c, answer)
				}
			}()
		}
	}()
	return "http://" + l.Addr().String() + "/healthz"
}

func TestHostileSite_fndprobe(t *testing.T) {
	const good = "HTTP/1.1 200 OK\r\n"
	for _, c := range []struct {
		name, answer string
		want         bool
	}{
		{"something that isn't a website", "SSH-2.0-OpenSSH_9.9\r\n", false},
		{"cut off in the headers", good + "Content-Le", false},
		{"cut off in the page", good + "Content-Length: 1000000\r\n\r\n<html>", true},
		{"hints first, then an error", "HTTP/1.1 103 Early Hints\r\nLink: </a.css>\r\n\r\nHTTP/1.1 503 Busy\r\nContent-Length: 0\r\n\r\n", false},
		{"headers without end", good + strings.Repeat("X-Junk: "+strings.Repeat("x", 1000)+"\r\n", 11000), false},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := (realProber{fndprobeHostileSite(t, c.answer)}).site(); got != c.want {
				t.Errorf("got %v, want %v", got, c.want)
			}
		})
	}

	serve := func(t *testing.T, h http.HandlerFunc) *httptest.Server {
		s := httptest.NewServer(h)
		t.Cleanup(s.Close)
		return s
	}
	t.Run("only the server's own errors count", func(t *testing.T) {
		for code, want := range map[int]bool{200: true, 204: true, 304: true, 401: true, 404: true, 429: true, 499: true, 500: false, 502: false, 503: false, 599: false, 999: false} {
			s := serve(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(code) })
			if got := (realProber{s.URL}).site(); got != want {
				t.Errorf("%d: got %v, want %v", code, got, want)
			}
		}
	})
	t.Run("sent on in circles", func(t *testing.T) {
		var asked atomic.Int32
		s := serve(t, func(w http.ResponseWriter, r *http.Request) {
			asked.Add(1)
			http.Redirect(w, r, "/again", http.StatusFound)
		})
		if (realProber{s.URL}).site() {
			t.Error("counts as working")
		}
		if n := asked.Load(); n > 10 {
			t.Errorf("asked %d times", n)
		}
	})
	t.Run("where it is sent on to decides", func(t *testing.T) {
		s := serve(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/fine":
			case "/broken":
				w.WriteHeader(http.StatusBadGateway)
			default:
				w.Header().Set("Location", r.URL.Query().Get("to"))
				w.WriteHeader(http.StatusFound)
			}
		})
		for to, want := range map[string]bool{"/fine": true, "/broken": false, "file:///etc/hosts": false, "http://127.0.0.1:99999/": false} {
			if got := (realProber{s.URL + "/?to=" + to}).site(); got != want {
				t.Errorf("to %s: got %v, want %v", to, got, want)
			}
		}
	})
	t.Run("a certificate nobody vouches for", func(t *testing.T) {
		provenAt.Store(time.Now().UnixNano()) // so that it asks no public service
		defer provenAt.Store(0)
		s := httptest.NewUnstartedServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
		s.Config.ErrorLog = log.New(io.Discard, "", 0)
		s.StartTLS()
		defer s.Close()
		if (realProber{s.URL}).site() {
			t.Error("counts as working, though browsers won't open it")
		}
	})
	t.Run("a page without end", func(t *testing.T) {
		gone := make(chan struct{})
		s := serve(t, func(w http.ResponseWriter, r *http.Request) {
			defer close(gone)
			for r.Context().Err() == nil {
				if _, err := w.Write(make([]byte, 32<<10)); err != nil {
					return
				}
			}
		})
		if !(realProber{s.URL}).site() {
			t.Error("counts as down")
		}
		select {
		case <-gone:
		case <-time.After(5 * time.Second):
			t.Fatal("the connection was left open")
		}
	})
	t.Run("a new connection every time", func(t *testing.T) {
		// An old one could work on while nobody new gets in.
		var mu sync.Mutex
		from := map[string]bool{}
		s := serve(t, func(_ http.ResponseWriter, r *http.Request) {
			mu.Lock()
			defer mu.Unlock()
			from[r.RemoteAddr] = r.Close
		})
		for i := range 3 {
			if !(realProber{s.URL}).site() {
				t.Errorf("visit %d failed", i)
			}
		}
		mu.Lock()
		defer mu.Unlock()
		if len(from) != 3 {
			t.Errorf("3 visits used %d connections", len(from))
		}
		for a, closes := range from {
			if !closes {
				t.Errorf("%s asked to keep the connection", a)
			}
		}
	})
	t.Run("addresses that aren't any", func(t *testing.T) {
		for _, u := range []string{"", "http://", "://", "http://[::1", "http://127.0.0.1:99999/", "http://127.0.0.1:-1/", "http://a b/", "http://\x00/", "http://%zz/", "javascript:alert(1)", "file:///etc/hosts"} {
			if (realProber{u}).site() {
				t.Errorf("%q counts as working", u)
			}
		}
	})
	t.Run("an address that smuggles in a header", func(t *testing.T) {
		var asked atomic.Int32
		s := serve(t, func(_ http.ResponseWriter, r *http.Request) {
			asked.Add(1)
			if r.Header.Get("X-Evil") != "" || r.RequestURI != "/a%0d%0aX-Evil:%201" {
				t.Errorf("asked for %q with %v", r.RequestURI, r.Header)
			}
		})
		if (realProber{s.URL + "/a\r\nX-Evil: 1"}).site() || asked.Load() != 0 {
			t.Errorf("line breaks as they are: sent %d times", asked.Load())
		}
		if !(realProber{s.URL + "/a%0d%0aX-Evil:%201"}).site() || asked.Load() != 1 {
			t.Errorf("line breaks written as %%0d%%0a: sent %d times", asked.Load())
		}
	})
}
