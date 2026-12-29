package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"net"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

const toolsnetHostileEnv = "TOOLSNET_HOSTILE_THROTTLE"

func toolsnetHostileEnviron() []string {
	// By default the race detector waits a second before it exits.
	return append(os.Environ(), toolsnetHostileEnv+"=1", "GORACE=atexit_sleep_ms=0")
}

// The test program doubles as the real command, so that main itself is tested.
// It ends when its parent closes its input, even if the parent crashed.
func init() {
	if os.Getenv(toolsnetHostileEnv) == "" {
		return
	}
	go func() {
		io.Copy(io.Discard, os.Stdin)
		os.Exit(0)
	}()
	main()
}

// toolsnetHostileConn is a connection made of plain functions.
type toolsnetHostileConn struct {
	net.Conn
	read  func([]byte) (int, error)
	write func([]byte) (int, error)
	shut  func()
}

func (c toolsnetHostileConn) Read(b []byte) (int, error)  { return c.read(b) }
func (c toolsnetHostileConn) Write(b []byte) (int, error) { return c.write(b) }
func (c toolsnetHostileConn) Close() error {
	if c.shut != nil {
		c.shut()
	}
	return nil
}

// toolsnetHostileSink keeps what arrived, and when.
type toolsnetHostileSink struct {
	data  []byte
	sizes []int
	times []time.Time
}

func (s *toolsnetHostileSink) conn() toolsnetHostileConn {
	return toolsnetHostileConn{write: func(b []byte) (int, error) {
		s.data = append(s.data, b...)
		s.sizes = append(s.sizes, len(b))
		s.times = append(s.times, time.Now())
		return len(b), nil
	}}
}

func toolsnetHostileBytes(r *rand.Rand, n int) []byte {
	b := make([]byte, 0, n+8)
	for len(b) < n {
		b = binary.LittleEndian.AppendUint64(b, r.Uint64())
	}
	return b[:n]
}

func toolsnetHostileNear(got, want, within time.Duration) bool {
	return (got - want).Abs() <= within
}

func TestHostile_toolsnetHostileChunkSize(t *testing.T) {
	for _, c := range []struct {
		name string
		rate float64
		want int
	}{
		{"zero rate still reads a packet", 0, 1460},
		{"negative rate never makes a negative buffer", -12.5e6, 1460},
		{"terabit rate stays at 16 KB", 1e12, 16384},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := (&limiter{rate: c.rate}).chunkSize(); got != c.want {
				t.Errorf("chunkSize at %g bytes/s = %d, want %d", c.rate, got, c.want)
			}
		})
	}
	t.Run("is 1 ms of data at any rate between the limits", func(t *testing.T) {
		r := rand.New(rand.NewPCG(1, 1))
		for range 2000 {
			rate := 1.46e6 + r.Float64()*(16.384e6-1.46e6)
			if got := (&limiter{rate: rate}).chunkSize(); math.Abs(float64(got)-rate/1000) > 1 {
				t.Fatalf("chunkSize at %f bytes/s = %d, want about %f", rate, got, rate/1000)
			}
		}
	})
}

func TestHostile_toolsnetHostileReserve(t *testing.T) {
	bubble := func(name string, f func(t *testing.T)) {
		t.Run(name, func(t *testing.T) { synctest.Test(t, f) })
	}
	bubble("zero bytes take no time on the link", func(t *testing.T) {
		l := &limiter{rate: 1000}
		first := l.reserve(1000)
		for i := range 100 {
			if got := l.reserve(0); !got.Equal(first) {
				t.Fatalf("empty reservation %d moved the link by %v", i, got.Sub(first))
			}
		}
	})
	bubble("any split of the same bytes finishes together", func(t *testing.T) {
		for seed := range uint64(80) {
			r := rand.New(rand.NewPCG(seed, 2))
			rate := math.Pow(10, 3+r.Float64()*6)
			whole, split := &limiter{rate: rate}, &limiter{rate: rate}
			total, parts := 0, 1+r.IntN(300)
			var got time.Time
			for range parts {
				n := 1 + r.IntN(16<<10)
				total += n
				got = split.reserve(n)
			}
			if want := whole.reserve(total); !toolsnetHostileNear(got.Sub(want), 0, time.Microsecond) {
				t.Fatalf("seed %d: %d bytes in %d parts finish %v off", seed, total, parts, got.Sub(want))
			}
		}
	})
	bubble("a random pattern of gaps never saves up more than 5 ms", func(t *testing.T) {
		const rate = 1e6
		for seed := range uint64(50) {
			r := rand.New(rand.NewPCG(seed, 3))
			l := &limiter{rate: rate}
			// The model: the link starts on a packet when the last is done, or up to 5 ms ago.
			free := time.Now().Add(-time.Hour)
			for i := range 100 {
				time.Sleep(time.Duration(r.IntN(20_000)) * time.Microsecond)
				n := r.IntN(20_000)
				if floor := time.Now().Add(-5 * time.Millisecond); free.Before(floor) {
					free = floor
				}
				free = free.Add(time.Duration(n) * time.Microsecond) // 1 byte/µs
				got := l.reserve(n)
				if !toolsnetHostileNear(got.Sub(free), 0, time.Microsecond) {
					t.Fatalf("seed %d, packet %d of %d bytes: off by %v", seed, i, n, got.Sub(free))
				}
			}
		}
	})
	bubble("many connections at once each get their own slot", func(t *testing.T) {
		l := &limiter{rate: 1e6}
		start := time.Now()
		var mu sync.Mutex
		var wg sync.WaitGroup
		seen := map[time.Duration]int{}
		for range 40 {
			wg.Go(func() {
				for range 50 {
					at := l.reserve(1000).Sub(start)
					mu.Lock()
					seen[at.Round(time.Microsecond)]++
					mu.Unlock()
				}
			})
		}
		wg.Wait()
		for i := 1; i <= 2000; i++ {
			at := time.Duration(i)*time.Millisecond - 5*time.Millisecond
			if seen[at] != 1 {
				t.Fatalf("slot %d, ending at %v, was given out %d times, want once", i, at, seen[at])
			}
		}
	})
}

func TestHostile_toolsnetHostileRough(t *testing.T) {
	bubble := func(name string, f func(t *testing.T)) {
		t.Run(name, func(t *testing.T) { synctest.Test(t, f) })
	}
	// Fake time starts on an even second, which is when an outage begins.
	bubble("nothing crosses during an outage, whenever it is sent", func(t *testing.T) {
		r := rand.New(rand.NewPCG(4, 4))
		l := &limiter{rate: 1e9, rough: true}
		hit := 0
		for i := range 5000 {
			time.Sleep(time.Duration(r.IntN(40_000)) * time.Microsecond)
			now := time.Duration(time.Now().UnixNano()) % (2 * time.Second)
			at := time.Duration(l.reserve(1).UnixNano()) % (2 * time.Second)
			if at < 300*time.Millisecond {
				t.Fatalf("byte %d, sent %v into the cycle, crossed at %v, inside the outage", i, now, at)
			}
			if now > 5*time.Millisecond && now < 300*time.Millisecond {
				hit++
			}
		}
		if hit < 100 {
			t.Fatalf("only %d bytes were sent during outages, too few to test them", hit)
		}
	})
	bubble("the rate stays within 50% either way and reaches both ends", func(t *testing.T) {
		const rate, n = 1e6, 1000
		l := &limiter{rate: rate, rough: true}
		low, high := math.Inf(1), 0.0
		last := l.reserve(n)
		for i := range 8_000 {
			next := l.reserve(n)
			took := next.Sub(last)
			last = next
			if took > 100*time.Millisecond {
				continue // an outage
			}
			got := n / took.Seconds() / rate
			if got < 0.499 || got > 1.501 {
				t.Fatalf("packet %d crossed at %.3f of the rate, want 0.5 to 1.5", i, got)
			}
			low, high = min(low, got), max(high, got)
		}
		if low > 0.51 || high < 1.49 {
			t.Errorf("the rate swung from %.3f to %.3f, want 0.5 to 1.5", low, high)
		}
	})
	bubble("every cycle carries the same, about 80% of a steady link", func(t *testing.T) {
		const rate, n = 1e6, 400
		l := &limiter{rate: rate, rough: true}
		cycles := map[int64]float64{}
		first := time.Now().UnixNano() / int64(2*time.Second)
		for {
			c := l.reserve(n).UnixNano()/int64(2*time.Second) - first
			if c == 5 {
				break
			}
			cycles[c] += n
		}
		// The integral of 1 + sin(2πt)/2 from 0.3 s, when the outage ends, to 2 s.
		want := rate * (1.7 + 0.5*(math.Cos(0.6*math.Pi)-1)/(2*math.Pi))
		for c := range int64(5) {
			if got := cycles[c]; math.Abs(got-want) > want/100 {
				t.Errorf("cycle %d carried %.0f bytes, want %.0f", c, got, want)
			}
		}
	})
}

func TestHostile_toolsnetHostilePipe(t *testing.T) {
	bubble := func(name string, f func(t *testing.T)) {
		t.Run(name, func(t *testing.T) { synctest.Test(t, f) })
	}
	reset := errors.New("connection reset by peer")

	bubble("bytes that come with the error still arrive", func(t *testing.T) {
		var sink toolsnetHostileSink
		src := toolsnetHostileConn{read: func(b []byte) (int, error) { return copy(b, "last words"), reset }}
		pipe(sink.conn(), src, &limiter{rate: 1e6}, 0, 0)
		if string(sink.data) != "last words" {
			t.Errorf("arrived: %q, want %q", sink.data, "last words")
		}
	})
	bubble("empty reads are neither an end nor a packet", func(t *testing.T) {
		var sink toolsnetHostileSink
		reads := 0
		src := toolsnetHostileConn{read: func(b []byte) (int, error) {
			reads++
			switch {
			case reads > 200:
				return 0, io.EOF
			case reads%50 == 0:
				return copy(b, "x"), nil
			}
			return 0, nil
		}}
		pipe(sink.conn(), src, &limiter{rate: 1e6}, 0, 0)
		if fmt.Sprint(sink.sizes) != "[1 1 1 1]" {
			t.Errorf("packet sizes = %v, want [1 1 1 1]", sink.sizes)
		}
	})
	bubble("a dead receiver closes a sender that has gone quiet", func(t *testing.T) {
		closed := make(chan struct{})
		sent, writes := false, 0
		src := toolsnetHostileConn{
			read: func(b []byte) (int, error) {
				if !sent {
					sent = true
					return copy(b, "hello"), nil
				}
				<-closed // a real Read also blocks until Close
				return 0, net.ErrClosed
			},
			shut: func() { close(closed) },
		}
		dst := toolsnetHostileConn{write: func([]byte) (int, error) { writes++; return 0, reset }}
		pipe(dst, src, &limiter{rate: 1e6}, 0, 0) // a hang here is reported as a deadlock
		if writes != 1 {
			t.Errorf("wrote %d times, want 1", writes)
		}
	})
	bubble("packets already queued for a dead receiver are dropped at once", func(t *testing.T) {
		start := time.Now()
		writes, left := 0, 500
		src := toolsnetHostileConn{read: func(b []byte) (int, error) {
			if left == 0 {
				return 0, io.EOF
			}
			left--
			return 1000, nil
		}}
		dst := toolsnetHostileConn{write: func([]byte) (int, error) { writes++; return 0, reset }}
		pipe(dst, src, &limiter{rate: 1e6}, 10*time.Second, time.Hour)
		if writes != 1 {
			t.Errorf("wrote %d times to a dead receiver, want 1", writes)
		}
		if got := time.Since(start); got != 10*time.Second {
			t.Errorf("gave up after %v, want 10s, when the first write failed", got)
		}
	})
	bubble("a flood of tiny packets cannot fill the memory", func(t *testing.T) {
		const total = 9_000
		var sink toolsnetHostileSink
		var reads atomic.Int64
		src := toolsnetHostileConn{read: func(b []byte) (int, error) {
			if reads.Load() == total {
				return 0, io.EOF
			}
			b[0] = byte((reads.Add(1) - 1) % 251)
			return 1, nil
		}}
		done := make(chan struct{})
		go func() {
			pipe(sink.conn(), src, &limiter{rate: 1e9}, time.Hour, 0)
			close(done)
		}()
		time.Sleep(time.Minute)
		// The queue's 8192, one in the writer's hand, one in the reader's.
		if held := reads.Load(); held > 8194 {
			t.Errorf("held %d packets for a receiver an hour away, want at most 8194", held)
		}
		<-done
		if len(sink.data) != total {
			t.Fatalf("%d of %d packets arrived", len(sink.data), total)
		}
		for i, b := range sink.data {
			if b != byte(i%251) {
				t.Fatalf("packet %d is %d, want %d: out of order", i, b, i%251)
			}
		}
	})
	bubble("a stuck receiver does not hold up the others", func(t *testing.T) {
		l := &limiter{rate: 1e6}
		start := time.Now()
		free := make(chan struct{})
		one := func() func([]byte) (int, error) {
			sent := false
			return func(b []byte) (int, error) {
				if sent {
					return 0, io.EOF
				}
				sent = true
				return 1000, nil
			}
		}
		var stuck, others sync.WaitGroup
		stuck.Go(func() {
			dst := toolsnetHostileConn{write: func(b []byte) (int, error) { <-free; return len(b), nil }}
			pipe(dst, toolsnetHostileConn{read: one()}, l, 0, 0)
		})
		synctest.Wait()
		for range 10 {
			others.Go(func() {
				var sink toolsnetHostileSink
				pipe(sink.conn(), toolsnetHostileConn{read: one()}, l, 0, 0)
			})
		}
		others.Wait()
		// 11 packets of 1 ms each, less the 5 ms of catch-up.
		if got := time.Since(start); got != 6*time.Millisecond {
			t.Errorf("the others took %v, want 6ms", got)
		}
		close(free)
		stuck.Wait()
	})
	bubble("a negative round trip delivers at once, not in the past", func(t *testing.T) {
		var sink toolsnetHostileSink
		start := time.Now()
		left := 20
		src := toolsnetHostileConn{read: func(b []byte) (int, error) {
			if left == 0 {
				return 0, io.EOF
			}
			left--
			return 1000, nil
		}}
		pipe(sink.conn(), src, &limiter{rate: 1e6}, -time.Hour, 0)
		if len(sink.times) != 20 {
			t.Fatalf("%d of 20 packets arrived", len(sink.times))
		}
		if got := sink.times[19].Sub(start); got != 15*time.Millisecond {
			t.Errorf("20 ms of data arrived after %v, want 15ms: the limit still holds", got)
		}
	})
	bubble("any mix of read sizes arrives whole, in order and on time", func(t *testing.T) {
		for seed := range uint64(20) {
			r := rand.New(rand.NewPCG(seed, 5))
			rate := math.Pow(10, 4+r.Float64()*4)
			delay := time.Duration(r.IntN(300)) * time.Millisecond
			bloat := time.Duration(r.IntN(3)) * time.Second
			sent := toolsnetHostileBytes(r, 50_000+r.IntN(50_000))
			rest := sent
			src := toolsnetHostileConn{read: func(b []byte) (int, error) {
				if len(rest) == 0 {
					return 0, io.EOF
				}
				n := copy(b[:1+r.IntN(len(b))], rest)
				rest = rest[n:]
				return n, nil
			}}
			var sink toolsnetHostileSink
			start := time.Now()
			pipe(sink.conn(), src, &limiter{rate: rate}, delay, bloat)
			if !bytes.Equal(sink.data, sent) {
				t.Fatalf("seed %d: %d bytes arrived damaged as %d", seed, len(sent), len(sink.data))
			}
			want := max(0, time.Duration(float64(len(sent))/rate*1e9)-5*time.Millisecond) + delay
			got := sink.times[len(sink.times)-1].Sub(start)
			if !toolsnetHostileNear(got, want, 100*time.Microsecond) {
				t.Fatalf("seed %d: %d bytes at %.0f bytes/s, delay %v, bloat %v took %v, want %v",
					seed, len(sent), rate, delay, bloat, got, want)
			}
		}
	})
	bubble("a rough link delays data but never harms it", func(t *testing.T) {
		for seed := range uint64(2) {
			r := rand.New(rand.NewPCG(seed, 6))
			sent := toolsnetHostileBytes(r, 2<<20)
			rest := bytes.NewReader(sent)
			var sink toolsnetHostileSink
			start := time.Now()
			pipe(sink.conn(), toolsnetHostileConn{read: rest.Read}, &limiter{rate: 1e7, rough: true}, 0, 0)
			if !bytes.Equal(sink.data, sent) {
				t.Fatalf("seed %d: %d bytes arrived damaged as %d", seed, len(sent), len(sink.data))
			}
			// 2 MB at 150% of the rate, less the 5 ms of catch-up.
			if got, least := time.Since(start), 134*time.Millisecond; got < least {
				t.Fatalf("seed %d: 2 MB crossed in %v, want at least %v", seed, got, least)
			}
		}
	})
}

// toolsnetHostileRun runs the command until it exits by itself. If it starts
// serving instead, it is told to stop, and the exit code is 0.
func toolsnetHostileRun(t *testing.T, args ...string) (code int, output string) {
	t.Helper()
	cmd := exec.Command(os.Args[0], args...)
	cmd.Env = toolsnetHostileEnviron()
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	for lines := bufio.NewScanner(stderr); lines.Scan(); {
		out.WriteString(lines.Text() + "\n")
		if strings.Contains(lines.Text(), "->") {
			stdin.Close()
		}
	}
	cmd.Wait()
	return cmd.ProcessState.ExitCode(), out.String()
}

type toolsnetHostileLog struct {
	mu   sync.Mutex
	text strings.Builder
	more chan struct{}
}

func (l *toolsnetHostileLog) Write(b []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	select {
	case l.more <- struct{}{}:
	default:
	}
	return l.text.Write(b)
}

func (l *toolsnetHostileLog) wait(t *testing.T, want string) bool {
	t.Helper()
	limit := time.After(10 * time.Second)
	for {
		l.mu.Lock()
		text := l.text.String()
		l.mu.Unlock()
		if strings.Contains(text, want) {
			return true
		}
		if strings.Contains(text, "address already in use") {
			return false
		}
		select {
		case <-l.more:
		case <-limit:
			t.Fatalf("the log never said %q:\n%s", want, text)
		}
	}
}

// toolsnetHostileStart runs the command until the test ends.
func toolsnetHostileStart(t *testing.T, target string, args ...string) (addr string, log *toolsnetHostileLog) {
	t.Helper()
	for range 5 {
		ln := toolsnetHostileListen(t, "127.0.0.1:0")
		addr = ln.Addr().String()
		ln.Close()
		log = &toolsnetHostileLog{more: make(chan struct{}, 1)}
		cmd := exec.Command(os.Args[0], append([]string{"-listen=" + addr, "-target=" + target}, args...)...)
		cmd.Env = toolsnetHostileEnviron()
		cmd.Stderr = log
		stdin, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { stdin.Close(); cmd.Wait() })
		if log.wait(t, addr+" -> "+target) {
			return addr, log
		}
	}
	t.Fatal("found no free port")
	return
}

func toolsnetHostileListen(t *testing.T, addr string) *net.TCPListener {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	return ln.(*net.TCPListener)
}

func toolsnetHostileDial(t *testing.T, addr string) *net.TCPConn {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(10 * time.Second))
	return c.(*net.TCPConn)
}

func toolsnetHostileAccept(t *testing.T, ln *net.TCPListener) *net.TCPConn {
	t.Helper()
	ln.SetDeadline(time.Now().Add(10 * time.Second))
	c, err := ln.AcceptTCP()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(10 * time.Second))
	return c
}

func TestHostile_toolsnetHostileFlags(t *testing.T) {
	busy := toolsnetHostileListen(t, "127.0.0.1:0").Addr().String()
	for _, c := range []struct {
		name string
		args []string
		code int
		want string
	}{
		{"a speed with a unit", []string{"-down=100Mbps"}, 2, `invalid value "100Mbps" for flag -down: parse error`},
		{"a round trip without a unit", []string{"-rtt=20"}, 2, `invalid value "20" for flag -rtt: parse error`},
		{"an address in use", []string{"-listen=" + busy}, 1, "listen tcp " + busy + ": bind: address already in use"},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			code, out := toolsnetHostileRun(t, append([]string{"-listen=127.0.0.1:0"}, c.args...)...)
			if code != c.code || !strings.Contains(out, c.want) {
				t.Errorf("%q: exit code %d, want %d with %q; it said:\n%s", c.args, code, c.code, c.want, out)
			}
			// accuracy.mjs takes an arrow to mean that the link is up.
			if strings.Contains(out, "->") {
				t.Errorf("%q: said it was ready:\n%s", c.args, out)
			}
		})
	}
}

func TestHostile_toolsnetHostileImpossibleSpeed(t *testing.T) {
	for _, speed := range []string{"-down=-5", "-up=-5", "-down=0", "-down=NaN"} {
		if code, out := toolsnetHostileRun(t, "-listen=127.0.0.1:0", speed); code == 0 {
			t.Errorf("%s was accepted:\n%s", speed, out)
		}
	}
}

func TestHostile_toolsnetHostileProxy(t *testing.T) {
	t.Parallel()
	ln := toolsnetHostileListen(t, "127.0.0.1:0")
	addr, log := toolsnetHostileStart(t, ln.Addr().String(), "-down=20000", "-up=20000", "-rtt=0")

	// working checks that the next visitor is served.
	working := func(t *testing.T, ln *net.TCPListener) {
		t.Helper()
		c := toolsnetHostileDial(t, addr)
		if _, err := c.Write([]byte("ping")); err != nil {
			t.Fatal(err)
		}
		s := toolsnetHostileAccept(t, ln)
		b := make([]byte, 4)
		if _, err := io.ReadFull(s, b); err != nil || string(b) != "ping" {
			t.Fatalf("the next connection got %q, %v, want %q", b, err, "ping")
		}
		c.Close()
		s.Close()
	}

	t.Run("an answer sent after the visitor stops sending arrives", func(t *testing.T) {
		c := toolsnetHostileDial(t, addr)
		s := toolsnetHostileAccept(t, ln)
		c.Write([]byte("question"))
		c.CloseWrite()
		if got, err := io.ReadAll(s); err != nil || string(got) != "question" {
			t.Fatalf("the server got %q, %v", got, err)
		}
		s.Write([]byte("answer"))
		s.Close()
		if got, err := io.ReadAll(c); err != nil || string(got) != "answer" {
			t.Errorf("the visitor got %q, %v, want %q", got, err, "answer")
		}
	})
	t.Run("random bytes cross both ways at once unharmed", func(t *testing.T) {
		r := rand.New(rand.NewPCG(7, 7))
		up, down := toolsnetHostileBytes(r, 700_001), toolsnetHostileBytes(r, 900_001)
		c := toolsnetHostileDial(t, addr)
		s := toolsnetHostileAccept(t, ln)
		var wg sync.WaitGroup
		wg.Go(func() { c.Write(up); c.CloseWrite() })
		wg.Go(func() { s.Write(down); s.CloseWrite() })
		var gotUp []byte
		wg.Go(func() { gotUp, _ = io.ReadAll(s) })
		gotDown, _ := io.ReadAll(c)
		wg.Wait()
		if !bytes.Equal(gotUp, up) {
			t.Errorf("the upload's %d bytes arrived damaged as %d", len(up), len(gotUp))
		}
		if !bytes.Equal(gotDown, down) {
			t.Errorf("the download's %d bytes arrived damaged as %d", len(down), len(gotDown))
		}
	})
	t.Run("a visitor who vanishes mid-download frees the server", func(t *testing.T) {
		c := toolsnetHostileDial(t, addr)
		s := toolsnetHostileAccept(t, ln)
		s.Write(make([]byte, 1000))
		if _, err := io.ReadFull(c, make([]byte, 1000)); err != nil {
			t.Fatal(err)
		}
		c.SetLinger(0) // reset, not a polite end
		c.Close()
		var err error
		for b := make([]byte, 64<<10); err == nil; {
			_, err = s.Write(b)
		}
		if errors.Is(err, os.ErrDeadlineExceeded) {
			t.Error("the server was still sending 10 s after the visitor left")
		}
		working(t, ln)
	})
	t.Run("a server that hangs up at once ends the visitor's connection", func(t *testing.T) {
		c := toolsnetHostileDial(t, addr)
		toolsnetHostileAccept(t, ln).Close()
		if got, err := io.ReadAll(c); err != nil || len(got) != 0 {
			t.Errorf("the visitor got %q, %v, want a clean, empty end", got, err)
		}
	})
	t.Run("silent connections do not block the next one", func(t *testing.T) {
		for range 40 {
			toolsnetHostileDial(t, addr)
			toolsnetHostileAccept(t, ln)
		}
		working(t, ln)
	})
	t.Run("a server that is down refuses visitors until it is back", func(t *testing.T) {
		target := ln.Addr().String()
		ln.Close()
		c := toolsnetHostileDial(t, addr)
		if got, err := io.ReadAll(c); errors.Is(err, os.ErrDeadlineExceeded) || len(got) != 0 {
			t.Errorf("the visitor got %q, %v, want an empty end", got, err)
		}
		log.wait(t, "dial tcp "+target+": connect: connection refused")
		working(t, toolsnetHostileListen(t, target))
	})
}

func TestHostile_toolsnetHostileBadTarget(t *testing.T) {
	t.Parallel()
	addr, log := toolsnetHostileStart(t, "no-port")
	for i := range 2 { // the second shows that the first did not end the program
		c := toolsnetHostileDial(t, addr)
		if got, err := io.ReadAll(c); err != nil || len(got) != 0 {
			t.Errorf("visitor %d got %q, %v, want a clean, empty end", i, got, err)
		}
	}
	log.wait(t, "dial tcp: address no-port: missing port in address")
}
