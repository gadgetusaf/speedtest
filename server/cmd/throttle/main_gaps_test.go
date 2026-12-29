package main

import (
	"io"
	"net"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// gapsEngineConn fills every buffer at once until nothing is left, and notes
// when each was asked for.
type gapsEngineConn struct {
	net.Conn
	left  int
	reads []time.Time
}

func (c *gapsEngineConn) Read(b []byte) (int, error) {
	c.reads = append(c.reads, time.Now())
	if c.left == 0 {
		return 0, io.EOF
	}
	c.left--
	return len(b), nil
}

func (c *gapsEngineConn) Write(b []byte) (int, error) { return len(b), nil }

func TestGapsEngineRoughStalls(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		// On a link this fast only the stalls take time.
		src := &gapsEngineConn{left: 2 << 30 / (16 << 10)}
		pipe(&gapsEngineConn{}, src, &limiter{rate: 1e15, rough: true}, 0, 0)
		stalls, shortest := 0, time.Hour
		for i, at := range src.reads[2:] { // the first may wait for an outage to pass
			if gap := at.Sub(src.reads[i+1]); gap > 100*time.Millisecond {
				stalls++
				shortest = min(shortest, gap)
			}
		}
		// Once per 2 MB in 2 GB is 1024; chance moves it by about 32.
		if stalls < 850 || stalls > 1200 {
			t.Errorf("%d stalls in 2 GB, want about 1024", stalls)
		}
		if shortest < 200*time.Millisecond || shortest > 201*time.Millisecond {
			t.Errorf("the shortest stall took %v, want 200ms", shortest)
		}
	})
}

func TestGapsEngineNoUploadSpeed(t *testing.T) {
	if output, code := toolsnetRulesExit(t, "-listen=127.0.0.1:0", "-up=0"); code != 1 {
		t.Errorf("-up=0: exit code %d, want 1; it said:\n%s", code, output)
	}
}

func TestGapsEngineSteadyByDefault(t *testing.T) {
	output, _ := toolsnetRulesExit(t, "-h")
	for _, use := range []string{"unstable link: swinging rate, outages and stalled connections", "queueing delay when the link is full"} {
		// Help adds the default to every option that isn't off.
		if !strings.Contains(output, use+"\n") {
			t.Errorf("%q is missing or on by default:\n%s", use, output)
		}
	}
}
