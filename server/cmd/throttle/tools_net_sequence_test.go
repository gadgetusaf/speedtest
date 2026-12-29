package main

import (
	"bufio"
	"bytes"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

const (
	// At this rate any test data crosses in no time.
	toolsnetSequenceFast = 1e12
	// At this rate 1000 bytes take 1 ms.
	toolsnetSequenceSlow = 1e6
)

// toolsnetSequenceChild turns a second run of this test binary into the tool
// itself, so that main can be tested as the process it is.
var toolsnetSequenceChild = func() bool {
	if os.Getenv("TOOLSNET_SEQUENCE_CHILD") == "" {
		return false
	}
	go func() {
		// The parent holds the other end: never outlive it.
		io.Copy(io.Discard, os.Stdin)
		os.Exit(3)
	}()
	flag.CommandLine = flag.NewFlagSet(os.Args[0], flag.ExitOnError)
	main()
	return true
}()

// toolsnetSequenceCommand prepares the tool without starting it.
func toolsnetSequenceCommand(t *testing.T, args ...string) *exec.Cmd {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, args...)
	cmd.Env = append(os.Environ(), "TOOLSNET_SEQUENCE_CHILD=1")
	if _, err := cmd.StdinPipe(); err != nil {
		t.Fatal(err)
	}
	return cmd
}

// toolsnetSequenceFreeAddr returns a loopback address nothing listens on.
func toolsnetSequenceFreeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().String()
}

// toolsnetSequenceStart runs the tool in front of target until the test ends,
// and returns its address once it says it is ready.
func toolsnetSequenceStart(t *testing.T, target string, args ...string) string {
	t.Helper()
	var output string
	// Another program can take the port before the tool does.
	for range 5 {
		addr := toolsnetSequenceFreeAddr(t)
		cmd := toolsnetSequenceCommand(t, append([]string{"-listen=" + addr, "-target=" + target}, args...)...)
		stderr, err := cmd.StderrPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		lines := bufio.NewReader(stderr)
		line, err := lines.ReadString('\n')
		if err != nil || !strings.Contains(line, "->") {
			cmd.Process.Kill()
			cmd.Wait()
			output += line
			continue
		}
		rest := make(chan string, 1)
		go func() {
			all, _ := io.ReadAll(lines)
			rest <- string(all)
		}()
		t.Cleanup(func() {
			cmd.Process.Kill()
			said := <-rest
			cmd.Wait()
			if strings.Contains(said, "DATA RACE") || strings.Contains(said, "panic:") {
				t.Errorf("the tool broke while running:\n%s", said)
			}
		})
		return addr
	}
	t.Fatalf("the tool never started: %s", output)
	return ""
}

// toolsnetSequenceNear fails unless got is want, give or take rounding.
func toolsnetSequenceNear(t *testing.T, what string, got, want time.Duration) {
	t.Helper()
	if d := got - want; d < -time.Microsecond || d > time.Microsecond {
		t.Errorf("%s: got %v, want %v", what, got, want)
	}
}

func TestSequence_toolsnetSequenceLimiter(t *testing.T) {
	t.Run("a busy link sends one thing after another", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := &limiter{rate: toolsnetSequenceSlow}
			prev := l.reserve(1000)
			for i, n := range []int{1000, 5000, 1, 20000} {
				next := l.reserve(n)
				toolsnetSequenceNear(t, fmt.Sprintf("reservation %d of %d bytes", i, n), next.Sub(prev), time.Duration(n)*time.Microsecond)
				prev = next
			}
		})
	})

	t.Run("an idle hour saves up no credit", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := &limiter{rate: toolsnetSequenceSlow}
			l.reserve(1000)
			time.Sleep(time.Hour)
			// One second of data. Only "a few ms" of catch-up are allowed.
			if got := time.Until(l.reserve(1e6)); got < 990*time.Millisecond || got > time.Second {
				t.Errorf("1 s of data after an idle hour takes %v, want 1 s less a few ms", got)
			}
		})
	})

	t.Run("a timer that fires late does not lower the rate", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := &limiter{rate: toolsnetSequenceSlow}
			first := l.reserve(20000)
			last := first
			for range 50 {
				time.Sleep(time.Until(last) + 3*time.Millisecond)
				last = l.reserve(10000)
			}
			toolsnetSequenceNear(t, "50 sends of 10 ms, each started 3 ms late", last.Sub(first), 500*time.Millisecond)
		})
	})

	t.Run("reservations made at once never overlap", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := &limiter{rate: toolsnetSequenceSlow}
			base := l.reserve(1000)
			ends := make(chan time.Time, 200)
			var wg sync.WaitGroup
			for range 200 {
				wg.Go(func() { ends <- l.reserve(1000) })
			}
			wg.Wait()
			close(ends)
			slots := map[time.Duration]int{}
			for end := range ends {
				slots[end.Sub(base).Round(time.Millisecond)]++
			}
			for i := 1; i <= 200; i++ {
				if slot := time.Duration(i) * time.Millisecond; slots[slot] != 1 {
					t.Errorf("%d reservations end %v after the first, want 1", slots[slot], slot)
				}
			}
		})
	})
}

func TestSequence_toolsnetSequenceRoughClock(t *testing.T) {
	// The fake clock starts on an even second, where a cycle starts.
	for _, c := range []struct {
		name         string
		rough        bool
		idle, starts time.Duration
		speed        float64 // of the plain rate, at the moment it starts
	}{
		{"outage begins", true, 0, 300 * time.Millisecond, 1 + 0.5*math.Sin(2*math.Pi*0.3)},
		{"halfway through an outage only the rest is waited", true, 200 * time.Millisecond, 300 * time.Millisecond, 1 + 0.5*math.Sin(2*math.Pi*0.3)},
		{"no outage in the odd second", true, 1250 * time.Millisecond, 1250 * time.Millisecond, 1.5},
		{"slowest three quarters into a second", true, 1750 * time.Millisecond, 1750 * time.Millisecond, 0.5},
		{"outage comes back after 2 s", true, 2100 * time.Millisecond, 2300 * time.Millisecond, 1 + 0.5*math.Sin(2*math.Pi*0.3)},
		{"a steady link has no outage and no swing", false, 200 * time.Millisecond, 200 * time.Millisecond, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				time.Sleep(c.idle)
				// next is set so that the catch-up allowance plays no part.
				l := &limiter{rate: toolsnetSequenceSlow, rough: c.rough, next: start.Add(c.idle)}
				want := c.starts + time.Duration(1000/c.speed)*time.Microsecond
				toolsnetSequenceNear(t, fmt.Sprintf("1000 bytes sent at %v", c.idle), l.reserve(1000).Sub(start), want)
			})
		})
	}

	t.Run("a backlog that runs into an outage waits for its end", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			start := time.Now()
			time.Sleep(1500 * time.Millisecond)
			l := &limiter{rate: toolsnetSequenceSlow, rough: true, next: start.Add(1500 * time.Millisecond)}
			// At half past, the rate is the plain one: this ends at 2.05 s.
			toolsnetSequenceNear(t, "backlog", l.reserve(550000).Sub(start), 2050*time.Millisecond)
			if got := l.reserve(1).Sub(start); got < 2300*time.Millisecond || got > 2301*time.Millisecond {
				t.Errorf("the byte behind the backlog crosses at %v, want 2.3 s", got)
			}
		})
	})
}

type toolsnetSequenceRead struct {
	data []byte
	err  error
}

type toolsnetSequenceWrite struct {
	at   time.Duration
	data string
}

// toolsnetSequenceConn is a connection whose reads are scripted and whose
// writes are recorded with the time at which they finished.
type toolsnetSequenceConn struct {
	net.Conn
	start   time.Time
	in      chan toolsnetSequenceRead
	left    toolsnetSequenceRead
	closed  chan struct{}
	once    sync.Once
	onWrite func(i int) error // before write i is recorded

	mu     sync.Mutex
	taken  int
	reads  []time.Duration
	tries  int
	writes []toolsnetSequenceWrite
}

func toolsnetSequenceNewConn() *toolsnetSequenceConn {
	return &toolsnetSequenceConn{
		start:  time.Now(),
		in:     make(chan toolsnetSequenceRead, 100),
		closed: make(chan struct{}),
	}
}

func (c *toolsnetSequenceConn) Read(b []byte) (int, error) {
	if len(c.left.data) == 0 && c.left.err == nil {
		select {
		case c.left = <-c.in:
		case <-c.closed:
			return 0, net.ErrClosed
		}
	}
	n := copy(b, c.left.data)
	c.left.data = c.left.data[n:]
	c.mu.Lock()
	c.taken += n
	c.reads = append(c.reads, time.Since(c.start))
	c.mu.Unlock()
	if len(c.left.data) > 0 {
		return n, nil
	}
	err := c.left.err
	c.left.err = nil
	return n, err
}

func (c *toolsnetSequenceConn) Write(b []byte) (int, error) {
	c.mu.Lock()
	i := c.tries
	c.tries++
	c.mu.Unlock()
	if c.onWrite != nil {
		if err := c.onWrite(i); err != nil {
			return 0, err
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.writes = append(c.writes, toolsnetSequenceWrite{time.Since(c.start), string(b)})
	return len(b), nil
}

func (c *toolsnetSequenceConn) Close() error {
	c.once.Do(func() { close(c.closed) })
	return nil
}

func (c *toolsnetSequenceConn) send(data string) {
	c.in <- toolsnetSequenceRead{data: []byte(data)}
}

func (c *toolsnetSequenceConn) end(err error) {
	c.in <- toolsnetSequenceRead{err: err}
}

// got returns everything written, and when the last of it was.
func (c *toolsnetSequenceConn) got() (string, time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var all strings.Builder
	var last time.Duration
	for _, w := range c.writes {
		all.WriteString(w.data)
		last = w.at
	}
	return all.String(), last
}

// toolsnetSequenceWrites compares what reached a connection, and when.
func toolsnetSequenceWrites(t *testing.T, c *toolsnetSequenceConn, want ...toolsnetSequenceWrite) {
	t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if fmt.Sprint(c.writes) != fmt.Sprint(want) {
		t.Errorf("arrived: %v\nwant:    %v", c.writes, want)
	}
}

// toolsnetSequencePipe runs pipe and returns a channel that tells when it ended.
func toolsnetSequencePipe(dst net.Conn, src *toolsnetSequenceConn, l *limiter, delay, bloat time.Duration) <-chan time.Duration {
	done := make(chan time.Duration, 1)
	go func() {
		pipe(dst, src, l, delay, bloat)
		done <- time.Since(src.start)
	}()
	return done
}

// toolsnetSequenceBulk is n bytes in which a lost or moved piece shows.
func toolsnetSequenceBulk(n int) string {
	var b strings.Builder
	for i := 0; b.Len() < n; i++ {
		fmt.Fprintf(&b, "%d,", i)
	}
	return b.String()[:n]
}

func TestSequence_toolsnetSequencePipe(t *testing.T) {
	const ms = time.Millisecond

	t.Run("each packet is delayed once, however long the pause before it", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			src, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
			done := toolsnetSequencePipe(dst, src, &limiter{rate: toolsnetSequenceFast}, 50*ms, 0)
			src.send("a")
			time.Sleep(time.Second)
			src.send("b")
			time.Sleep(8 * time.Hour)
			src.send("c")
			src.end(io.EOF)
			<-done
			toolsnetSequenceWrites(t, dst,
				toolsnetSequenceWrite{50 * ms, "a"},
				toolsnetSequenceWrite{1050 * ms, "b"},
				toolsnetSequenceWrite{8*time.Hour + 1050*ms, "c"})
		})
	})

	t.Run("packets travel together, not one at a time", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			src, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
			done := toolsnetSequencePipe(dst, src, &limiter{rate: toolsnetSequenceFast}, 100*ms, 0)
			for _, s := range []string{"a", "b", "c"} {
				src.send(s)
				time.Sleep(10 * ms)
			}
			src.end(io.EOF)
			<-done
			toolsnetSequenceWrites(t, dst,
				toolsnetSequenceWrite{100 * ms, "a"},
				toolsnetSequenceWrite{110 * ms, "b"},
				toolsnetSequenceWrite{120 * ms, "c"})
		})
	})

	t.Run("data that comes with the end is delivered", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			src, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
			done := toolsnetSequencePipe(dst, src, &limiter{rate: toolsnetSequenceFast}, 20*ms, 0)
			src.in <- toolsnetSequenceRead{[]byte("last words"), io.EOF}
			<-done
			toolsnetSequenceWrites(t, dst, toolsnetSequenceWrite{20 * ms, "last words"})
		})
	})

	t.Run("a reset does not take back what is on its way", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			src, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
			done := toolsnetSequencePipe(dst, src, &limiter{rate: toolsnetSequenceFast}, 200*ms, 0)
			src.send("a")
			time.Sleep(10 * ms)
			src.send("b")
			src.end(syscall.ECONNRESET)
			if ended := <-done; ended != 210*ms {
				t.Errorf("the pipe ended at %v, want 210ms, with the last packet", ended)
			}
			toolsnetSequenceWrites(t, dst,
				toolsnetSequenceWrite{200 * ms, "a"},
				toolsnetSequenceWrite{210 * ms, "b"})
		})
	})

	t.Run("nothing is written after a failed write", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			src, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
			dst.onWrite = func(i int) error {
				if i == 1 {
					return syscall.EPIPE // only once: a later write would get through
				}
				return nil
			}
			done := toolsnetSequencePipe(dst, src, &limiter{rate: toolsnetSequenceFast}, 100*ms, 0)
			for _, s := range []string{"a", "b", "c", "d"} {
				src.send(s)
				time.Sleep(ms)
			}
			src.end(io.EOF)
			<-done
			toolsnetSequenceWrites(t, dst, toolsnetSequenceWrite{100 * ms, "a"})
			if dst.tries != 2 {
				t.Errorf("%d writes tried, want 2: one that worked and one that failed", dst.tries)
			}
		})
	})

	t.Run("a queue for a dead connection is dropped at once", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			src, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
			dst.onWrite = func(int) error { return syscall.EPIPE }
			done := toolsnetSequencePipe(dst, src, &limiter{rate: toolsnetSequenceSlow}, 50*ms, time.Hour)
			src.send(strings.Repeat("x", 1e6)) // one second of data, all of it queued
			src.end(io.EOF)
			if ended := <-done; ended != 50*ms {
				t.Errorf("the pipe ended at %v, want 50ms, when the first write failed", ended)
			}
		})
	})

	t.Run("a failed write hangs up on a sender that is silent", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			src, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
			dst.onWrite = func(int) error { return syscall.ECONNRESET }
			done := toolsnetSequencePipe(dst, src, &limiter{rate: toolsnetSequenceFast}, 10*ms, 0)
			src.send("a")
			time.Sleep(time.Minute)
			synctest.Wait()
			select {
			case <-src.closed:
			default:
				t.Error("the sender is still connected a minute after the receiver went away")
				src.Close()
			}
			if ended := <-done; ended != 10*ms {
				t.Errorf("the pipe ended at %v, want 10ms", ended)
			}
		})
	})

	t.Run("two downloads at once share the link evenly", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := &limiter{rate: toolsnetSequenceSlow}
			data := toolsnetSequenceBulk(146000)
			var dsts [2]*toolsnetSequenceConn
			var done [2]<-chan time.Duration
			for i := range dsts {
				src := toolsnetSequenceNewConn()
				dsts[i] = toolsnetSequenceNewConn()
				done[i] = toolsnetSequencePipe(dsts[i], src, l, 0, 0)
				src.send(data)
				src.end(io.EOF)
			}
			for i, dst := range dsts {
				<-done[i]
				all, last := dst.got()
				if all != data {
					t.Errorf("download %d arrived damaged: %d bytes, want %d", i, len(all), len(data))
				}
				// 292 KB at 1 MB/s, less the catch-up. The packets take turns.
				if last < 280*ms || last > 292*ms {
					t.Errorf("download %d ended at %v, want about 290ms", i, last)
				}
			}
		})
	})

	for _, c := range []struct {
		name  string
		bloat time.Duration
		taken int // bytes the link accepts at once
	}{
		{"without bloat the sender is held back", 0, 0},
		{"with some bloat that much is queued", 40 * ms, 40000},
		{"with much bloat everything is queued", 200 * ms, 100000},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				src, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
				done := toolsnetSequencePipe(dst, src, &limiter{rate: toolsnetSequenceSlow}, 0, c.bloat)
				src.send(toolsnetSequenceBulk(100000))
				src.end(io.EOF)
				synctest.Wait()
				src.mu.Lock()
				taken := src.taken
				src.mu.Unlock()
				// A few ms of catch-up and the packet in hand come on top.
				if taken < c.taken || taken > min(c.taken+8000, 100000) {
					t.Errorf("bloat %v: %d bytes accepted at once, want %d and a little", c.bloat, taken, c.taken)
				}
				<-done
				if _, last := dst.got(); last < 90*ms || last > 100*ms {
					t.Errorf("bloat %v: 100 ms of data ended at %v: bloat must not change the rate", c.bloat, last)
				}
			})
		})
	}

	for _, c := range []struct {
		name       string
		bloat      time.Duration
		after, til time.Duration
	}{
		{"a ping during a download waits behind the queue", time.Second, 90 * ms, 102 * ms},
		{"a ping during a download slips in without a queue", 0, 10 * ms, 15 * ms},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				l := &limiter{rate: toolsnetSequenceSlow}
				bulk, ping, sink, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn(), toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
				bulkDone := toolsnetSequencePipe(sink, bulk, l, 0, c.bloat)
				pingDone := toolsnetSequencePipe(dst, ping, l, 0, c.bloat)
				bulk.send(toolsnetSequenceBulk(100000))
				bulk.end(io.EOF)
				time.Sleep(10 * ms)
				ping.send("ping")
				ping.end(io.EOF)
				<-bulkDone
				<-pingDone
				if got, at := dst.got(); got != "ping" || at < c.after || at > c.til {
					t.Errorf("bloat %v: %q sent at 10ms arrived at %v, want \"ping\" between %v and %v", c.bloat, got, at, c.after, c.til)
				}
			})
		})
	}

	t.Run("a receiver that stalls gets the rest at once when it resumes", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			src, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
			dst.onWrite = func(i int) error {
				if i == 0 {
					time.Sleep(500 * ms)
				}
				return nil
			}
			done := toolsnetSequencePipe(dst, src, &limiter{rate: toolsnetSequenceFast}, 50*ms, 0)
			for _, s := range []string{"a", "b", "c"} {
				src.send(s)
				time.Sleep(10 * ms)
			}
			src.end(io.EOF)
			<-done
			toolsnetSequenceWrites(t, dst,
				toolsnetSequenceWrite{550 * ms, "a"},
				toolsnetSequenceWrite{550 * ms, "b"},
				toolsnetSequenceWrite{550 * ms, "c"})
		})
	})

	t.Run("a stalled connection does not hold up its neighbour", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			l := &limiter{rate: toolsnetSequenceFast}
			stuckSrc, stuck := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
			stuck.onWrite = func(int) error { time.Sleep(time.Minute); return nil }
			src, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
			stuckDone := toolsnetSequencePipe(stuck, stuckSrc, l, 5*ms, 0)
			done := toolsnetSequencePipe(dst, src, l, 5*ms, 0)
			stuckSrc.send("x")
			stuckSrc.end(io.EOF)
			time.Sleep(time.Second)
			src.send("ping")
			src.end(io.EOF)
			<-done
			toolsnetSequenceWrites(t, dst, toolsnetSequenceWrite{1005 * ms, "ping"})
			<-stuckDone
		})
	})

	t.Run("a rough link freezes now and then and loses nothing", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// Past the first outage. From here only a freeze moves the clock,
			// and an outage that the freeze ends in.
			time.Sleep(400 * ms)
			src, dst := toolsnetSequenceNewConn(), toolsnetSequenceNewConn()
			data := strings.Repeat(toolsnetSequenceBulk(1<<20), 32)
			l := &limiter{rate: toolsnetSequenceFast, rough: true}
			// Looks at the link during the freezes, 7 ms off from where they end.
			watch := make(chan int)
			stop := make(chan struct{})
			go func() {
				blocked := 0
				time.Sleep(7 * ms)
				for {
					select {
					case <-stop:
						watch <- blocked
						return
					case <-time.After(50 * ms):
						if l.mu.TryLock() {
							l.mu.Unlock()
						} else {
							blocked++
						}
					}
				}
			}()
			done := toolsnetSequencePipe(dst, src, l, 0, 0)
			src.send(data)
			src.end(io.EOF)
			<-done
			close(stop)
			if blocked := <-watch; blocked > 0 {
				t.Errorf("the whole link was held %d times, want only this connection to freeze", blocked)
			}
			if all, _ := dst.got(); all != data {
				t.Errorf("%d bytes arrived, want the %d sent, in order", len(all), len(data))
			}
			freezes := 0
			for i := 1; i < len(src.reads); i++ {
				if gap := src.reads[i] - src.reads[i-1]; gap > ms {
					freezes++
					if gap < 200*ms || gap > 501*ms {
						t.Errorf("read %d came %v after the one before, want 200ms, and at most a 300ms outage more", i, gap)
					}
				}
			}
			// "About once per 2 MB" is 16 times. The odds of leaving this range
			// by chance are below one in a million.
			if freezes < 1 || freezes > 45 {
				t.Errorf("%d freezes in 32 MB, want about 16", freezes)
			}
		})
	})
}

// toolsnetSequenceTCP returns both ends of a real connection.
func toolsnetSequenceTCP(t *testing.T) (near, far net.Conn) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if near, err = net.Dial("tcp", ln.Addr().String()); err != nil {
		t.Fatal(err)
	}
	if far, err = ln.Accept(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { near.Close(); far.Close() })
	for _, c := range []net.Conn{near, far} {
		c.SetDeadline(time.Now().Add(10 * time.Second))
	}
	return near, far
}

func TestSequence_toolsnetSequenceHalfClose(t *testing.T) {
	t.Run("the end arrives after the delayed data, not before", func(t *testing.T) {
		near, far := toolsnetSequenceTCP(t)
		synctest.Test(t, func(t *testing.T) {
			src := toolsnetSequenceNewConn()
			done := toolsnetSequencePipe(near, src, &limiter{rate: toolsnetSequenceFast}, 300*time.Millisecond, 0)
			src.send("one ")
			time.Sleep(100 * time.Millisecond)
			src.send("two")
			src.end(io.EOF)
			<-done
		})
		if got, err := io.ReadAll(far); string(got) != "one two" || err != nil {
			t.Errorf("the receiver read %q, %v; want \"one two\" and a clean end", got, err)
		}
	})

	t.Run("an ended request still gets its answer", func(t *testing.T) {
		near, far := toolsnetSequenceTCP(t)
		src := &toolsnetSequenceConn{in: make(chan toolsnetSequenceRead, 1), closed: make(chan struct{})}
		src.end(io.EOF)
		pipe(near, src, &limiter{rate: toolsnetSequenceFast}, 0, 0)
		if got, err := io.ReadAll(far); len(got) != 0 || err != nil {
			t.Fatalf("the receiver read %q, %v; want a clean end", got, err)
		}
		if _, err := far.Write([]byte("answer")); err != nil {
			t.Fatalf("answering after the request ended: %v", err)
		}
		far.Close()
		if got, err := io.ReadAll(near); string(got) != "answer" || err != nil {
			t.Errorf("the other direction read %q, %v; want \"answer\"", got, err)
		}
	})
}

// toolsnetSequenceServe answers every connection to addr with handle.
func toolsnetSequenceServe(t *testing.T, addr string, handle func(*net.TCPConn)) string {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.SetDeadline(time.Now().Add(10 * time.Second))
			go func() {
				defer c.Close()
				handle(c.(*net.TCPConn))
			}()
		}
	}()
	return ln.Addr().String()
}

func toolsnetSequenceDial(t *testing.T, addr string) *net.TCPConn {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(10 * time.Second))
	return c.(*net.TCPConn)
}

func TestSequence_toolsnetSequenceProcess(t *testing.T) {
	flags := []string{"-down=1000", "-up=1000", "-rtt=2ms"}

	t.Run("a request that ends first gets the whole answer", func(t *testing.T) {
		answer := []byte(toolsnetSequenceBulk(300000))
		target := toolsnetSequenceServe(t, "127.0.0.1:0", func(c *net.TCPConn) {
			if asked, err := io.ReadAll(c); string(asked) == "question" && err == nil {
				c.Write(answer)
			}
		})
		c := toolsnetSequenceDial(t, toolsnetSequenceStart(t, target, flags...))
		io.WriteString(c, "question")
		c.CloseWrite()
		if got, err := io.ReadAll(c); !bytes.Equal(got, answer) || err != nil {
			t.Errorf("got %d bytes and %v, want the %d sent and a clean end", len(got), err, len(answer))
		}
	})

	t.Run("a target that is down ends only that connection", func(t *testing.T) {
		target := toolsnetSequenceFreeAddr(t)
		addr := toolsnetSequenceStart(t, target, flags...)
		if got, err := io.ReadAll(toolsnetSequenceDial(t, addr)); len(got) != 0 || errors.Is(err, os.ErrDeadlineExceeded) {
			t.Fatalf("with the target down: read %q, %v; want the connection closed", got, err)
		}
		toolsnetSequenceServe(t, target, func(c *net.TCPConn) { io.WriteString(c, "back") })
		if got, err := io.ReadAll(toolsnetSequenceDial(t, addr)); string(got) != "back" || err != nil {
			t.Errorf("with the target back: read %q, %v; want \"back\"", got, err)
		}
	})

	t.Run("a visitor who vanishes stops the download at its source", func(t *testing.T) {
		ended := make(chan error, 1)
		target := toolsnetSequenceServe(t, "127.0.0.1:0", func(c *net.TCPConn) {
			block := make([]byte, 64<<10)
			for {
				if _, err := c.Write(block); err != nil {
					ended <- err
					return
				}
			}
		})
		c := toolsnetSequenceDial(t, toolsnetSequenceStart(t, target, flags...))
		if _, err := io.ReadFull(c, make([]byte, 100000)); err != nil {
			t.Fatal(err)
		}
		c.SetLinger(0)
		c.Close()
		if err := <-ended; errors.Is(err, os.ErrDeadlineExceeded) {
			t.Error("the server was still sending 10 s after the visitor left")
		}
	})

	t.Run("open connections answer in any order, each its own", func(t *testing.T) {
		target := toolsnetSequenceServe(t, "127.0.0.1:0", func(c *net.TCPConn) { io.Copy(c, c) })
		addr := toolsnetSequenceStart(t, target, flags...)
		var conns []*net.TCPConn
		for range 12 {
			conns = append(conns, toolsnetSequenceDial(t, addr))
		}
		for round := range 2 {
			for i := len(conns) - 1; i >= 0; i-- {
				want := fmt.Sprintf("round %d of %02d", round, i)
				io.WriteString(conns[i], want)
				got := make([]byte, len(want))
				if _, err := io.ReadFull(conns[i], got); string(got) != want || err != nil {
					t.Errorf("connection %d echoed %q, %v; want %q", i, got, err, want)
				}
			}
		}
	})

	t.Run("a second copy on the same port gives up and the first goes on", func(t *testing.T) {
		target := toolsnetSequenceServe(t, "127.0.0.1:0", func(c *net.TCPConn) { io.WriteString(c, "first") })
		addr := toolsnetSequenceStart(t, target, flags...)
		out, err := toolsnetSequenceCommand(t, "-listen="+addr, "-target="+target).CombinedOutput()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 1 {
			t.Errorf("the second copy ended with %v, want exit status 1", err)
		}
		if want := "listen tcp " + addr + ": bind: address already in use\n"; !strings.HasSuffix(string(out), want) {
			t.Errorf("the second copy said %q, want it to end with %q", out, want)
		}
		if got, err := io.ReadAll(toolsnetSequenceDial(t, addr)); string(got) != "first" || err != nil {
			t.Errorf("the first copy answered %q, %v; want \"first\"", got, err)
		}
	})
}
