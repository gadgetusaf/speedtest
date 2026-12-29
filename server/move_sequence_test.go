package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"
)

// Moves where things happen twice, out of order, at once or half way.

const (
	srvmoveSequenceRoom    = "0123456789abcdef0123456789abcdef"
	srvmoveSequenceOther   = "fedcba9876543210fedcba9876543210"
	srvmoveSequenceNothing = "nothing is waiting under this code\n"
	srvmoveSequenceNobody  = "nobody is waiting for this\n"
	srvmoveSequenceLeft    = "the other device left\n"
)

// srvmoveSequenceCall is one request, and what came of it. Look at it only
// after synctest.Wait.
type srvmoveSequenceCall struct {
	room, from string
	body       io.Reader
	size       int64

	h           http.Header
	status      int
	got         bytes.Buffer
	room4       int // bytes the connection takes before it breaks, if breaks
	breaks      bool
	flushErr    error
	read, write time.Time // deadlines

	cancel context.CancelFunc
	began  time.Time
	took   time.Duration
	done   atomic.Bool
	panics any
}

func (c *srvmoveSequenceCall) Header() http.Header { return c.h }
func (c *srvmoveSequenceCall) WriteHeader(s int) {
	if c.status == 0 {
		c.status = s
	}
}
func (c *srvmoveSequenceCall) Write(b []byte) (int, error) {
	c.WriteHeader(http.StatusOK)
	if c.breaks && c.got.Len()+len(b) > c.room4 {
		n, _ := c.got.Write(b[:c.room4-c.got.Len()])
		return n, io.ErrClosedPipe
	}
	return c.got.Write(b)
}
func (c *srvmoveSequenceCall) FlushError() error                  { return c.flushErr }
func (c *srvmoveSequenceCall) SetReadDeadline(t time.Time) error  { c.read = t; return nil }
func (c *srvmoveSequenceCall) SetWriteDeadline(t time.Time) error { c.write = t; return nil }

// is checks a finished call: its status and its whole body.
func (c *srvmoveSequenceCall) is(t *testing.T, what string, status int, body string) {
	t.Helper()
	if !c.done.Load() {
		t.Errorf("%s: no answer yet; want %d", what, status)
	} else if c.status != status || c.got.String() != body {
		t.Errorf("%s: got %d %q; want %d %q", what, c.status, c.got.String(), status, body)
	}
}

func (c *srvmoveSequenceCall) pending(t *testing.T, what string) {
	t.Helper()
	if c.done.Load() {
		t.Errorf("%s: already answered %d %q", what, c.status, c.got.String())
	}
}

// start runs a handler in the background until it answers or blocks.
func (c *srvmoveSequenceCall) start(t *testing.T, f http.HandlerFunc) *srvmoveSequenceCall {
	ctx, cancel := context.WithCancel(t.Context())
	r, err := http.NewRequestWithContext(ctx, "POST", "/", c.body)
	if err != nil {
		t.Fatal(err)
	}
	if c.size != 0 {
		r.ContentLength = c.size
	}
	if c.room == "" {
		c.room = srvmoveSequenceRoom
	}
	if c.from == "" {
		c.from = "192.0.2.1"
	}
	r.RemoteAddr = c.from + ":1000"
	r.SetPathValue("room", c.room)
	c.h, c.cancel, c.began = http.Header{}, cancel, time.Now()
	go func() {
		defer func() {
			c.panics = recover()
			c.took = time.Since(c.began)
			c.done.Store(true)
			cancel()
		}()
		f(c, r)
	}()
	synctest.Wait()
	return c
}

func srvmoveSequenceSend(s string) *srvmoveSequenceCall {
	return &srvmoveSequenceCall{body: strings.NewReader(s)}
}

func srvmoveSequenceRun(t *testing.T, name string, f func(*testing.T, *api)) {
	t.Run(name, func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) { f(t, &api{registry: newRegistry(Limits{})}) })
	})
}

// srvmoveSequenceEmpty checks that nothing of a move stays behind.
func srvmoveSequenceEmpty(t *testing.T, a *api) {
	t.Helper()
	synctest.Wait()
	a.moves.mu.Lock()
	defer a.moves.mu.Unlock()
	if n := len(a.moves.rooms); n != 0 {
		t.Errorf("%d rooms left", n)
	}
}

func srvmoveSequenceSleep(d time.Duration) {
	time.Sleep(d)
	synctest.Wait()
}

func TestSequenceClocks_srvmove(t *testing.T) {
	srvmoveSequenceRun(t, "asks again for ten minutes, then the code is too old", func(t *testing.T, a *api) {
		for i := range int(moveLife / moveHold) {
			c := new(srvmoveSequenceCall).start(t, a.moveWait)
			srvmoveSequenceSleep(moveHold)
			c.is(t, fmt.Sprint("request ", i), http.StatusNoContent, "")
			if c.took != 20*time.Second {
				t.Errorf("request %d was held %v", i, c.took)
			}
		}
		c := new(srvmoveSequenceCall).start(t, a.moveWait)
		c.is(t, "after ten minutes", http.StatusGone, "this code is too old\n")
	})

	// The sender's connection drops after 5 s; its grace starts then.
	for _, x := range []struct {
		gap   time.Duration
		found bool
	}{{moveGrace - time.Millisecond, true}, {moveGrace, false}} {
		srvmoveSequenceRun(t, fmt.Sprint("receiver comes ", x.gap, " after the sender dropped"), func(t *testing.T, a *api) {
			s := new(srvmoveSequenceCall).start(t, a.moveWait)
			srvmoveSequenceSleep(5 * time.Second)
			s.cancel()
			srvmoveSequenceSleep(x.gap)
			r := new(srvmoveSequenceCall).start(t, a.moveReceive)
			if x.found {
				r.pending(t, "within the grace")
			} else {
				r.is(t, "after the grace", http.StatusNotFound, srvmoveSequenceNothing)
			}
		})
	}

	// The sender's last request is still held when the ten minutes are over.
	for _, x := range []struct {
		at    time.Duration
		found bool
	}{{moveLife - time.Millisecond, true}, {moveLife, false}} {
		srvmoveSequenceRun(t, fmt.Sprint("receiver comes at ", x.at), func(t *testing.T, a *api) {
			new(srvmoveSequenceCall).start(t, a.moveWait).cancel()
			srvmoveSequenceSleep(moveLife - 5*time.Second)
			s := new(srvmoveSequenceCall).start(t, a.moveWait)
			srvmoveSequenceSleep(x.at - (moveLife - 5*time.Second))
			r := new(srvmoveSequenceCall).start(t, a.moveReceive)
			if x.found {
				r.pending(t, "just in time")
				s.is(t, "sender", http.StatusOK, "")
			} else {
				r.is(t, "too late", http.StatusNotFound, srvmoveSequenceNothing)
				s.pending(t, "sender")
			}
		})
	}

	srvmoveSequenceRun(t, "a move begun in time may finish after the ten minutes", func(t *testing.T, a *api) {
		new(srvmoveSequenceCall).start(t, a.moveWait).cancel()
		srvmoveSequenceSleep(moveLife - 5*time.Second)
		new(srvmoveSequenceCall).start(t, a.moveWait)
		srvmoveSequenceSleep(4 * time.Second)
		r := new(srvmoveSequenceCall).start(t, a.moveReceive)
		srvmoveSequenceSleep(10 * time.Second)
		a.sweep(time.Now()) // the server tidies up at the worst moment
		// The answer to the last wait got lost, so the sender asks once more.
		new(srvmoveSequenceCall).start(t, a.moveWait).is(t, "asking again", http.StatusOK, "")
		srvmoveSequenceSend("late").start(t, a.moveSend).is(t, "send", http.StatusNoContent, "")
		r.is(t, "receive", http.StatusOK, "late")
		srvmoveSequenceEmpty(t, a)
	})

	t.Run("the clock on the wall going back an hour changes nothing", func(t *testing.T) {
		made := time.Date(2026, 11, 1, 1, 55, 0, 0, time.FixedZone("EDT", -4*3600))
		v := newMovers()
		m, _, _ := v.enter("a", "x", made)
		now := time.Date(2026, 11, 1, 1, 4, 59, 0, time.FixedZone("EST", -5*3600))
		if !m.live(now) {
			t.Error("9:59 later, on winter time, the room is gone")
		}
		if _, s, _ := v.enter("a", "x", now.Add(time.Second)); s != http.StatusGone {
			t.Errorf("10:00 later, on winter time: got %d; want 410", s)
		}
	})
}

func TestSequenceDeadlines_srvmove(t *testing.T) {
	srvmoveSequenceRun(t, "both have two minutes from when the data starts", func(t *testing.T, a *api) {
		new(srvmoveSequenceCall).start(t, a.moveWait)
		r := new(srvmoveSequenceCall).start(t, a.moveReceive)
		srvmoveSequenceSleep(moveHold - time.Second)
		s := srvmoveSequenceSend("x").start(t, a.moveSend)
		s.is(t, "send", http.StatusNoContent, "")
		for _, x := range []struct {
			who   string
			c     *srvmoveSequenceCall
			after time.Duration
		}{{"sender", s, 2 * time.Minute}, {"receiver", r, 2*time.Minute + 20*time.Second}} {
			if got := x.c.read.Sub(x.c.began); got != x.after {
				t.Errorf("%s may read for %v; want %v", x.who, got, x.after)
			}
			if got := x.c.write.Sub(x.c.began); got != x.after {
				t.Errorf("%s may write for %v; want %v", x.who, got, x.after)
			}
		}
		if r.write.Before(s.read) {
			t.Error("the receiver is cut off before the sender")
		}
	})
	srvmoveSequenceRun(t, "a held request is answered before the server cuts it off", func(t *testing.T, _ *api) {
		h, _ := newHandler(fstest.MapFS{}, Config{})
		c := new(srvmoveSequenceCall).start(t, func(w http.ResponseWriter, r *http.Request) {
			h.ServeHTTP(w, httptest.NewRequestWithContext(r.Context(), "POST", "/api/move/"+srvmoveSequenceRoom+"/wait", nil))
		})
		srvmoveSequenceSleep(moveHold)
		c.is(t, "wait", http.StatusNoContent, "")
		if spare := c.write.Sub(c.began) - c.took; spare < 5*time.Second {
			t.Errorf("only %v to spare", spare)
		}
	})
}

func TestSequenceOrder_srvmove(t *testing.T) {
	srvmoveSequenceRun(t, "receiver comes between two of the sender's requests", func(t *testing.T, a *api) {
		s := new(srvmoveSequenceCall).start(t, a.moveWait)
		srvmoveSequenceSleep(moveHold)
		s.is(t, "first wait", http.StatusNoContent, "")
		srvmoveSequenceSleep(5 * time.Second)
		r := new(srvmoveSequenceCall).start(t, a.moveReceive)
		srvmoveSequenceSleep(5 * time.Second)
		s = new(srvmoveSequenceCall).start(t, a.moveWait)
		s.is(t, "second wait", http.StatusOK, "")
		if s.took != 0 {
			t.Errorf("the sender was held %v though the receiver was there", s.took)
		}
		srvmoveSequenceSend("history").start(t, a.moveSend).is(t, "send", http.StatusNoContent, "")
		r.is(t, "receive", http.StatusOK, "history")
		if ct, n := r.h.Get("Content-Type"), r.h.Get("Content-Length"); ct != "application/octet-stream" || n != "7" {
			t.Errorf("receiver got type %q, length %q", ct, n)
		}
		srvmoveSequenceEmpty(t, a)
	})

	srvmoveSequenceRun(t, "sending too early spoils nothing", func(t *testing.T, a *api) {
		new(srvmoveSequenceCall).start(t, a.moveWait)
		srvmoveSequenceSend("early").start(t, a.moveSend).is(t, "early", http.StatusConflict, srvmoveSequenceNobody)
		r := new(srvmoveSequenceCall).start(t, a.moveReceive)
		srvmoveSequenceSend("on time").start(t, a.moveSend).is(t, "on time", http.StatusNoContent, "")
		r.is(t, "receive", http.StatusOK, "on time")
	})

	srvmoveSequenceRun(t, "receiving too early spoils nothing", func(t *testing.T, a *api) {
		new(srvmoveSequenceCall).start(t, a.moveReceive).is(t, "early", http.StatusNotFound, srvmoveSequenceNothing)
		srvmoveSequenceEmpty(t, a)
		new(srvmoveSequenceCall).start(t, a.moveWait).pending(t, "sender")
		r := new(srvmoveSequenceCall).start(t, a.moveReceive)
		srvmoveSequenceSend("x").start(t, a.moveSend)
		r.is(t, "on time", http.StatusOK, "x")
	})

	srvmoveSequenceRun(t, "a second send while the first is under way", func(t *testing.T, a *api) {
		new(srvmoveSequenceCall).start(t, a.moveWait)
		r := new(srvmoveSequenceCall).start(t, a.moveReceive)
		body, more := io.Pipe()
		first := (&srvmoveSequenceCall{body: body, size: 4}).start(t, a.moveSend)
		io.WriteString(more, "on")
		srvmoveSequenceSend("two").start(t, a.moveSend).is(t, "second", http.StatusConflict, srvmoveSequenceNobody)
		first.pending(t, "first, half sent")
		r.pending(t, "receiver, half sent")
		io.WriteString(more, "ce")
		more.Close()
		synctest.Wait()
		first.is(t, "first", http.StatusNoContent, "")
		r.is(t, "receive", http.StatusOK, "once")
		srvmoveSequenceSend("three").start(t, a.moveSend).is(t, "after the end", http.StatusConflict, srvmoveSequenceNobody)
	})

	srvmoveSequenceRun(t, "a second receiver while the first is served", func(t *testing.T, a *api) {
		new(srvmoveSequenceCall).start(t, a.moveWait)
		first := new(srvmoveSequenceCall).start(t, a.moveReceive)
		new(srvmoveSequenceCall).start(t, a.moveReceive).is(t, "second", http.StatusNotFound, srvmoveSequenceNothing)
		srvmoveSequenceSend("mine").start(t, a.moveSend).is(t, "send", http.StatusNoContent, "")
		first.is(t, "first", http.StatusOK, "mine")
	})

	srvmoveSequenceRun(t, "the same room can be used again afterwards", func(t *testing.T, a *api) {
		for _, data := range []string{"first time", "second"} {
			s := new(srvmoveSequenceCall).start(t, a.moveWait)
			s.pending(t, data+": wait")
			r := new(srvmoveSequenceCall).start(t, a.moveReceive)
			s.is(t, data+": wait", http.StatusOK, "")
			srvmoveSequenceSend(data).start(t, a.moveSend).is(t, data+": send", http.StatusNoContent, "")
			r.is(t, data+": receive", http.StatusOK, data)
			srvmoveSequenceEmpty(t, a)
		}
	})

	srvmoveSequenceRun(t, "two moves at once don't mix", func(t *testing.T, a *api) {
		rooms := []string{srvmoveSequenceRoom, srvmoveSequenceOther}
		var r [2]*srvmoveSequenceCall
		for i, room := range rooms {
			(&srvmoveSequenceCall{room: room}).start(t, a.moveWait)
			r[i] = (&srvmoveSequenceCall{room: room}).start(t, a.moveReceive)
		}
		for i := range rooms { // the later one sends first
			s := srvmoveSequenceSend("for " + rooms[1-i])
			s.room = rooms[1-i]
			s.start(t, a.moveSend).is(t, "send", http.StatusNoContent, "")
			if i == 0 {
				r[0].pending(t, "the other receiver")
			}
		}
		for i, room := range rooms {
			r[i].is(t, "receiver of "+room, http.StatusOK, "for "+room)
		}
	})

	srvmoveSequenceRun(t, "a stale request ending doesn't make the sender look gone", func(t *testing.T, a *api) {
		stale := new(srvmoveSequenceCall).start(t, a.moveWait)
		srvmoveSequenceSleep(time.Second)
		s := new(srvmoveSequenceCall).start(t, a.moveWait) // reconnected
		stale.cancel()
		srvmoveSequenceSleep(moveGrace + 5*time.Second)
		new(srvmoveSequenceCall).start(t, a.moveReceive).pending(t, "receiver")
		s.is(t, "sender", http.StatusOK, "")
	})

	srvmoveSequenceRun(t, "every open request hears that the receiver came", func(t *testing.T, a *api) {
		one := new(srvmoveSequenceCall).start(t, a.moveWait)
		two := new(srvmoveSequenceCall).start(t, a.moveWait)
		new(srvmoveSequenceCall).start(t, a.moveReceive)
		one.is(t, "first request", http.StatusOK, "")
		two.is(t, "second request", http.StatusOK, "")
	})
}

type srvmoveSequencePanics struct{}

func (srvmoveSequencePanics) Read([]byte) (int, error) { panic("broken body") }

func TestSequenceFailures_srvmove(t *testing.T) {
	broken := errors.New("connection lost")
	// Whatever goes wrong half way, the sender is told at once and never "done".
	for _, x := range []struct {
		name     string
		send     *srvmoveSequenceCall
		receive  *srvmoveSequenceCall
		received string
	}{
		{"receiver breaks after three bytes", srvmoveSequenceSend("history"), &srvmoveSequenceCall{breaks: true, room4: 3}, "his"},
		{"the last bytes don't get out", srvmoveSequenceSend("history"), &srvmoveSequenceCall{flushErr: broken}, "history"},
		{"sender's connection breaks", &srvmoveSequenceCall{body: io.MultiReader(strings.NewReader("his"), srvmoveSequenceBroken{broken}), size: 7}, &srvmoveSequenceCall{}, "his"},
		{"sender's data ends early", &srvmoveSequenceCall{body: strings.NewReader("his"), size: 7}, &srvmoveSequenceCall{}, "his"},
	} {
		srvmoveSequenceRun(t, x.name, func(t *testing.T, a *api) {
			new(srvmoveSequenceCall).start(t, a.moveWait)
			r := x.receive.start(t, a.moveReceive)
			s := x.send.start(t, a.moveSend)
			s.is(t, "send", http.StatusConflict, srvmoveSequenceLeft)
			if s.took != 0 {
				t.Errorf("the sender was told after %v", s.took)
			}
			if r.got.String() != x.received || r.h.Get("Content-Length") != "7" {
				t.Errorf("receiver got %q of %s bytes; want %q of 7", r.got.String(), r.h.Get("Content-Length"), x.received)
			}
			srvmoveSequenceEmpty(t, a)
			// The code is used up all the same.
			new(srvmoveSequenceCall).start(t, a.moveReceive).is(t, "trying again", http.StatusNotFound, srvmoveSequenceNothing)
		})
	}

	srvmoveSequenceRun(t, "a crash while passing on frees the sender and the room", func(t *testing.T, a *api) {
		new(srvmoveSequenceCall).start(t, a.moveWait)
		r := new(srvmoveSequenceCall).start(t, a.moveReceive)
		s := (&srvmoveSequenceCall{body: srvmoveSequencePanics{}, size: 5}).start(t, a.moveSend)
		if r.panics != "broken body" {
			t.Errorf("the crash was hidden: %v", r.panics)
		}
		s.is(t, "send", http.StatusConflict, srvmoveSequenceLeft)
		srvmoveSequenceEmpty(t, a)
	})

	srvmoveSequenceRun(t, "receiver leaves before the data comes", func(t *testing.T, a *api) {
		s := new(srvmoveSequenceCall).start(t, a.moveWait)
		r := new(srvmoveSequenceCall).start(t, a.moveReceive)
		s.is(t, "wait", http.StatusOK, "")
		srvmoveSequenceSleep(3 * time.Second)
		r.cancel()
		srvmoveSequenceEmpty(t, a)
		if !r.done.Load() || r.took != 3*time.Second {
			t.Errorf("the receiver's request ended: %v, after %v; want 3s", r.done.Load(), r.took)
		}
		c := srvmoveSequenceSend("x").start(t, a.moveSend)
		c.is(t, "send", http.StatusConflict, srvmoveSequenceNobody)
		if c.took != 0 {
			t.Errorf("the sender was told after %v", c.took)
		}
	})

	srvmoveSequenceRun(t, "the sender never sends", func(t *testing.T, a *api) {
		new(srvmoveSequenceCall).start(t, a.moveWait)
		r := new(srvmoveSequenceCall).start(t, a.moveReceive)
		srvmoveSequenceSleep(moveHold - time.Millisecond)
		r.pending(t, "just before 20 s")
		srvmoveSequenceSleep(time.Millisecond)
		r.is(t, "at 20 s", http.StatusGatewayTimeout, "the other device didn't answer\n")
		srvmoveSequenceSend("x").start(t, a.moveSend).is(t, "sending after all", http.StatusConflict, srvmoveSequenceNobody)
		srvmoveSequenceEmpty(t, a)
	})

	srvmoveSequenceRun(t, "the receiver vanishes just as the sender starts", func(t *testing.T, a *api) {
		// Taken, but its receiver is on its way out and won't collect.
		a.moves.rooms[srvmoveSequenceRoom] = &room{made: time.Now(), taken: true, came: make(chan struct{}), data: make(chan delivery)}
		s := srvmoveSequenceSend("x").start(t, a.moveSend)
		srvmoveSequenceSleep(moveHold)
		s.is(t, "send", http.StatusConflict, srvmoveSequenceLeft)
		if s.took != moveHold {
			t.Errorf("the sender was told after %v; want %v", s.took, moveHold)
		}
	})

	srvmoveSequenceRun(t, "a slow transfer outlasts the wait for it to start", func(t *testing.T, a *api) {
		new(srvmoveSequenceCall).start(t, a.moveWait)
		r := new(srvmoveSequenceCall).start(t, a.moveReceive)
		body, more := io.Pipe()
		s := (&srvmoveSequenceCall{body: body, size: 6}).start(t, a.moveSend)
		for _, part := range []string{"sl", "ow", "ly"} {
			srvmoveSequenceSleep(moveHold)
			s.pending(t, "sender before "+part)
			io.WriteString(more, part)
		}
		more.Close()
		synctest.Wait()
		s.is(t, "send", http.StatusNoContent, "")
		r.is(t, "receive", http.StatusOK, "slowly")
	})
}

type srvmoveSequenceBroken struct{ err error }

func (b srvmoveSequenceBroken) Read([]byte) (int, error) { return 0, b.err }

// srvmoveSequenceLeave ends one of a sender's requests to wait.
func srvmoveSequenceLeave(m *room, now time.Time) {
	m.waiting--
	m.seen = now
}

// srvmoveSequenceAllowed counts the attempts a client has left.
func srvmoveSequenceAllowed(v *movers, client string, now time.Time) (n int) {
	for n <= movesPerHour && v.allow(client, now) == 0 {
		n++
	}
	return n
}

func TestSequenceAllowance_srvmove(t *testing.T) {
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

	t.Run("asking again is free", func(t *testing.T) {
		v := newMovers()
		for i := range 100 {
			m, s, _ := v.enter("a", "x", now)
			if s != 0 {
				t.Fatalf("request %d: got %d", i, s)
			}
			srvmoveSequenceLeave(m, now)
		}
		if n := srvmoveSequenceAllowed(v, "x", now); n != movesPerHour-1 {
			t.Errorf("%d attempts left; want %d", n, movesPerHour-1)
		}
	})
	t.Run("a refused room is free", func(t *testing.T) {
		v := newMovers()
		for i := range maxMovesEach + 40 {
			v.enter(fmt.Sprint(i), "x", now)
		}
		if n := srvmoveSequenceAllowed(v, "x", now); n != movesPerHour-maxMovesEach {
			t.Errorf("%d attempts left; want %d", n, movesPerHour-maxMovesEach)
		}
		if len(v.rooms) != maxMovesEach {
			t.Errorf("%d rooms; want %d", len(v.rooms), maxMovesEach)
		}
	})
	t.Run("whoever waits as told gets in, once", func(t *testing.T) {
		v := newMovers()
		srvmoveSequenceAllowed(v, "x", now)
		later := now.Add(50 * time.Second)
		for i := range 20 { // impatience doesn't make it longer
			if w := v.allow("x", later); w != 70 {
				t.Fatalf("attempt %d after 50 s: wait %d s; want 70", i, w)
			}
		}
		later = later.Add(70 * time.Second)
		if w := v.allow("x", later); w != 0 {
			t.Errorf("after waiting as told: wait %d s more", w)
		}
		if w := v.allow("x", later); w != 120 {
			t.Errorf("a second attempt: wait %d s; want 120", w)
		}
	})
	t.Run("a long absence saves up no more than an hour's worth", func(t *testing.T) {
		v := newMovers()
		v.allow("x", now)
		if n := srvmoveSequenceAllowed(v, "x", now.Add(48*time.Hour)); n != movesPerHour {
			t.Errorf("%d attempts; want %d", n, movesPerHour)
		}
	})

	srvmoveSequenceRun(t, "too many attempts don't use up the code", func(t *testing.T, a *api) {
		s := new(srvmoveSequenceCall).start(t, a.moveWait)
		for i := range movesPerHour {
			c := (&srvmoveSequenceCall{room: srvmoveSequenceOther, from: "192.0.2.9"}).start(t, a.moveReceive)
			c.is(t, fmt.Sprint("wrong code ", i), http.StatusNotFound, srvmoveSequenceNothing)
		}
		c := (&srvmoveSequenceCall{from: "192.0.2.9"}).start(t, a.moveReceive)
		c.is(t, "right code, too late", http.StatusTooManyRequests, "too many at once\n")
		if w := c.h.Get("Retry-After"); w != "120" {
			t.Errorf("Retry-After %q; want 120", w)
		}
		s.pending(t, "sender")
		// The same allowance is for opening rooms.
		o := (&srvmoveSequenceCall{room: srvmoveSequenceOther, from: "192.0.2.9"}).start(t, a.moveWait)
		o.is(t, "opening a room", http.StatusTooManyRequests, "too many at once\n")
		r := (&srvmoveSequenceCall{from: "192.0.2.8"}).start(t, a.moveReceive)
		r.pending(t, "another device")
		s.is(t, "sender", http.StatusOK, "")
	})
}

func TestSequencePlaces_srvmove(t *testing.T) {
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

	t.Run("an abandoned room gives up its place after the grace", func(t *testing.T) {
		v := newMovers()
		for i := range maxMovesEach {
			m, _, _ := v.enter(fmt.Sprint(i), "x", now)
			if i == 0 {
				srvmoveSequenceLeave(m, now)
			}
		}
		if _, s, w := v.enter("new", "x", now.Add(moveGrace-1)); s != http.StatusTooManyRequests || w != 60 {
			t.Errorf("within the grace: got %d, wait %d; want 429, 60", s, w)
		}
		if _, s, _ := v.enter("new", "x", now.Add(moveGrace)); s != 0 {
			t.Errorf("after the grace: got %d", s)
		}
	})
	t.Run("a move under way keeps its place past ten minutes", func(t *testing.T) {
		v := newMovers()
		for i := range maxMovesEach {
			m, _, _ := v.enter(fmt.Sprint(i), "x", now)
			m.taken = true
			srvmoveSequenceLeave(m, now)
		}
		if _, s, _ := v.enter("new", "x", now.Add(moveLife+time.Second)); s != http.StatusTooManyRequests {
			t.Errorf("got %d; want 429", s)
		}
	})
	t.Run("abandoned rooms fill the server until they are swept", func(t *testing.T) {
		v := newMovers()
		for i := range maxRooms {
			if i == maxRooms-1 {
				if _, s, _ := v.enter("last", "y", now); s != 0 {
					t.Errorf("the last place: got %d", s)
				}
				break
			}
			v.rooms[fmt.Sprint(i)] = &room{client: fmt.Sprint("client", i), made: now, seen: now.Add(-moveGrace)}
		}
		if _, s, w := v.enter("new", "x", now); s != http.StatusServiceUnavailable || w != 60 {
			t.Errorf("full: got %d, wait %d; want 503, 60", s, w)
		}
		if _, s, _ := v.enter("7", "client7", now); s != 0 {
			t.Errorf("coming back to a room of a full server: got %d", s)
		}
		v.sweep(now.Add(moveLife))
		if _, s, _ := v.enter("new", "x", now.Add(moveLife)); s != 0 {
			t.Errorf("after the sweep: got %d", s)
		}
	})
	t.Run("rushing in all at once gets no more places", func(t *testing.T) {
		v := newMovers()
		var mu sync.Mutex
		got := map[int]int{}
		var wg sync.WaitGroup
		for i := range 20 {
			wg.Go(func() {
				_, s, _ := v.enter(fmt.Sprint(i), "x", now)
				mu.Lock()
				defer mu.Unlock()
				got[s]++
			})
		}
		wg.Wait()
		if got[0] != maxMovesEach || got[http.StatusTooManyRequests] != 20-maxMovesEach {
			t.Errorf("got %v; want %d let in, the rest 429", got, maxMovesEach)
		}
	})
	t.Run("abandoned rooms can't be saved up and used all at once", func(t *testing.T) {
		v := newMovers()
		for i := range 2 * maxMovesEach { // three, and after the grace three more
			at := now.Add(time.Duration(i/maxMovesEach) * moveGrace)
			m, s, _ := v.enter(fmt.Sprint(i), "x", at)
			if s != 0 {
				t.Fatalf("room %d: got %d", i, s)
			}
			srvmoveSequenceLeave(m, at)
		}
		later, waiting := now.Add(3*moveGrace), 0
		for i := range 2 * maxMovesEach {
			if _, s, _ := v.enter(fmt.Sprint(i), "x", later); s == 0 {
				waiting++
			}
		}
		if waiting != maxMovesEach {
			t.Errorf("one client waits in %d rooms at once; want %d", waiting, maxMovesEach)
		}
	})
}

func TestSequenceSweep_srvmove(t *testing.T) {
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

	t.Run("rooms go at ten minutes, unless in use", func(t *testing.T) {
		v := newMovers()
		v.enter("idle", "x", now)
		m, _, _ := v.enter("moving", "y", now)
		m.taken = true
		v.enter("younger", "z", now.Add(time.Second))
		v.sweep(now.Add(moveLife - 1))
		if len(v.rooms) != 3 {
			t.Errorf("just before: %d rooms; want 3", len(v.rooms))
		}
		v.sweep(now.Add(moveLife))
		if v.rooms["idle"] != nil || v.rooms["moving"] == nil || v.rooms["younger"] == nil {
			t.Errorf("at ten minutes: kept %v; want moving and younger", v.rooms)
		}
	})
	t.Run("addresses go once their allowance is full, not before", func(t *testing.T) {
		v := newMovers()
		v.allow("once", now)
		v.allow("twice", now)
		v.allow("twice", now)
		has := func(c string) bool { _, ok := v.buckets[c]; return ok }
		v.sweep(now.Add(119 * time.Second))
		if !has("once") || !has("twice") {
			t.Errorf("after 119 s: kept %v; want both", v.buckets)
		}
		v.sweep(now.Add(121 * time.Second))
		if has("once") || !has("twice") {
			t.Errorf("after 121 s: kept %v; want only twice", v.buckets)
		}
		// Sweeping mustn't hand out anything either.
		if n := srvmoveSequenceAllowed(v, "twice", now.Add(121*time.Second)); n != movesPerHour-1 {
			t.Errorf("%d attempts left; want %d", n, movesPerHour-1)
		}
	})
	srvmoveSequenceRun(t, "a room swept under a waiting sender does no harm", func(t *testing.T, a *api) {
		new(srvmoveSequenceCall).start(t, a.moveWait).cancel()
		srvmoveSequenceSleep(moveLife - time.Second)
		s := new(srvmoveSequenceCall).start(t, a.moveWait)
		srvmoveSequenceSleep(time.Second)
		a.sweep(time.Now())
		srvmoveSequenceEmpty(t, a)
		new(srvmoveSequenceCall).start(t, a.moveReceive).is(t, "receiver", http.StatusNotFound, srvmoveSequenceNothing)
		srvmoveSequenceSleep(moveHold)
		s.is(t, "sender", http.StatusNoContent, "")
		srvmoveSequenceEmpty(t, a)
	})
}

// With real connections: a cut-off history must never look like a whole one.
func TestSequenceCutOff_srvmove(t *testing.T) {
	for _, part := range []string{"", "hist"} {
		t.Run(fmt.Sprintf("sender hangs up after %d of 7 bytes", len(part)), func(t *testing.T) {
			c := serve(t, Config{}, nil)
			path := "/api/move/" + srvmoveSequenceRoom
			came := make(chan int, 1)
			go func() { came <- c.status(path+"/wait", nil) }()
			c.waitFor(srvmoveSequenceRoom)
			got := make(chan string, 1)
			go func() {
				res, err := http.Post(c.url+path+"/receive", "", nil)
				if err != nil {
					got <- "" // refused outright is fine too
					return
				}
				defer res.Body.Close()
				if b, err := io.ReadAll(res.Body); err == nil {
					got <- fmt.Sprintf("a complete answer, %d %q", res.StatusCode, b)
				} else {
					got <- ""
				}
			}()
			if s := <-came; s != http.StatusOK {
				t.Fatalf("wait: got %d", s)
			}
			conn, err := net.Dial("tcp", strings.TrimPrefix(c.url, "http://"))
			if err != nil {
				t.Fatal(err)
			}
			fmt.Fprintf(conn, "POST %s/send HTTP/1.1\r\nHost: x\r\nContent-Length: 7\r\n\r\n%s", path, part)
			conn.Close()
			if s := <-got; s != "" {
				t.Errorf("receiver got %s", s)
			}
		})
	}
}
