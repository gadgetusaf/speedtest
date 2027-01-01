package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"
)

// The limits are written out here as the README and the comments promise them,
// not taken from the constants, so that a changed constant is noticed too.

const srvmoveRulesRoom = "0123456789abcdef0123456789abcdef"

var srvmoveRulesNow = time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

// srvmoveRulesAnswer records one answer, and when it came.
type srvmoveRulesAnswer struct {
	h           http.Header
	status      int
	body        bytes.Buffer
	flushErr    error
	read, write time.Time // deadlines
	took        time.Duration
	done        chan struct{}
	leave       context.CancelFunc
}

func (w *srvmoveRulesAnswer) Header() http.Header { return w.h }
func (w *srvmoveRulesAnswer) WriteHeader(s int) {
	if w.status == 0 {
		w.status = s
	}
}
func (w *srvmoveRulesAnswer) Write(b []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	return w.body.Write(b)
}
func (w *srvmoveRulesAnswer) FlushError() error                  { return w.flushErr }
func (w *srvmoveRulesAnswer) SetReadDeadline(t time.Time) error  { w.read = t; return nil }
func (w *srvmoveRulesAnswer) SetWriteDeadline(t time.Time) error { w.write = t; return nil }

// is waits for the answer and checks all of it but the headers.
func (w *srvmoveRulesAnswer) is(t *testing.T, who string, status int, body string) {
	t.Helper()
	<-w.done
	if w.status != status || w.body.String() != body {
		t.Errorf("%s: got %d %q, want %d %q", who, w.status, w.body.String(), status, body)
	}
}

type srvmoveRulesAsk struct {
	room, from, forwarded string
	body                  io.Reader
	size                  int64
	flushErr              error
}

// srvmoveRulesStart sends a request to the handler, and doesn't wait for the answer.
func srvmoveRulesStart(t *testing.T, f http.HandlerFunc, q srvmoveRulesAsk) *srvmoveRulesAnswer {
	ctx, leave := context.WithCancel(t.Context())
	r, err := http.NewRequestWithContext(ctx, "POST", "/", q.body)
	if err != nil {
		t.Fatal(err)
	}
	if q.room == "" {
		q.room = srvmoveRulesRoom
	}
	if q.from == "" {
		q.from = "192.0.2.1:1000"
	}
	if q.forwarded != "" {
		r.Header.Set("X-Forwarded-For", q.forwarded)
	}
	r.SetPathValue("room", q.room)
	r.RemoteAddr, r.ContentLength = q.from, q.size
	w := &srvmoveRulesAnswer{h: http.Header{}, flushErr: q.flushErr, done: make(chan struct{}), leave: leave}
	begun := time.Now()
	go func() {
		defer close(w.done)
		defer leave()
		f(w, r)
		w.took = time.Since(begun)
	}()
	return w
}

func srvmoveRulesText(s string) srvmoveRulesAsk {
	return srvmoveRulesAsk{body: strings.NewReader(s), size: int64(len(s))}
}

// srvmoveRulesCase runs a case on a fake clock, with a server of its own.
func srvmoveRulesCase(t *testing.T, name string, f func(t *testing.T, a *api)) {
	t.Run(name, func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) { f(t, &api{registry: newRegistry(Limits{})}) })
	})
}

func srvmoveRulesEnter(t *testing.T, v *movers, name, client string, now time.Time, status, wait int) *room {
	t.Helper()
	m, s, w := v.enter(name, client, now)
	if s != status || w != wait || (m != nil) != (status == 0) {
		t.Errorf("room %q for %q: got room %t, status %d, wait %d; want status %d, wait %d", name, client, m != nil, s, w, status, wait)
	}
	return m
}

func TestRulesRoomLive_srvmove(t *testing.T) {
	now := srvmoveRulesNow
	for _, c := range []struct {
		name string
		room room
		want bool
	}{
		{"waiting until just before 10 minutes", room{made: now.Add(-10*time.Minute + 1), waiting: 1}, true},
		{"too old at 10 minutes though still waiting", room{made: now.Add(-10 * time.Minute), waiting: 1}, false},
		{"waiting longer than the grace since a reconnect", room{made: now.Add(-time.Minute), seen: now.Add(-30 * time.Second), waiting: 1}, true},
		{"gone for just under 10 seconds", room{made: now.Add(-time.Minute), seen: now.Add(-10*time.Second + 1)}, true},
		{"being passed on after its 10 minutes", room{made: now.Add(-11 * time.Minute), seen: now.Add(-time.Minute), taken: true}, true},
	} {
		if got := c.room.live(now); got != c.want {
			t.Errorf("%s: live is %t, want %t", c.name, got, c.want)
		}
	}
}

func TestRulesPlaces_srvmove(t *testing.T) {
	now := srvmoveRulesNow
	// fill adds rooms of different clients, without using enter.
	fill := func(v *movers, n int, r room) {
		for i := range n {
			c := r
			c.client = fmt.Sprint("other", i)
			v.rooms[fmt.Sprint("filled", i)] = &c
		}
	}
	waiting := room{made: now, waiting: 1}

	t.Run("the 50th on the server gets in and the 51st doesn't", func(t *testing.T) {
		v := newMovers()
		fill(v, 49, waiting)
		srvmoveRulesEnter(t, v, "50th", "a", now, 0, 0)
		srvmoveRulesEnter(t, v, "51st", "b", now, 503, 60)
		if len(v.rooms) != 50 {
			t.Errorf("%d rooms, want 50", len(v.rooms))
		}
	})
	t.Run("moves under way count for the server", func(t *testing.T) {
		v := newMovers()
		fill(v, 50, room{made: now.Add(-time.Hour), taken: true})
		srvmoveRulesEnter(t, v, "new", "a", now, 503, 60)
	})
	t.Run("expired rooms take no place", func(t *testing.T) {
		v := newMovers()
		fill(v, 50, room{made: now.Add(-10 * time.Minute), waiting: 1})
		srvmoveRulesEnter(t, v, "new", "a", now, 0, 0)
	})
	t.Run("at most 1000 rooms with abandoned ones", func(t *testing.T) {
		v := newMovers()
		fill(v, 999, room{made: now.Add(-time.Minute), seen: now.Add(-time.Minute)})
		srvmoveRulesEnter(t, v, "1000th", "a", now, 0, 0)
		srvmoveRulesEnter(t, v, "1001st", "b", now, 503, 60)
	})
	t.Run("a sender gets back into its room on a full server", func(t *testing.T) {
		v := newMovers()
		mine := srvmoveRulesEnter(t, v, "mine", "a", now, 0, 0)
		fill(v, 49, waiting)
		if back := srvmoveRulesEnter(t, v, "mine", "a", now, 0, 0); back != mine {
			t.Error("came back to a different room")
		}
		if mine.waiting != 2 {
			t.Errorf("%d waiting, want 2", mine.waiting)
		}
	})
	t.Run("a client with 3 rooms hears that, unless the server is full", func(t *testing.T) {
		v := newMovers()
		for i := range 3 {
			srvmoveRulesEnter(t, v, fmt.Sprint("mine", i), "a", now, 0, 0)
		}
		srvmoveRulesEnter(t, v, "4th", "a", now, 429, 60)
		fill(v, 47, waiting)
		srvmoveRulesEnter(t, v, "4th", "a", now, 503, 60)
	})
	t.Run("an abandoned room frees the client's place", func(t *testing.T) {
		v := newMovers()
		var last *room
		for i := range 3 {
			last = srvmoveRulesEnter(t, v, fmt.Sprint("mine", i), "a", now, 0, 0)
		}
		last.waiting, last.seen = 0, now
		srvmoveRulesEnter(t, v, "4th", "a", now.Add(10*time.Second-1), 429, 60)
		srvmoveRulesEnter(t, v, "4th", "a", now.Add(10*time.Second), 0, 0)
	})
	t.Run("an old room still lets in the sender of a move under way", func(t *testing.T) {
		v := newMovers()
		m := srvmoveRulesEnter(t, v, "mine", "a", now, 0, 0)
		srvmoveRulesEnter(t, v, "mine", "a", now.Add(10*time.Minute-1), 0, 0)
		m.taken = true
		srvmoveRulesEnter(t, v, "mine", "a", now.Add(10*time.Minute), 0, 0)
	})
	t.Run("saved up rooms can't all be used at once", func(t *testing.T) {
		v := newMovers()
		at := now
		for i := range 30 {
			if m, _, _ := v.enter(fmt.Sprint(i), "a", at); m != nil {
				m.waiting, m.seen = 0, at
			}
			at = at.Add(10 * time.Second)
		}
		for i := range 30 {
			v.enter(fmt.Sprint(i), "a", at)
		}
		n := 0
		for _, m := range v.rooms {
			if m.live(at) {
				n++
			}
		}
		if n != 3 {
			t.Errorf("one client is waiting in %d rooms at once, want 3", n)
		}
	})
}

func TestRulesAllowance_srvmove(t *testing.T) {
	now := srvmoveRulesNow
	use := func(t *testing.T, v *movers, client string, n int, now time.Time) {
		t.Helper()
		for i := range n {
			if w := v.allow(client, now); w != 0 {
				t.Fatalf("attempt %d of %q has to wait %d s", i+1, client, w)
			}
		}
	}
	t.Run("the wait is rounded up to whole seconds", func(t *testing.T) {
		for _, c := range []struct {
			after time.Duration
			want  int
		}{
			{100 * time.Millisecond, 120}, {time.Second, 119}, {60500 * time.Millisecond, 60}, {119900 * time.Millisecond, 1}, {120 * time.Second, 0},
		} {
			v := newMovers()
			use(t, v, "a", 30, now)
			if got := v.allow("a", now.Add(c.after)); got != c.want {
				t.Errorf("%v after the last: wait %d s, want %d", c.after, got, c.want)
			}
		}
	})
	t.Run("who waits as told gets in", func(t *testing.T) {
		v := newMovers()
		use(t, v, "a", 30, now)
		at := now
		for i := range 500 {
			at = at.Add(time.Duration(i*37%1000) * time.Millisecond)
			if w := v.allow("a", at); w > 0 {
				at = at.Add(time.Duration(w) * time.Second)
				if again := v.allow("a", at); again != 0 {
					t.Fatalf("round %d: told to wait %d s, then %d s more", i, w, again)
				}
			}
		}
	})
	t.Run("a quiet week saves up no more than 30", func(t *testing.T) {
		v := newMovers()
		use(t, v, "a", 1, now)
		later := now.Add(7 * 24 * time.Hour)
		use(t, v, "a", 30, later)
		if w := v.allow("a", later); w != 120 {
			t.Errorf("the 31st waits %d s, want 120", w)
		}
	})
	t.Run("only new rooms count, not refusals or coming back", func(t *testing.T) {
		v := newMovers()
		for i := range 3 {
			srvmoveRulesEnter(t, v, fmt.Sprint(i), "a", now, 0, 0)
		}
		for range 40 {
			srvmoveRulesEnter(t, v, "0", "a", now, 0, 0)
			v.rooms["0"].waiting-- // only a few may wait there at once
			srvmoveRulesEnter(t, v, "4th", "a", now, 429, 60)
		}
		use(t, v, "a", 27, now)
		if w := v.allow("a", now); w != 120 {
			t.Errorf("after 3 rooms and 27 attempts: wait %d s, want 120", w)
		}
	})
	t.Run("without allowance a new room is refused with the real wait", func(t *testing.T) {
		v := newMovers()
		use(t, v, "a", 30, now)
		srvmoveRulesEnter(t, v, "new", "a", now.Add(30*time.Second), 429, 90)
		if len(v.rooms) != 0 {
			t.Errorf("%d rooms made, want none", len(v.rooms))
		}
	})
}

func TestRulesSweep_srvmove(t *testing.T) {
	now := srvmoveRulesNow
	t.Run("an address is forgotten once its allowance is full", func(t *testing.T) {
		v := newMovers()
		v.allow("a", now)
		v.sweep(now.Add(119 * time.Second))
		if len(v.buckets) != 1 {
			t.Error("forgotten after 119 s, too early")
		}
		v.sweep(now.Add(120 * time.Second))
		if len(v.buckets) != 0 {
			t.Error("still kept after 120 s")
		}
	})
	t.Run("rooms go at 10 minutes, except moves under way", func(t *testing.T) {
		v := newMovers()
		v.rooms["left"] = &room{made: now, seen: now}
		v.rooms["moving"] = &room{made: now, taken: true}
		v.sweep(now.Add(10*time.Minute - 1))
		if len(v.rooms) != 2 {
			t.Errorf("%d rooms just before 10 minutes, want 2", len(v.rooms))
		}
		v.sweep(now.Add(10 * time.Minute))
		if len(v.rooms) != 1 || v.rooms["moving"] == nil {
			t.Errorf("at 10 minutes: %v, want only the one moving", v.rooms)
		}
	})
}

func TestRulesRoomNames_srvmove(t *testing.T) {
	for _, c := range []struct{ name, room string }{
		{"31 characters", strings.Repeat("a", 31)},
		{"the character before 0", "/" + strings.Repeat("a", 31)},
		{"the character after 9", ":" + strings.Repeat("a", 31)},
		{"the character before a", "`" + strings.Repeat("a", 31)},
		{"only the last one wrong", strings.Repeat("a", 31) + "g"},
		{"32 bytes of accented letters", strings.Repeat("é", 16)},
	} {
		srvmoveRulesCase(t, c.name, func(t *testing.T, a *api) {
			for who, f := range map[string]http.HandlerFunc{"wait": a.moveWait, "send": a.moveSend, "receive": a.moveReceive} {
				q := srvmoveRulesText("x")
				q.room = c.room
				srvmoveRulesStart(t, f, q).is(t, who+" "+c.room, 400, "not a room\n")
			}
			if len(a.moves.rooms)+len(a.moves.buckets) != 0 {
				t.Errorf("%q left %d rooms and %d clients", c.room, len(a.moves.rooms), len(a.moves.buckets))
			}
		})
	}
}

func TestRulesWait_srvmove(t *testing.T) {
	srvmoveRulesCase(t, "asks to come back after 20 seconds", func(t *testing.T, a *api) {
		w := srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		w.is(t, "wait", 204, "")
		if w.took != 20*time.Second {
			t.Errorf("answered after %v, want 20s", w.took)
		}
	})
	srvmoveRulesCase(t, "answers the moment the receiver comes, and again if that got lost", func(t *testing.T, a *api) {
		w := srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		time.Sleep(7 * time.Second)
		got := srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{})
		w.is(t, "first wait", 200, "")
		if w.took != 7*time.Second {
			t.Errorf("answered after %v, want 7s", w.took)
		}
		again := srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		again.is(t, "second wait", 200, "")
		if again.took != 0 {
			t.Errorf("second wait took %v, want none", again.took)
		}
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("x")).is(t, "send", 204, "")
		got.is(t, "receive", 200, "x")
	})
	srvmoveRulesCase(t, "says when the code is too old", func(t *testing.T, a *api) {
		for i := range 30 { // 30 times 20 seconds
			srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{}).is(t, fmt.Sprint("wait ", i), 204, "")
		}
		w := srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		w.is(t, "after 10 minutes", 410, "this code is too old\n")
		if v := w.h.Get("Retry-After"); v != "" {
			t.Errorf("Retry-After %q for a code that won't work again", v)
		}
	})
	srvmoveRulesCase(t, "a code runs out in the middle of a wait", func(t *testing.T, a *api) {
		srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{}).is(t, "first wait", 204, "")
		time.Sleep(9*time.Minute + 30*time.Second)
		w := srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{}) // at 9:50
		time.Sleep(10 * time.Second)
		srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{}).is(t, "receive at 10:00", 404, "nothing is waiting under this code\n")
		w.is(t, "wait", 204, "")
	})
	srvmoveRulesCase(t, "a sender who drops off has just under 10 seconds from then", func(t *testing.T, a *api) {
		w := srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		time.Sleep(15 * time.Second)
		w.leave()
		w.is(t, "dropped wait", 0, "")
		time.Sleep(10*time.Second - 1)
		got := srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{})
		synctest.Wait()
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("x")).is(t, "send", 204, "")
		got.is(t, "receive", 200, "x")
	})
	srvmoveRulesCase(t, "an old connection closing late doesn't end the new one", func(t *testing.T, a *api) {
		old := srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		time.Sleep(2 * time.Second)
		w := srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		time.Sleep(time.Second)
		old.leave()
		time.Sleep(15 * time.Second) // more than the grace
		srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{})
		w.is(t, "new wait", 200, "")
	})
	srvmoveRulesCase(t, "carries on after a phone's screen was off for 5 minutes", func(t *testing.T, a *api) {
		w := srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		synctest.Wait()
		w.leave()
		time.Sleep(5 * time.Minute)
		a.sweep(time.Now())
		w = srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		w.is(t, "wait", 204, "")
		time.Sleep(4*time.Minute + 40*time.Second) // the 10 minutes run from the start, not from the return
		srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{}).is(t, "wait at 10:00", 410, "this code is too old\n")
	})
	srvmoveRulesCase(t, "the page's own time limit leaves room for the answer", func(t *testing.T, _ *api) {
		h, _ := newHandler(fstest.MapFS{}, Config{})
		w := srvmoveRulesStart(t, func(w http.ResponseWriter, r *http.Request) {
			r.URL.Path = "/api/move/" + srvmoveRulesRoom + "/wait"
			h.ServeHTTP(w, r)
		}, srvmoveRulesAsk{})
		w.is(t, "wait", 204, "")
		if left := time.Until(w.write); left < 5*time.Second {
			t.Errorf("%v left to answer, want 5s or more", left)
		}
	})
}

func TestRulesRefusals_srvmove(t *testing.T) {
	check := func(t *testing.T, w *srvmoveRulesAnswer, who string, status int, wait string) {
		t.Helper()
		w.is(t, who, status, "too many at once\n")
		if got := w.h.Get("Retry-After"); got != wait {
			t.Errorf("%s: Retry-After %q, want %q", who, got, wait)
		}
	}
	srvmoveRulesCase(t, "a full server says so as 503 with a wait", func(t *testing.T, a *api) {
		for i := range 50 {
			a.moves.rooms[fmt.Sprint(i)] = &room{taken: true}
		}
		check(t, srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{}), "wait", 503, "60")
	})
	srvmoveRulesCase(t, "wrong codes and new rooms share 30 an hour", func(t *testing.T, a *api) {
		w := srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		synctest.Wait()
		wrong := srvmoveRulesAsk{room: strings.Repeat("0", 32)}
		for i := range 29 {
			srvmoveRulesStart(t, a.moveReceive, wrong).is(t, fmt.Sprint("wrong code ", i+1), 404, "nothing is waiting under this code\n")
		}
		// Even the right code is refused now, but not used up.
		check(t, srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{}), "receive", 429, "120")
		srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{from: "192.0.2.2:1"})
		w.is(t, "wait", 200, "")
	})
	srvmoveRulesCase(t, "visitors behind our proxy are told apart, a home's IPv6 addresses aren't", func(t *testing.T, a *api) {
		a.trustProxy = true
		ask := func(n int, from string) *srvmoveRulesAnswer {
			w := srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{room: fmt.Sprintf("%032x", n), forwarded: from})
			synctest.Wait()
			return w
		}
		ask(1, "2001:db8::1")
		ask(2, "2001:db8::2")
		ask(3, "2001:db8::3")
		check(t, ask(4, "2001:db8::4"), "same home", 429, "60")
		ask(5, "2001:db8:0:1::1").is(t, "another home", 204, "")
	})
}

func TestRulesSend_srvmove(t *testing.T) {
	const tooBig, nobody, left = "too big, or of unknown size\n", "nobody is waiting for this\n", "the other device left\n"
	// meet brings a sender and a receiver together.
	meet := func(t *testing.T, a *api, q srvmoveRulesAsk) *srvmoveRulesAnswer {
		srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		synctest.Wait()
		got := srvmoveRulesStart(t, a.moveReceive, q)
		synctest.Wait()
		return got
	}
	srvmoveRulesCase(t, "nothing at all is refused, and one byte is enough", func(t *testing.T, a *api) {
		got := meet(t, a, srvmoveRulesAsk{})
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("")).is(t, "0 bytes", 413, tooBig)
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("x")).is(t, "1 byte", 204, "")
		got.is(t, "receive", 200, "x")
	})
	srvmoveRulesCase(t, "the receiver is told the size and that it's data", func(t *testing.T, a *api) {
		got := meet(t, a, srvmoveRulesAsk{})
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("<html>hello")).is(t, "send", 204, "")
		<-got.done
		if ty, n := got.h.Get("Content-Type"), got.h.Get("Content-Length"); ty != "application/octet-stream" || n != "11" {
			t.Errorf("got type %q and length %q, want application/octet-stream and 11", ty, n)
		}
	})
	srvmoveRulesCase(t, "sending too early does no harm", func(t *testing.T, a *api) {
		srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		synctest.Wait()
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("early")).is(t, "early send", 409, nobody)
		got := srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{})
		synctest.Wait()
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("late")).is(t, "send", 204, "")
		got.is(t, "receive", 200, "late")
	})
	srvmoveRulesCase(t, "a second send can't mix into the first", func(t *testing.T, a *api) {
		got := meet(t, a, srvmoveRulesAsk{})
		r, w := io.Pipe()
		first := srvmoveRulesStart(t, a.moveSend, srvmoveRulesAsk{body: r, size: 5})
		io.WriteString(w, "fi")
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("other")).is(t, "second send", 409, nobody)
		io.WriteString(w, "rst")
		w.Close()
		first.is(t, "first send", 204, "")
		got.is(t, "receive", 200, "first")
	})
	srvmoveRulesCase(t, "gives up after 20 seconds if the receiver has vanished", func(t *testing.T, a *api) {
		a.moves.rooms[srvmoveRulesRoom] = &room{taken: true, data: make(chan delivery)}
		w := srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("x"))
		w.is(t, "send", 409, left)
		if w.took != 20*time.Second {
			t.Errorf("gave up after %v, want 20s", w.took)
		}
	})
	srvmoveRulesCase(t, "data that ends early isn't called a success", func(t *testing.T, a *api) {
		got := meet(t, a, srvmoveRulesAsk{})
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesAsk{body: strings.NewReader("hel"), size: 5}).is(t, "send", 409, left)
		<-got.done
		if n := got.h.Get("Content-Length"); n != "5" {
			t.Errorf("the receiver was promised %q bytes, want 5, to see that some are missing", n)
		}
	})
	srvmoveRulesCase(t, "data stuck on its way out isn't called a success", func(t *testing.T, a *api) {
		meet(t, a, srvmoveRulesAsk{flushErr: errors.New("connection reset")})
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("hello")).is(t, "send", 409, left)
	})
	srvmoveRulesCase(t, "both sides get 2 minutes for the data", func(t *testing.T, a *api) {
		begun := time.Now()
		got := meet(t, a, srvmoveRulesAsk{})
		time.Sleep(5 * time.Second)
		w := srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("x"))
		w.is(t, "send", 204, "")
		<-got.done
		for _, c := range []struct {
			who  string
			got  time.Time
			want time.Duration
		}{
			{"sender reading", w.read, 125 * time.Second}, {"sender writing", w.write, 125 * time.Second},
			// The receiver may first have to wait 20 seconds for the sender.
			{"receiver reading", got.read, 140 * time.Second}, {"receiver writing", got.write, 140 * time.Second},
		} {
			if d := c.got.Sub(begun); d != c.want {
				t.Errorf("%s may go on until %v after the start, want %v", c.who, d, c.want)
			}
		}
	})
}

func TestRulesReceive_srvmove(t *testing.T) {
	const nothing = "nothing is waiting under this code\n"
	srvmoveRulesCase(t, "wrong, used, old and abandoned codes look the same", func(t *testing.T, a *api) {
		now := time.Now()
		names := map[string]string{"wrong": strings.Repeat("0", 32), "used": strings.Repeat("1", 32), "old": strings.Repeat("2", 32), "abandoned": strings.Repeat("3", 32)}
		a.moves.rooms[names["used"]] = &room{made: now, waiting: 1, taken: true}
		a.moves.rooms[names["old"]] = &room{made: now.Add(-10 * time.Minute), waiting: 1}
		a.moves.rooms[names["abandoned"]] = &room{made: now.Add(-time.Minute), seen: now.Add(-10 * time.Second)}
		var first string
		for _, why := range []string{"wrong", "used", "old", "abandoned"} {
			w := srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{room: names[why]})
			w.is(t, why, 404, nothing)
			if h := fmt.Sprint(w.h, w.took); first == "" {
				first = h
			} else if h != first {
				t.Errorf("%s: headers and time %s differ from a wrong code's %s", why, h, first)
			}
		}
	})
	srvmoveRulesCase(t, "gives up after 20 seconds without data", func(t *testing.T, a *api) {
		srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		time.Sleep(3 * time.Second)
		w := srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{})
		w.is(t, "receive", 504, "the other device didn't answer\n")
		if w.took != 20*time.Second {
			t.Errorf("gave up after %v, want 20s", w.took)
		}
	})
	srvmoveRulesCase(t, "a receiver who leaves has used up the code", func(t *testing.T, a *api) {
		srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		synctest.Wait()
		w := srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{})
		synctest.Wait()
		w.leave()
		w.is(t, "receive", 0, "")
		srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{}).is(t, "receive again", 404, nothing)
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("x")).is(t, "send", 409, "nobody is waiting for this\n")
	})
	srvmoveRulesCase(t, "nothing about a move is logged", func(t *testing.T, a *api) {
		var out bytes.Buffer
		before := log.Writer()
		log.SetOutput(&out)
		defer log.SetOutput(before)
		srvmoveRulesStart(t, a.moveWait, srvmoveRulesAsk{})
		synctest.Wait()
		got := srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{})
		synctest.Wait()
		srvmoveRulesStart(t, a.moveSend, srvmoveRulesText("private")).is(t, "send", 204, "")
		got.is(t, "receive", 200, "private")
		srvmoveRulesStart(t, a.moveReceive, srvmoveRulesAsk{}).is(t, "used code", 404, nothing)
		if out.Len() > 0 {
			t.Errorf("logged %q", out.String())
		}
	})
}
