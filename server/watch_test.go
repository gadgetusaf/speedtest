package main

import (
	"fmt"
	"net/http"
	"testing"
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
