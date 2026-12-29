package main

import (
	"bufio"
	"bytes"
	"errors"
	"flag"
	"io"
	"net"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// With this variable set, the test binary runs the program itself, so that
// flags, logging and exit codes are the real ones.
const toolsnetRulesEnv = "TOOLSNETRULES_ARGS"

func init() {
	args, ok := os.LookupEnv(toolsnetRulesEnv)
	if !ok {
		return
	}
	go func() { // never outlive the test
		io.Copy(io.Discard, os.Stdin)
		os.Exit(3)
	}()
	os.Args = append([]string{"throttle"}, strings.Split(args, "\n")...)
	flag.CommandLine = flag.NewFlagSet(os.Args[0], flag.ExitOnError)
	main()
	os.Exit(0)
}

func toolsnetRulesCommand(t *testing.T, args ...string) *exec.Cmd {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe)
	// Without the second one, a -race build waits a second before it exits.
	cmd.Env = append(os.Environ(), toolsnetRulesEnv+"="+strings.Join(args, "\n"), "GORACE=atexit_sleep_ms=0")
	if _, err := cmd.StdinPipe(); err != nil {
		t.Fatal(err)
	}
	return cmd
}

// toolsnetRulesExit runs the program until it stops by itself.
func toolsnetRulesExit(t *testing.T, args ...string) (output string, code int) {
	t.Helper()
	cmd := toolsnetRulesCommand(t, args...)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	stuck := time.AfterFunc(20*time.Second, func() { cmd.Process.Kill() })
	defer stuck.Stop()
	cmd.Wait()
	return out.String(), cmd.ProcessState.ExitCode()
}

// toolsnetRulesStart runs the proxy on a free port, and returns its address and
// the line it logs once it is ready.
func toolsnetRulesStart(t *testing.T, target string, args ...string) (addr, ready string) {
	t.Helper()
	var line string
	for range 5 { // another program may take the port first
		addr = toolsnetRulesFreeAddr(t)
		cmd := toolsnetRulesCommand(t, append([]string{"-listen=" + addr, "-target=" + target}, args...)...)
		stderr, err := cmd.StderrPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		r := bufio.NewReader(stderr)
		line, _ = r.ReadString('\n')
		if strings.Contains(line, "->") {
			drained := make(chan struct{})
			go func() { io.Copy(io.Discard, r); close(drained) }()
			t.Cleanup(func() { cmd.Process.Kill(); <-drained; cmd.Wait() })
			return addr, strings.TrimSuffix(line, "\n")
		}
		cmd.Process.Kill()
		cmd.Wait()
	}
	t.Fatalf("the proxy did not start with %q: %s", args, line)
	return
}

// toolsnetRulesFreeAddr is a loopback address that nothing listens on.
func toolsnetRulesFreeAddr(t *testing.T) string {
	t.Helper()
	ln := toolsnetRulesListen(t, "127.0.0.1:0")
	defer ln.Close()
	return ln.Addr().String()
}

func toolsnetRulesListen(t *testing.T, addr string) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	return ln
}

const toolsnetRulesMs = time.Millisecond

// toolsnetRulesNear allows for floating point, nothing else.
func toolsnetRulesNear(got, want time.Duration) bool {
	return (got - want).Abs() <= time.Microsecond
}

func TestRules_toolsnetChunkSize(t *testing.T) {
	for _, c := range []struct {
		name string
		rate float64 // bytes per second
		want int
	}{
		{"a very slow link still sends whole packets", 1000, 1460},
		{"just over one packet per ms", 1_461_000, 1461},
		{"just under 16 KB per ms", 16_383_000, 16_383},
		{"a fast link stops at 16 KB", 16_385_000, 16_384},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := (&limiter{rate: c.rate}).chunkSize(); got != c.want {
				t.Errorf("chunkSize at %g B/s = %d, want %d", c.rate, got, c.want)
			}
		})
	}
}

// 1000 bytes at 1 MB/s take 1 ms, from when the link is next free, but never
// from more than 5 ms ago.
func TestRules_toolsnetReserveCatchUp(t *testing.T) {
	for _, c := range []struct {
		name       string
		free, want time.Duration // from now
	}{
		{"busy link: wait in line", 10 * toolsnetRulesMs, 11 * toolsnetRulesMs},
		{"4.9 ms late: all of it is caught up", -4900 * time.Microsecond, -3900 * time.Microsecond},
		{"5.1 ms late: only 5 ms is caught up", -5100 * time.Microsecond, -4 * toolsnetRulesMs},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				now := time.Now()
				l := &limiter{rate: 1e6, next: now.Add(c.free)}
				if got := l.reserve(1000).Sub(now); !toolsnetRulesNear(got, c.want) {
					t.Errorf("link free at %v: 1000 bytes done at %v, want %v", c.free, got, c.want)
				}
			})
		})
	}
}

func TestRules_toolsnetReserveLateTimersKeepTheRate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		l := &limiter{rate: 1e6}
		var done time.Time
		for range 200 {
			done = l.reserve(1000)
			time.Sleep(time.Until(done) + 3*toolsnetRulesMs) // each timer fires 3 ms late
		}
		// 200 ms of data, less the 5 ms head start.
		if got := done.Sub(start); !toolsnetRulesNear(got, 195*toolsnetRulesMs) {
			t.Errorf("200 KB at 1 MB/s with late timers took %v, want 195ms", got)
		}
	})
}

func TestRules_toolsnetReserveIsSharedByConnections(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		l := &limiter{rate: 1e6}
		got := make([]time.Duration, 40)
		var wg sync.WaitGroup
		for i := range got {
			wg.Go(func() { got[i] = l.reserve(1000).Sub(start) })
		}
		wg.Wait()
		slices.Sort(got)
		for i, d := range got {
			// Each gets its own millisecond, the first ending 4 ms ago.
			if want := time.Duration(i-4) * toolsnetRulesMs; !toolsnetRulesNear(d, want) {
				t.Errorf("slot %d of 40 ends at %v, want %v", i, d, want)
			}
		}
	})
}

// toolsnetRulesCycle returns the start of a 2 s cycle of a rough link. It is in
// the future, so that catching up plays no part.
func toolsnetRulesCycle() time.Time {
	return time.Now().Truncate(time.Second).Add(time.Duration(2+time.Now().Unix()%2) * time.Second)
}

func TestRules_toolsnetRoughOutage(t *testing.T) {
	for _, c := range []struct {
		name     string
		at, want time.Duration // into the cycle
	}{
		{"start of the outage", 0, 300 * toolsnetRulesMs},
		{"last moment of the outage", 300*toolsnetRulesMs - 1, 300 * toolsnetRulesMs},
		{"no outage in the odd second", 1100 * toolsnetRulesMs, 1100 * toolsnetRulesMs},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				cycle := toolsnetRulesCycle()
				l := &limiter{rate: 1e9, rough: true, next: cycle.Add(c.at)}
				if got := l.reserve(1).Sub(cycle); !toolsnetRulesNear(got, c.want) {
					t.Errorf("a byte sent %v into the cycle crosses at %v, want %v", c.at, got, c.want)
				}
			})
		})
	}
}

func TestRules_toolsnetRoughSwing(t *testing.T) {
	for _, c := range []struct {
		name string
		at   time.Duration // into the cycle
		want time.Duration // for 3000 bytes at 1 MB/s, so 3 ms at the plain rate
	}{
		{"half as fast again at the peak", 1250 * toolsnetRulesMs, 2 * toolsnetRulesMs},
		{"half the rate at the bottom", 1750 * toolsnetRulesMs, 6 * toolsnetRulesMs},
		{"the plain rate in between", 1500 * toolsnetRulesMs, 3 * toolsnetRulesMs},
		{"one swing a second", 750 * toolsnetRulesMs, 6 * toolsnetRulesMs},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				from := toolsnetRulesCycle().Add(c.at)
				l := &limiter{rate: 1e6, rough: true, next: from}
				if got := l.reserve(3000).Sub(from); !toolsnetRulesNear(got, c.want) {
					t.Errorf("3000 bytes %v into the cycle took %v, want %v", c.at, got, c.want)
				}
			})
		})
	}
}

// Over a cycle the swing evens out, except for the part lost to the outage:
// 0.3 s plus 0.5*(1-cos(0.6 pi))/(2 pi) s = 0.4042 s of data out of 2 s.
func TestRules_toolsnetRoughAverage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cycle := toolsnetRulesCycle()
		l := &limiter{rate: 1e6, rough: true, next: cycle}
		var sent float64
		for l.reserve(500).Before(cycle.Add(4 * time.Second)) {
			sent += 500
		}
		if want := 2 * 1.5958e6; sent < want*0.995 || sent > want*1.005 {
			t.Errorf("a rough 1 MB/s link carried %.0f bytes in 4 s, want about %.0f", sent, want)
		}
	})
}

type toolsnetRulesItem struct {
	at   time.Duration
	data []byte
}

// toolsnetRulesConn is one end of a connection on the fake clock. Each item can
// be read from its time on; then Read returns err. Writes are noted.
type toolsnetRulesConn struct {
	net.Conn
	start  time.Time
	items  []toolsnetRulesItem
	err    error
	early  bool // return err together with the last bytes
	hang   bool // after the last item, wait to be closed
	closed chan struct{}
	reads  []time.Duration // when each Read was called

	writeErr error
	arrived  []toolsnetRulesItem
}

func toolsnetRulesNew(items ...toolsnetRulesItem) *toolsnetRulesConn {
	return &toolsnetRulesConn{start: time.Now(), items: items, err: io.EOF, closed: make(chan struct{})}
}

func (c *toolsnetRulesConn) Read(b []byte) (int, error) {
	c.reads = append(c.reads, time.Since(c.start))
	if len(c.items) == 0 {
		if c.hang {
			<-c.closed
			return 0, net.ErrClosed
		}
		return 0, c.err
	}
	item := &c.items[0]
	time.Sleep(item.at - time.Since(c.start))
	n := copy(b, item.data)
	if item.data = item.data[n:]; len(item.data) == 0 {
		c.items = c.items[1:]
		if c.early && len(c.items) == 0 {
			return n, c.err
		}
	}
	return n, nil
}

func (c *toolsnetRulesConn) Write(b []byte) (int, error) {
	c.arrived = append(c.arrived, toolsnetRulesItem{time.Since(c.start), slices.Clone(b)})
	if c.writeErr != nil {
		return 0, c.writeErr
	}
	return len(b), nil
}

func (c *toolsnetRulesConn) Close() error {
	close(c.closed)
	return nil
}

func (c *toolsnetRulesConn) text() string {
	var s []byte
	for _, a := range c.arrived {
		s = append(s, a.data...)
	}
	return string(s)
}

// toolsnetRulesBytes is n bytes in which a lost or moved block shows.
func toolsnetRulesBytes(n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i * 31 / 7 % 251)
	}
	return b
}

func TestRules_toolsnetPipeIdleLinkAddsOnlyTheDelay(t *testing.T) {
	for _, bloat := range []time.Duration{0, 200 * toolsnetRulesMs} {
		t.Run("bloat "+bloat.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				src := toolsnetRulesNew(
					toolsnetRulesItem{0, []byte("one")},
					toolsnetRulesItem{7 * toolsnetRulesMs, []byte("two")},
					toolsnetRulesItem{time.Second, []byte("three")})
				dst := toolsnetRulesNew()
				pipe(dst, src, &limiter{rate: 2e6}, 40*toolsnetRulesMs, bloat)
				want := []toolsnetRulesItem{
					{40 * toolsnetRulesMs, []byte("one")},
					{47 * toolsnetRulesMs, []byte("two")},
					{1040 * toolsnetRulesMs, []byte("three")}}
				if len(dst.arrived) != len(want) {
					t.Fatalf("%d messages arrived, want %d: %q", len(dst.arrived), len(want), dst.text())
				}
				for i, w := range want {
					if got := dst.arrived[i]; !toolsnetRulesNear(got.at, w.at) || string(got.data) != string(w.data) {
						t.Errorf("message %d: %q at %v, want %q at %v", i, got.data, got.at, w.data, w.at)
					}
				}
			})
		})
	}
}

// 200 KB at 2 MB/s is 100 ms of data. The link gives a 5 ms head start, and the
// distance is added once, not once per chunk. Bloat queues, it doesn't slow.
func TestRules_toolsnetPipeBulkTime(t *testing.T) {
	for _, c := range []struct {
		name               string
		delay, bloat, want time.Duration
	}{
		{"nearby", 0, 0, 95 * toolsnetRulesMs},
		{"far away", 500 * toolsnetRulesMs, 0, 595 * toolsnetRulesMs},
		{"bloated", 10 * toolsnetRulesMs, 50 * toolsnetRulesMs, 105 * toolsnetRulesMs},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				data := toolsnetRulesBytes(200_000)
				src, dst := toolsnetRulesNew(toolsnetRulesItem{0, slices.Clone(data)}), toolsnetRulesNew()
				pipe(dst, src, &limiter{rate: 2e6}, c.delay, c.bloat)
				if dst.text() != string(data) {
					t.Fatalf("delay %v, bloat %v: %d bytes arrived changed, want the same %d bytes", c.delay, c.bloat, len(dst.text()), len(data))
				}
				if got := dst.arrived[len(dst.arrived)-1].at; !toolsnetRulesNear(got, c.want) {
					t.Errorf("delay %v, bloat %v: the last byte arrived at %v, want %v", c.delay, c.bloat, got, c.want)
				}
			})
		})
	}
}

// How far ahead of the link the proxy reads is what the sender sees as push-back.
func TestRules_toolsnetPipePushesBackAtTheBloatLimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		src := toolsnetRulesNew(toolsnetRulesItem{0, toolsnetRulesBytes(400_000)}) // 200 chunks of 1 ms
		pipe(toolsnetRulesNew(), src, &limiter{rate: 2e6}, 0, 50*toolsnetRulesMs)
		// Chunk k crosses at k-5 ms, and the next read waits until 50 ms before.
		for _, c := range []struct {
			chunk int
			want  time.Duration
		}{{55, 0}, {56, toolsnetRulesMs}, {155, 100 * toolsnetRulesMs}} {
			if got := src.reads[c.chunk]; !toolsnetRulesNear(got, c.want) {
				t.Errorf("after chunk %d the proxy read on at %v, want %v", c.chunk, got, c.want)
			}
		}
	})
}

// A ping on another connection waits behind the queue of a full link.
func TestRules_toolsnetPipePingWaitsBehindTheQueue(t *testing.T) {
	for _, bloat := range []time.Duration{0, 100 * toolsnetRulesMs} {
		t.Run("bloat "+bloat.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				const sent, delay = 500*toolsnetRulesMs + 500*time.Microsecond, 20 * toolsnetRulesMs
				l := &limiter{rate: 2e6}
				bulk := toolsnetRulesNew(toolsnetRulesItem{0, toolsnetRulesBytes(2_000_000)})
				ping, pong := toolsnetRulesNew(toolsnetRulesItem{sent, []byte("ping")}), toolsnetRulesNew()
				var wg sync.WaitGroup
				wg.Go(func() { pipe(toolsnetRulesNew(), bulk, l, delay, bloat) })
				wg.Go(func() { pipe(pong, ping, l, delay, bloat) })
				wg.Wait()
				if pong.text() != "ping" {
					t.Fatalf("got %q, want one ping", pong.text())
				}
				// Up to one 1 ms chunk is on the wire besides the queue.
				if wait := pong.arrived[0].at - sent - delay; wait < bloat || wait > bloat+1100*time.Microsecond {
					t.Errorf("with %v of bloat the ping waited %v, want the bloat plus at most 1.1ms", bloat, wait)
				}
			})
		})
	}
}

func TestRules_toolsnetPipeEnd(t *testing.T) {
	for _, c := range []struct {
		name  string
		err   error
		early bool
	}{
		{"bytes that come with the end are kept", io.EOF, true},
		{"a reset does not drop what is under way", errors.New("connection reset"), false},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				src, dst := toolsnetRulesNew(toolsnetRulesItem{0, []byte("last words")}), toolsnetRulesNew()
				src.err, src.early = c.err, c.early
				pipe(dst, src, &limiter{rate: 2e6}, 80*toolsnetRulesMs, 0)
				if dst.text() != "last words" {
					t.Errorf("%v (with data: %v): %q arrived, want %q", c.err, c.early, dst.text(), "last words")
				}
				if got := time.Since(src.start); !toolsnetRulesNear(got, 80*toolsnetRulesMs) {
					t.Errorf("%v (with data: %v): the pipe ended at %v, want 80ms", c.err, c.early, got)
				}
			})
		})
	}
}

// When the receiver is gone, the sender must hear of it, even if it is silent.
func TestRules_toolsnetPipeReceiverGone(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		src, dst := toolsnetRulesNew(toolsnetRulesItem{0, toolsnetRulesBytes(20_000)}), toolsnetRulesNew()
		src.hang = true
		dst.writeErr = errors.New("broken pipe")
		pipe(dst, src, &limiter{rate: 2e6}, 30*toolsnetRulesMs, 0)
		if got := time.Since(src.start); !toolsnetRulesNear(got, 30*toolsnetRulesMs) {
			t.Errorf("the pipe ended at %v, want 30ms, at the first failed write", got)
		}
		if len(dst.arrived) != 1 {
			t.Errorf("%d writes to a dead connection, want 1", len(dst.arrived))
		}
	})
}

// A rough connection freezes about once per 2 MB: 32 times in 64 MB. The bounds
// are more than four standard deviations away.
func TestRules_toolsnetPipeRoughFreezes(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		block := make([]byte, 1<<20)
		src := toolsnetRulesNew()
		for range 64 {
			src.items = append(src.items, toolsnetRulesItem{0, block})
		}
		pipe(toolsnetRulesNew(), src, &limiter{rate: 1e12, rough: true}, 0, 0)
		// The data itself takes 64 microseconds, so a pause is a freeze.
		freezes := 0
		for i := 1; i < len(src.reads); i++ {
			if src.reads[i]-src.reads[i-1] >= 200*toolsnetRulesMs {
				freezes++
			}
		}
		if freezes < 8 || freezes > 70 {
			t.Errorf("64 MB froze %d times, want about 32", freezes)
		}
	})
}

// toolsnetRulesServe runs serve for each connection to a new target.
func toolsnetRulesServe(ln net.Listener, serve func(*net.TCPConn)) {
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				serve(c.(*net.TCPConn))
			}()
		}
	}()
}

func toolsnetRulesDial(t *testing.T, addr string) *net.TCPConn {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(20 * time.Second))
	return c.(*net.TCPConn)
}

func TestRules_toolsnetMainUsage(t *testing.T) {
	t.Parallel()
	out, code := toolsnetRulesExit(t, "-h")
	out = strings.Join(strings.Fields(out), " ")
	for _, want := range []string{
		`-listen string address to listen on (default "127.0.0.1:9080")`,
		`-target string address to forward to (default "127.0.0.1:8080")`,
		`-down float download limit in Mbps (default 100)`,
		`-up float upload limit in Mbps (default 20)`,
		`-rtt duration added round-trip time (default 20ms)`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("-h lacks %q:\n%s", want, out)
		}
	}
	if code != 0 {
		t.Errorf("-h exits with %d, want 0", code)
	}
}

func TestRules_toolsnetMainReadyLine(t *testing.T) {
	t.Parallel()
	addr, got := toolsnetRulesStart(t, "127.0.0.1:1", "-down=2.5", "-up=0.5", "-rtt=1500ms")
	if want := " " + addr + " -> 127.0.0.1:1: 2.5 down / 0.5 up Mbps, 1.5s RTT"; !strings.HasSuffix(got, want) {
		t.Errorf("logged %q, want it to end in %q", got, want)
	}
}

func TestRules_toolsnetMainPortTaken(t *testing.T) {
	t.Parallel()
	addr := toolsnetRulesListen(t, "127.0.0.1:0").Addr().String()
	out, code := toolsnetRulesExit(t, "-listen="+addr)
	if code != 1 || !strings.Contains(out, "listen tcp "+addr+": bind: ") || strings.Contains(out, "->") {
		t.Errorf("on a taken port: exit %d, %q; want exit 1 and the bind error only", code, out)
	}
}

// 37,500 bytes are 300 ms at 1 Mbps, less the 5 ms head start. Only the lower
// bound is checked, so a busy computer can't fail these.
const toolsnetRulesSlow, toolsnetRulesSlowTime = 37_500, 295 * toolsnetRulesMs

func TestRules_toolsnetMainUploadLimit(t *testing.T) {
	t.Parallel()
	ln := toolsnetRulesListen(t, "127.0.0.1:0")
	toolsnetRulesServe(ln, func(c *net.TCPConn) {
		n, _ := io.Copy(io.Discard, c)
		if n == toolsnetRulesSlow {
			c.Write([]byte("k"))
		}
	})
	addr, _ := toolsnetRulesStart(t, ln.Addr().String(), "-up=1", "-down=1000", "-rtt=0")
	c := toolsnetRulesDial(t, addr)
	start := time.Now()
	c.Write(make([]byte, toolsnetRulesSlow))
	c.CloseWrite() // the target must see this end, and still be able to answer
	reply, err := io.ReadAll(c)
	if string(reply) != "k" || err != nil {
		t.Fatalf("after a half-closed upload the reply is %q, %v; want \"k\"", reply, err)
	}
	if took := time.Since(start); took < toolsnetRulesSlowTime {
		t.Errorf("uploading 37.5 KB at 1 Mbps took %v, want at least 295ms", took)
	}
}

func TestRules_toolsnetMainDownloadLimitIsShared(t *testing.T) {
	t.Parallel()
	ln := toolsnetRulesListen(t, "127.0.0.1:0")
	toolsnetRulesServe(ln, func(c *net.TCPConn) { c.Write(make([]byte, toolsnetRulesSlow/2)) })
	addr, _ := toolsnetRulesStart(t, ln.Addr().String(), "-down=1", "-up=1000", "-rtt=0")
	start := time.Now()
	var wg sync.WaitGroup
	for i := range 2 {
		c := toolsnetRulesDial(t, addr)
		wg.Go(func() {
			if n, err := io.Copy(io.Discard, c); n != toolsnetRulesSlow/2 || err != nil {
				t.Errorf("connection %d got %d bytes, %v; want %d", i, n, err, toolsnetRulesSlow/2)
			}
		})
	}
	wg.Wait()
	if took := time.Since(start); took < toolsnetRulesSlowTime {
		t.Errorf("two downloads of 18.75 KB at 1 Mbps took %v together, want at least 295ms", took)
	}
}

func TestRules_toolsnetMainRoundTrip(t *testing.T) {
	t.Parallel()
	ln := toolsnetRulesListen(t, "127.0.0.1:0")
	toolsnetRulesServe(ln, func(c *net.TCPConn) { io.Copy(c, c) })
	addr, _ := toolsnetRulesStart(t, ln.Addr().String(), "-rtt=200ms")
	c := toolsnetRulesDial(t, addr)
	best := time.Hour
	for range 10 { // more than one only if the computer is busy
		start := time.Now()
		c.Write([]byte("p"))
		if _, err := io.ReadFull(c, make([]byte, 1)); err != nil {
			t.Fatal(err)
		}
		if best = min(best, time.Since(start)); best < 290*toolsnetRulesMs {
			break
		}
	}
	// 100 ms each way: with all of it on one side as well, it would be 300.
	if best < 200*toolsnetRulesMs || best >= 290*toolsnetRulesMs {
		t.Errorf("-rtt=200ms gave a round trip of %v, want 200ms", best)
	}
}

func TestRules_toolsnetMainOutlivesTargetOutage(t *testing.T) {
	t.Parallel()
	target := toolsnetRulesFreeAddr(t)
	addr, _ := toolsnetRulesStart(t, target, "-rtt=0")
	if b, err := io.ReadAll(toolsnetRulesDial(t, addr)); len(b) != 0 || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Errorf("with the target down: %q, %v; want the connection closed", b, err)
	}
	toolsnetRulesServe(toolsnetRulesListen(t, target), func(c *net.TCPConn) { c.Write([]byte("back")) })
	if b, err := io.ReadAll(toolsnetRulesDial(t, addr)); string(b) != "back" || err != nil {
		t.Errorf("with the target up again: %q, %v; want \"back\"", b, err)
	}
}
