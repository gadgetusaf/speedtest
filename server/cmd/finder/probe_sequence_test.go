package main

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"os/signal"
	"runtime"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

var fndprobeSequenceSelf = netip.MustParseAddr("127.0.0.1")

// fndprobeSequenceServices puts other addresses in place of the public
// services, so that no test reaches the internet.
func fndprobeSequenceServices(t *testing.T, first, others netip.Addr) {
	old, old6 := publicServices, publicServices6
	t.Cleanup(func() { publicServices, publicServices6 = old, old6 })
	publicServices6 = [3]netip.Addr{} // this computer may have IPv6
	publicServices = [3]netip.Addr{first, others, others}
}

func fndprobeSequenceCanPing(t *testing.T) {
	t.Helper()
	if _, err := ping(fndprobeSequenceSelf, plentySize, pingWait); errors.Is(err, errForbidden) {
		t.Skip(err)
	}
}

// fndprobeSequenceLeak runs f many times and fails if files or sockets stay open.
func fndprobeSequenceLeak(t *testing.T, f func()) {
	t.Helper()
	count := func() int {
		files, err := os.ReadDir("/dev/fd")
		if err != nil {
			t.Skip("can't count open files: ", err)
		}
		return len(files)
	}
	f()                                              // whatever is opened once and kept
	defer debug.SetGCPercent(debug.SetGCPercent(-1)) // the collector would close forgotten sockets
	before := count()
	for range 40 {
		f()
	}
	if after := count(); after > before+15 {
		t.Errorf("%d files were open before 40 runs, %d after", before, after)
	}
}

// Everything that can arrive while the finder waits for the answer to its ping.
func TestSequenceArrivals_fndprobe(t *testing.T) {
	const id = 0xA1B2C3D4
	with := func(kind byte, id uint32) []byte {
		return packet(kind, binary.BigEndian.AppendUint32(nil, id)...)
	}
	around := func(kind byte, inner []byte) []byte {
		return packet(kind, append([]byte{0, 0, 0, 0}, inner...)...)
	}
	options := func(b []byte) []byte { // four bytes of options after the header
		b = slices.Insert(slices.Clone(b), 20, 1, 1, 1, 1)
		b[0] = 0x46
		return b
	}
	udp := with(icmpRequest, id)
	udp[9] = 17
	reused := with(icmpReply, id)
	for _, c := range []struct {
		name    string
		b       []byte
		expired bool
		err     error
	}{
		{"late reply to a ping whose id differs only in the first half", with(icmpReply, id^0x00010000), false, errNotForUs},
		{"late router's answer to a ping whose id differs only in the first half", around(icmpExpired, with(icmpRequest, id^0x00010000)), false, errNotForUs},
		{"router suggests another way while our ping goes on", around(5, with(icmpRequest, id)), false, errNotForUs},
		{"router's answer about another program's UDP packet", around(icmpExpired, udp), false, errNotForUs},
		{"router's answer about a reply this computer sent", around(icmpExpired, with(icmpReply, id)), false, errNotForUs},
		{"short packet in the buffer that still holds an earlier reply", reused[:24], false, errNotForUs},
		{"reply with header options", options(with(icmpReply, id)), false, nil},
		{"router's answer with options in both headers", options(around(icmpExpired, options(with(icmpRequest, id)))), true, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			// Twice: networks repeat packets, and reading one must not change it.
			for i := range 2 {
				if expired, err := parse(c.b, id); expired != c.expired || err != c.err {
					t.Errorf("time %d: got %v, %v; want %v, %v", i+1, expired, err, c.expired, c.err)
				}
			}
		})
	}
}

// A second ping must not change the first, whose answer may still be under way.
func TestSequenceRequestsAreSeparate_fndprobe(t *testing.T) {
	first, second := request(1), request(2)
	for i, p := range [][]byte{first, second} {
		back := packet(icmpExpired, append(make([]byte, 4), append(packet(0, 0)[:20], p...)...)...)
		for id := uint32(1); id <= 2; id++ {
			var want error
			if id != uint32(i+1) {
				want = errNotForUs
			}
			if _, err := parse(back, id); err != want {
				t.Errorf("ping %d read as ping %d: %v, want %v", i+1, id, err, want)
			}
		}
	}
}

func TestSequencePing_fndprobe(t *testing.T) {
	fndprobeSequenceCanPing(t)
	good := func(t *testing.T, what string) {
		t.Helper()
		start := time.Now()
		r, err := ping(fndprobeSequenceSelf, plentySize, pingWait)
		if err != nil || r.expired || r.from != fndprobeSequenceSelf || r.rtt <= 0 || r.rtt > time.Since(start)+20*time.Millisecond { // Go's clock moves in steps on Windows
			t.Errorf("%s: %+v, %v", what, r, err)
		}
	}
	t.Run("many at once each get their own answer", func(t *testing.T) {
		var wg sync.WaitGroup
		for range 20 {
			wg.Go(func() { good(t, "one of 20") })
		}
		wg.Wait()
	})
	t.Run("answered pings close their sockets", func(t *testing.T) {
		fndprobeSequenceLeak(t, func() { good(t, "one after another") })
	})
	t.Run("no time left", func(t *testing.T) {
		fndprobeSequenceLeak(t, func() {
			if r, err := ping(fndprobeSequenceSelf, plentySize, 0); err != errNoReply || r != (reply{}) {
				t.Errorf("got %+v, %v; want no reply", r, err)
			}
		})
		good(t, "the next ping")
	})
	t.Run("the system refuses the number of steps", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("Windows keeps only the last byte")
		}
		fndprobeSequenceLeak(t, func() {
			if r, err := ping(fndprobeSequenceSelf, 256, pingWait); err == nil || errors.Is(err, errNoReply) || r != (reply{}) {
				t.Errorf("got %+v, %v; want the system's error", r, err)
			}
		})
		good(t, "the next ping")
	})
	t.Run("interrupted by signals", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("no such signals")
		}
		c := make(chan os.Signal, 1)
		signal.Notify(c, os.Interrupt)
		defer signal.Stop(c)
		self, err := os.FindProcess(os.Getpid())
		if err != nil {
			t.Fatal(err)
		}
		// The last signal is received before Stop, or it would end the tests.
		for range 20 {
			if err := self.Signal(os.Interrupt); err != nil {
				t.Fatal(err)
			}
			good(t, "during a signal")
			<-c
		}
	})
}

func TestSequenceAsk_fndprobe(t *testing.T) {
	listen := func(t *testing.T) (*net.TCPListener, uint16) {
		l, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
		l.SetDeadline(time.Now().Add(5 * time.Second)) // only reached on failure
		return l, uint16(l.Addr().(*net.TCPAddr).Port)
	}
	t.Run("first try leaves the ports alone", func(t *testing.T) {
		fndprobeSequenceCanPing(t)
		l, port := listen(t)
		for i := range 5 {
			if rtt, ok := ask(fndprobeSequenceSelf, false, port); !ok || rtt <= 0 {
				t.Errorf("ask %d: %v, %v", i, rtt, ok)
			}
		}
		// Connections are accepted in order, so the first must be this one.
		own, err := net.Dial("tcp4", l.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer own.Close()
		c, err := l.Accept()
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		if c.RemoteAddr().String() != own.LocalAddr().String() {
			t.Errorf("%s connected before %s", c.RemoteAddr(), own.LocalAddr())
		}
	})
	t.Run("second try connects to each port once and hangs up", func(t *testing.T) {
		a, portA := listen(t)
		b, portB := listen(t)
		if _, ok := ask(fndprobeSequenceSelf, true, portA, portB); !ok {
			t.Error("no answer")
		}
		// The ping may have won. The connections must be tidied up all the same.
		for i, l := range []*net.TCPListener{a, b} {
			c, err := l.Accept()
			if err != nil {
				t.Fatalf("port %d: %v", i, err)
			}
			defer c.Close()
			c.SetDeadline(time.Now().Add(5 * time.Second))
			if n, err := c.Read(make([]byte, 1)); n != 0 || err != io.EOF {
				t.Errorf("port %d: read %d bytes, %v; want it closed with nothing sent", i, n, err)
			}
		}
	})
	t.Run("router not found, then found, then lost", func(t *testing.T) {
		fndprobeSequenceCanPing(t)
		for i, a := range []netip.Addr{{}, fndprobeSequenceSelf, {}} {
			for _, second := range []bool{false, true} {
				if second && a.IsValid() {
					continue // it would try this computer's own services
				}
				rtt, ok := realProber{}.router(a, second)
				if ok != a.IsValid() || !ok && rtt != 0 {
					t.Errorf("%d, second %v: %v, %v", i, second, rtt, ok)
				}
			}
		}
	})
	t.Run("services are asked separately", func(t *testing.T) {
		fndprobeSequenceCanPing(t)
		fndprobeSequenceServices(t, netip.Addr{}, fndprobeSequenceSelf)
		var wg sync.WaitGroup
		for i := range publicServices {
			wg.Go(func() {
				if _, ok := (realProber{}).public(i, false); ok != (i > 0) {
					t.Errorf("service %d answers: %v", i, ok)
				}
			})
		}
		wg.Wait()
	})
}

func TestSequenceSteps_fndprobe(t *testing.T) {
	fndprobeSequenceCanPing(t)
	fndprobeSequenceServices(t, fndprobeSequenceSelf, netip.Addr{})
	t.Run("a failed step doesn't spoil the next", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("Windows keeps only the last byte")
		}
		for i, n := range []int{2, 256, 2} {
			if rtt, ok := (realProber{}).step(n); ok != (n == 2) || ok != (rtt > 0) {
				t.Errorf("try %d, %d steps: %v, %v", i, n, rtt, ok)
			}
		}
	})
	t.Run("the service itself is never the provider", func(t *testing.T) {
		for i := range 2 {
			if n := (realProber{}).findProvider(netip.MustParseAddr("192.168.1.1")); n != 0 {
				t.Errorf("search %d found a provider %d steps away on this computer", i, n)
			}
		}
	})
}

func TestSequenceNetwork_fndprobe(t *testing.T) {
	// Go's own reader of macOS's routes trips over the extra checks of -race.
	if info, ok := debug.ReadBuildInfo(); ok && runtime.GOOS == "darwin" && slices.Contains(info.Settings, debug.BuildSetting{Key: "-race", Value: "true"}) {
		t.Skip("Go can't read macOS's routes with -race; run this without it")
	}
	nowhere := netip.MustParseAddr("::1") // no way there over IPv4
	t.Run("cut off and back", func(t *testing.T) {
		router, _ := defaultRoute()
		fndprobeSequenceServices(t, nowhere, nowhere)
		for i, a := range []netip.Addr{nowhere, fndprobeSequenceSelf, nowhere} {
			publicServices[0] = a
			want := network{offline: true}
			if a == fndprobeSequenceSelf {
				// Traffic stays inside, so it doesn't leave by the router's connection.
				want = network{router: router, vpn: router.IsValid()}
			}
			got := realProber{}.network()
			if got != want {
				t.Errorf("look %d: %+v, want %+v", i, got, want)
			}
		}
	})
	t.Run("looking often leaves nothing open", func(t *testing.T) {
		fndprobeSequenceServices(t, fndprobeSequenceSelf, nowhere)
		fndprobeSequenceLeak(t, func() { realProber{}.network() })
	})
}

// fndprobeSequenceDNS is a name server on a made-up clock. Each connection gets
// the next of its steps, and the last step serves all later ones.
type fndprobeSequenceDNS struct {
	steps []func(c net.Conn, question []byte)
	dial  func(ctx context.Context, n int) error // may fail the nth connection

	mu       sync.Mutex
	networks []string
	names    []string
	open     int
}

type fndprobeSequenceConn struct {
	net.Conn
	once   sync.Once
	closed func()
}

func (c *fndprobeSequenceConn) Close() error {
	c.once.Do(c.closed)
	return c.Conn.Close()
}

func (d *fndprobeSequenceDNS) connect(ctx context.Context, network, _ string) (net.Conn, error) {
	d.mu.Lock()
	n := len(d.networks)
	d.networks = append(d.networks, network)
	d.mu.Unlock()
	if d.dial != nil {
		if err := d.dial(ctx, n); err != nil {
			return nil, err
		}
	}
	ours, theirs := net.Pipe()
	d.mu.Lock()
	d.open++
	d.mu.Unlock()
	go func() {
		defer theirs.Close()
		size := make([]byte, 2)
		if _, err := io.ReadFull(theirs, size); err != nil {
			return
		}
		q := make([]byte, binary.BigEndian.Uint16(size))
		if _, err := io.ReadFull(theirs, q); err != nil {
			return
		}
		var labels []string
		for at := 12; q[at] != 0; at += int(q[at]) + 1 {
			labels = append(labels, string(q[at+1:at+1+int(q[at])]))
		}
		d.mu.Lock()
		d.names = append(d.names, strings.Join(labels, "."))
		d.mu.Unlock()
		d.steps[min(n, len(d.steps)-1)](theirs, q)
	}()
	return &fndprobeSequenceConn{Conn: ours, closed: func() {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.open--
	}}, nil
}

func fndprobeSequenceSend(c net.Conn, b []byte) {
	c.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(b))), b...))
}

// fndprobeSequenceCode answers with a result code and no addresses.
func fndprobeSequenceCode(code byte) func(net.Conn, []byte) {
	return func(c net.Conn, q []byte) {
		q[2], q[3] = q[2]|0x80, 0x80|code
		fndprobeSequenceSend(c, q)
	}
}

// Go sets up its name lookups once per program, which must not happen on a
// made-up clock.
var fndprobeSequenceWarm = sync.OnceFunc(func() {
	lookup(newResolver(func(context.Context, string, string) (net.Conn, error) { return nil, errors.New("none") }))
})

func TestSequenceLookup_fndprobe(t *testing.T) {
	fndprobeSequenceWarm()
	noName, broken := fndprobeSequenceCode(3), fndprobeSequenceCode(2)
	silent := func(c net.Conn, _ []byte) { io.Copy(io.Discard, c) }
	halfway := func(c net.Conn, q []byte) { c.Write([]byte{0, byte(len(q)), q[0], q[1], 0x81}) }
	address := func(c net.Conn, q []byte) { // some providers answer every name with their own page
		end := 12
		for q[end] != 0 {
			end += int(q[end]) + 1
		}
		q = q[:end+5]
		q[2], q[3], q[7], q[11] = q[2]|0x80, 0x80, 1, 0
		fndprobeSequenceSend(c, append(q, 0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 1))
	}
	tooLong := func(c net.Conn, q []byte) {
		q[2] |= 2
		fndprobeSequenceCode(0)(c, q)
	}
	slowly := func(c net.Conn, q []byte) {
		time.Sleep(3 * time.Second)
		noName(c, q)
	}
	type steps = []func(net.Conn, []byte)
	noDial := errors.New("network is unreachable")
	for _, c := range []struct {
		name     string
		steps    steps
		dial     func(context.Context, int) error
		want     bool
		took     time.Duration // at most
		networks string        // if it matters
	}{
		{name: "an address is an answer", steps: steps{address}, want: true, networks: "udp"},
		{name: "a name without addresses is an answer", steps: steps{fndprobeSequenceCode(0)}, want: true},
		{name: "server failure, then an answer", steps: steps{broken, noName}, want: true, networks: "udp udp"},
		{name: "cut off halfway through an answer, then an answer", steps: steps{halfway, noName}, want: true, networks: "udp udp"},
		{name: "too long for one packet, so asks again over TCP", steps: steps{tooLong, noName}, want: true, networks: "udp tcp"},
		{name: "slow answer still counts", steps: steps{slowly}, want: true, took: 3 * time.Second},
		{name: "silence ends in time", steps: steps{silent}, took: slowWait},
		{name: "can't connect at first", steps: steps{noName}, want: true, networks: "udp udp",
			dial: func(_ context.Context, n int) error {
				if n == 0 {
					return noDial
				}
				return nil
			}},
		{name: "can never connect", steps: steps{noName}, dial: func(context.Context, int) error { return noDial }},
		{name: "connecting hangs until it is cancelled", steps: steps{noName}, took: slowWait,
			dial: func(ctx context.Context, _ int) error { <-ctx.Done(); return ctx.Err() }},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				d := &fndprobeSequenceDNS{steps: c.steps, dial: c.dial}
				start := time.Now()
				got := lookup(newResolver(d.connect))
				if took := time.Since(start); got != c.want || took > c.took {
					t.Errorf("%v after %s; want %v within %s", got, took, c.want, c.took)
				}
				time.Sleep(time.Minute) // a try under way may finish after the lookup gave up
				d.mu.Lock()
				defer d.mu.Unlock()
				if got := strings.Join(d.networks, " "); c.networks != "" && got != c.networks {
					t.Errorf("connected over %q, want %q", got, c.networks)
				}
				if d.open != 0 {
					t.Errorf("%d connections left open", d.open)
				}
			})
		})
	}

	t.Run("no result is remembered", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			d := &fndprobeSequenceDNS{}
			r := newResolver(d.connect)
			for i, works := range []bool{true, false, true, true, false} {
				d.steps = steps{broken}
				if works {
					d.steps = steps{noName}
				}
				if got := lookup(r); got != works {
					t.Errorf("lookup %d: %v, want %v", i, got, works)
				}
			}
		})
	})
	t.Run("each lookup asks for a new name, also at once", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			d := &fndprobeSequenceDNS{steps: steps{slowly}}
			r := newResolver(d.connect)
			var wg sync.WaitGroup
			for range 4 {
				wg.Go(func() {
					if !lookup(r) {
						t.Error("lookup failed")
					}
				})
			}
			wg.Wait()
			slices.Sort(d.names)
			if len(d.names) != 4 || len(slices.Compact(slices.Clone(d.names))) != 4 {
				t.Errorf("4 lookups asked for %q, want 4 names", d.names)
			}
			for _, n := range d.names {
				if !strings.HasPrefix(n, "finder-") || !strings.HasSuffix(n, ".example.com") {
					t.Errorf("asked for %q, which may belong to someone", n)
				}
			}
		})
	})
}

func fndprobeSequenceUDP(t *testing.T) *net.UDPConn {
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func TestSequenceUDP_fndprobe(t *testing.T) {
	server := fndprobeSequenceUDP(t)
	go func() {
		b := make([]byte, 1500)
		for {
			n, from, err := server.ReadFromUDP(b)
			if err != nil {
				return
			}
			b[2], b[3] = b[2]|0x80, 0x82 // a late answer to some earlier question: "I failed"
			b[0]++
			server.WriteToUDP(b[:n], from)
			b[0]--
			b[3] = 0x83
			server.WriteToUDP(b[:n], from)
		}
	}()
	connect := func() (*net.UDPConn, error) {
		return net.DialUDP("udp4", nil, server.LocalAddr().(*net.UDPAddr))
	}
	t.Run("a late answer to another question is passed over", func(t *testing.T) {
		var dials atomic.Int32
		if !lookup(newResolver(func(context.Context, string, string) (net.Conn, error) {
			dials.Add(1)
			return connect()
		})) || dials.Load() != 1 {
			t.Errorf("failed, or took %d connections instead of 1", dials.Load())
		}
	})
	t.Run("a failed connection isn't wrapped as if it worked", func(t *testing.T) {
		failure := errors.New("no route")
		r := newResolver(func(context.Context, string, string) (net.Conn, error) {
			var none *net.UDPConn
			return none, failure
		})
		if _, err := r.Dial(t.Context(), "udp", "192.0.2.1:53"); err != failure {
			t.Errorf("got %v, want %v", err, failure)
		}
		if lookup(r) {
			t.Error("a lookup worked without a connection")
		}
	})
	t.Run("a deadline that has passed stays passed, until a new one", func(t *testing.T) {
		quiet := fndprobeSequenceUDP(t)
		c, err := newResolver(func(context.Context, string, string) (net.Conn, error) {
			return net.DialUDP("udp4", nil, quiet.LocalAddr().(*net.UDPAddr))
		}).Dial(t.Context(), "udp", "")
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		c.SetDeadline(time.Now().Add(-time.Second))
		start := time.Now()
		if _, err := c.Read(make([]byte, 1)); !errors.Is(err, os.ErrDeadlineExceeded) || time.Since(start) > serverWait/2 {
			t.Errorf("read ended after %s with %v", time.Since(start), err)
		}
		c.SetDeadline(time.Now().Add(time.Hour))
		if _, err := quiet.WriteTo([]byte("x"), c.LocalAddr()); err != nil {
			t.Fatal(err)
		}
		b := make([]byte, 8)
		if n, err := c.Read(b); err != nil || string(b[:n]) != "x" {
			t.Errorf("after a new deadline: %q, %v", b[:n], err)
		}
	})
}

func TestSequenceSite_fndprobe(t *testing.T) {
	hangUp := func(w http.ResponseWriter, promise string) {
		c, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		io.WriteString(c, promise)
		c.Close()
	}
	var visits atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/drop", func(w http.ResponseWriter, _ *http.Request) { hangUp(w, "") })
	mux.HandleFunc("/drop-in-headers", func(w http.ResponseWriter, _ *http.Request) { hangUp(w, "HTTP/1.1 200 OK\r\nContent-Le") })
	mux.HandleFunc("/drop-in-body", func(w http.ResponseWriter, _ *http.Request) {
		hangUp(w, "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nhalf")
	})
	mux.HandleFunc("/down", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) })
	mux.HandleFunc("/up", func(http.ResponseWriter, *http.Request) {})
	mux.HandleFunc("/to-down", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/down", 302) })
	mux.HandleFunc("/loop", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/loop", 302) })
	mux.HandleFunc("/restarting", func(w http.ResponseWriter, _ *http.Request) {
		switch visits.Add(1) {
		case 2:
			hangUp(w, "")
		case 3:
			w.WriteHeader(502)
		}
	})
	left := make(chan struct{})
	mux.HandleFunc("/endless", func(w http.ResponseWriter, r *http.Request) {
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(left)
	})
	s := httptest.NewServer(mux)
	defer s.Close()

	for _, c := range []struct {
		name, path string
		want       bool
	}{
		{"hangs up without a word", "/drop", false},
		{"hangs up in the headers", "/drop-in-headers", false},
		{"hangs up in the page, after answering", "/drop-in-body", true},
		{"sends on to a page that is down", "/to-down", false},
		{"sends on in circles", "/loop", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := (realProber{s.URL + c.path}).site(); got != c.want {
				t.Errorf("%s answers: %v, want %v", c.path, got, c.want)
			}
		})
	}
	t.Run("up, crashing, starting, up", func(t *testing.T) {
		for i, want := range []bool{true, false, false, true} {
			if got := (realProber{s.URL + "/restarting"}).site(); got != want {
				t.Errorf("visit %d: %v, want %v", i+1, got, want)
			}
		}
	})
	t.Run("every visit makes a new connection and leaves none open", func(t *testing.T) {
		// An old connection could still work while nobody new gets in.
		var opened atomic.Int32
		closed := make(chan struct{}, 10)
		s := httptest.NewUnstartedServer(mux)
		s.Config.ConnState = func(_ net.Conn, state http.ConnState) {
			switch state {
			case http.StateNew:
				opened.Add(1)
			case http.StateClosed:
				closed <- struct{}{}
			}
		}
		s.Start()
		defer s.Close()
		for i := range 3 {
			if !(realProber{s.URL + "/up"}).site() {
				t.Errorf("visit %d failed", i)
			}
			select {
			case <-closed:
			case <-time.After(slowWait / 2): // only reached on failure
				t.Fatalf("visit %d left its connection open", i)
			}
		}
		if n := opened.Load(); n != 3 {
			t.Errorf("3 visits made %d connections", n)
		}
	})
	t.Run("doesn't wait for an endless page, and leaves", func(t *testing.T) {
		if !(realProber{s.URL + "/endless"}).site() {
			t.Error("the site answered, but counts as down")
		}
		select {
		case <-left:
		case <-time.After(slowWait / 2): // only reached on failure
			t.Error("the connection stayed open")
		}
	})
	t.Run("nobody listens any more", func(t *testing.T) {
		gone := httptest.NewServer(mux)
		if !(realProber{gone.URL + "/up"}).site() {
			t.Error("down before it was stopped")
		}
		gone.Close()
		if (realProber{gone.URL + "/up"}).site() {
			t.Error("up after it was stopped")
		}
	})
}
