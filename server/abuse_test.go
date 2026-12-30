package main

import (
	"bytes"
	"testing"
	"time"
)

// Tests started slowly and saved up must not all run at once.
func TestSavedUpTests(t *testing.T) {
	g := newRegistry(Limits{MaxTests: 10, PerHour: 30})
	now := time.Now()
	var ids []string
	for range 4 {
		for range maxPerClient {
			id, no := g.begin("a", now)
			if no != nil {
				t.Fatal(no)
			}
			ids = append(ids, id)
		}
		now = now.Add(idleAfter)
	}
	running := 0
	for _, id := range ids {
		if test := g.find(id, now); test != nil {
			running++
			g.transfer(test)
		}
	}
	if running != maxPerClient {
		t.Errorf("%d tests run at once, limit %d", running, maxPerClient)
	}
	// A quiet test carries on when there is room.
	g = newRegistry(Limits{MaxTests: 1, PerHour: 30})
	id, _ := g.begin("a", now)
	if g.find(id, now.Add(2*idleAfter)) == nil {
		t.Error("a quiet test was refused with the server empty")
	}
}

// Whatever a client sends must be counted or end the connection.
func TestUncountedFrames(t *testing.T) {
	c := serve(t, Config{}, nil)
	for name, frames := range map[string][]byte{
		"empty frames": bytes.Repeat(masked(opBinary, nil), 3*monitorBurst),
		"pings":        bytes.Repeat(masked(opPing, []byte("hello")), maxPings+1),
	} {
		conn, r := c.dial("/api/monitor")
		conn.SetDeadline(time.Now().Add(5 * time.Second))
		conn.Write(frames)
		for {
			if _, err := r.ReadByte(); err != nil {
				if e, ok := err.(interface{ Timeout() bool }); ok && e.Timeout() {
					t.Errorf("%s: not cut off", name)
				}
				break
			}
		}
	}
}
