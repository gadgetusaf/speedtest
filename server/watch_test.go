package main

import (
	"bytes"
	"fmt"
	"io"
	"net"
	"net/http"
	"testing"
	"testing/iotest"
	"time"
)

func TestMonitor(t *testing.T) {
	c := serve(t, Config{}, nil)
	conn, r := c.dial("/api/monitor")
	for range 3 {
		conn.Write(masked(opBinary, []byte{0}))
		var b [3]byte
		if _, err := r.Read(b[:]); err != nil || b != [3]byte{0x80 | opBinary, 1, 0} {
			t.Fatalf("answer %x, %v", b, err)
		}
	}
	if got := c.reg.totals(time.Now()); got.monitors != 1 || got.active != 0 || got.started != 0 {
		t.Errorf("counted as %+v", got)
	}
	// Flooding gets it closed.
	for range 2 * monitorBurst {
		conn.Write(masked(opBinary, []byte{0}))
	}
	eventually(t, "a flood is cut off", func() bool { _, err := r.ReadByte(); return err != nil })
	eventually(t, "the address is forgotten", func() bool {
		c.reg.mu.Lock()
		defer c.reg.mu.Unlock()
		return c.reg.monitors == 0 && len(c.reg.monitorsBy) == 0
	})
}

func TestMonitorLimits(t *testing.T) {
	c := serve(t, Config{}, nil)
	if status, _, _ := c.do("GET", "/api/monitor", nil); status != http.StatusUpgradeRequired {
		t.Errorf("without an upgrade: %d", status)
	}
	socket := []string{"Connection", "Upgrade", "Upgrade", "websocket", "Sec-WebSocket-Version", "13", "Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="}
	if status, _, _ := c.do("GET", "/api/monitor", nil, append(socket, "Sec-Fetch-Site", "cross-site")...); status != http.StatusForbidden {
		t.Errorf("from another site: %d", status)
	}
	if status, _, _ := c.do("GET", "/api/monitor", nil, append(socket, "Origin", "https://evil.example")...); status != http.StatusForbidden {
		t.Errorf("from another site, in a browser without Sec-Fetch-Site: %d", status)
	}
	for range monitorsEach {
		c.dial("/api/monitor")
	}
	if status, _, _ := c.do("GET", "/api/monitor", nil, socket...); status != http.StatusTooManyRequests {
		t.Errorf("one too many for a visitor: %d", status)
	}
	for i := range maxMonitors - monitorsEach {
		if _, ok := c.reg.openMonitor(fmt.Sprint(i)); !ok {
			t.Fatalf("refused monitor %d", i)
		}
	}
	if _, ok := c.reg.openMonitor("new"); ok {
		t.Error("no limit for the whole server")
	}
}

// The page counts a lost connection as a dropout, unless it is told that the server stops.
func TestMonitorHearsOfARestart(t *testing.T) {
	c := serve(t, Config{}, nil)
	conn, r := c.dial("/api/monitor")
	conn.Write(masked(opBinary, []byte{0}))
	var b [3]byte
	if _, err := io.ReadFull(r, b[:]); err != nil {
		t.Fatal(err)
	}
	c.reg.stop()
	var end [4]byte
	if _, err := io.ReadFull(r, end[:]); err != nil || end != [4]byte{0x80 | opClose, 2, 1001 >> 8, 1001 & 0xff} {
		t.Fatalf("got %x, %v", end, err)
	}
	// Nothing follows it, whatever the page still sends.
	conn.Write(masked(opBinary, []byte{0}))
	conn.Write(masked(opPing, nil))
	conn.Write(masked(opClose, end[2:]))
	if rest, _ := io.ReadAll(r); len(rest) != 0 {
		t.Errorf("after the goodbye: %x", rest)
	}
	c.reg.monitorsGone(5 * time.Second)
	c.reg.mu.Lock()
	defer c.reg.mu.Unlock()
	if c.reg.monitors != 0 {
		t.Error("still open")
	}
}

// Frames from two places must never mix. The pipe passes on single bytes, and waits for each.
func TestMonitorGoodbyeDoesntMix(t *testing.T) {
	for range 50 {
		near, far := net.Pipe()
		l := &monitorLine{conn: near}
		answer := append(frameHeader(opBinary, 1), 0)
		go func() {
			for {
				if _, err := l.Write(answer); err != nil {
					return
				}
			}
		}()
		go func() { l.end(closeRestart); near.Close() }()
		all, _ := io.ReadAll(iotest.OneByteReader(far))
		rest, ok := bytes.CutSuffix(all, closeFrame(closeRestart))
		if !ok || len(bytes.ReplaceAll(rest, answer, nil)) != 0 {
			t.Fatalf("got %x", all)
		}
	}
}

func TestStoppingDoesntWaitLongForMonitors(t *testing.T) {
	g := newRegistry(Limits{})
	g.openMonitor("a")
	start := time.Now()
	g.monitorsGone(50 * time.Millisecond)
	if d := time.Since(start); d < 50*time.Millisecond || d > 2*time.Second {
		t.Errorf("waited %v", d)
	}
}

func TestBlockEndsWhatIsOpen(t *testing.T) {
	b, err := openBlocks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	c := serve(t, Config{Blocks: b}, nil)
	c.reg.recheck = 10 * time.Millisecond
	_, monitor := c.dial("/api/monitor")
	_, help := c.dial("/api/help")
	if _, err := b.add("203.0.113.0/24", "", 1, time.Now()); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if got := c.reg.totals(time.Now()).monitors; got != 1 {
		t.Errorf("another address is blocked, and %d monitors are left", got)
	}
	if _, err := b.add("127.0.0.1", "", 1, time.Now()); err != nil {
		t.Fatal(err)
	}
	for what, r := range map[string]io.Reader{"monitor": monitor, "help": help} {
		var end [4]byte
		if _, err := io.ReadFull(r, end[:]); err != nil || !bytes.Equal(end[:], closeFrame(closeBlocked)) {
			t.Errorf("%s: got %x, %v", what, end, err)
		}
	}
	eventually(t, "their places are free", func() bool {
		c.reg.helps.mu.Lock()
		defer c.reg.helps.mu.Unlock()
		return c.reg.totals(time.Now()).monitors == 0 && c.reg.helps.conns == 0
	})
}
