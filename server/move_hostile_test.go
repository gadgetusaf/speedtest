package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"
)

const (
	srvmoveHostileRoom   = "0123456789abcdef0123456789abcdef"
	srvmoveHostileSender = "192.0.2.1:1000"
	srvmoveHostileOther  = "198.51.100.7:2000"
)

// srvmoveHostileKit calls the handlers directly, inside a synctest bubble.
type srvmoveHostileKit struct {
	t *testing.T
	*api
}

func srvmoveHostileBubble(t *testing.T, f func(k srvmoveHostileKit)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		f(srvmoveHostileKit{t, &api{registry: newRegistry(Limits{})}})
	})
}

func srvmoveHostileRequest(ctx context.Context, room, from string, body io.Reader, size int64) *http.Request {
	r := httptest.NewRequestWithContext(ctx, "POST", "/", body)
	r.SetPathValue("room", room)
	r.RemoteAddr = from
	r.ContentLength = size
	return r
}

func (k srvmoveHostileKit) wait(room string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	k.moveWait(w, srvmoveHostileRequest(k.t.Context(), room, srvmoveHostileSender, nil, 0))
	return w
}

func (k srvmoveHostileKit) send(room, data string) *httptest.ResponseRecorder {
	return k.sendRaw(room, strings.NewReader(data), int64(len(data)))
}

func (k srvmoveHostileKit) sendRaw(room string, body io.Reader, size int64) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	k.moveSend(w, srvmoveHostileRequest(k.t.Context(), room, srvmoveHostileSender, body, size))
	return w
}

func (k srvmoveHostileKit) receive(room, from string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	k.moveReceive(w, srvmoveHostileRequest(k.t.Context(), room, from, nil, 0))
	return w
}

// later runs f in the background until it has nothing to do but wait.
func (k srvmoveHostileKit) later(f func() *httptest.ResponseRecorder) <-chan *httptest.ResponseRecorder {
	c := make(chan *httptest.ResponseRecorder, 1)
	go func() { c <- f() }()
	synctest.Wait()
	return c
}

// meet brings a sender and a receiver together, and returns the receiver's answer to come.
func (k srvmoveHostileKit) meet(room string) <-chan *httptest.ResponseRecorder {
	k.t.Helper()
	sender := k.later(func() *httptest.ResponseRecorder { return k.wait(room) })
	got := k.later(func() *httptest.ResponseRecorder { return k.receive(room, srvmoveHostileOther) })
	if w := <-sender; w.Code != 200 {
		k.t.Fatalf("the sender was told %d, not that someone came", w.Code)
	}
	return got
}

func (k srvmoveHostileKit) want(what string, w *httptest.ResponseRecorder, status int, body string) {
	k.t.Helper()
	if w.Code != status || w.Body.String() != body {
		k.t.Errorf("%s: got %d %.80q, want %d %.80q", what, w.Code, w.Body.String(), status, body)
	}
}

func (k srvmoveHostileKit) noRooms() {
	k.t.Helper()
	synctest.Wait()
	if n := len(k.moves.rooms); n != 0 {
		k.t.Errorf("%d rooms left", n)
	}
}

func TestHostile_srvmoveRoomNames(t *testing.T) {
	hex := srvmoveHostileRoom
	for what, name := range map[string]string{
		"empty":                       "",
		"one short":                   hex[:31],
		"slash, just before 0":        hex[:15] + "/" + hex[16:],
		"colon, just after 9":         hex[:15] + ":" + hex[16:],
		"backtick, just before a":     hex[:15] + "`" + hex[16:],
		"only the last letter is bad": hex[:31] + "g",
		"newline at the end":          hex[:31] + "\n",
		"32 full-width digits":        strings.Repeat("\uff11", 32),
	} {
		t.Run(what, func(t *testing.T) {
			srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
				k.want("wait", k.wait(name), 400, "not a room\n")
				k.want("send", k.send(name, "x"), 400, "not a room\n")
				k.want("receive", k.receive(name, srvmoveHostileOther), 400, "not a room\n")
				k.noRooms()
				if n := len(k.moves.buckets); n != 0 {
					t.Errorf("%q used up an allowance", name)
				}
			})
		})
	}
}

// A send that is refused for its size must leave the place for a proper one.
func TestHostile_srvmoveRefusedSizes(t *testing.T) {
	for what, size := range map[string]int64{"empty": 0, "unknown": -1} {
		t.Run(what, func(t *testing.T) {
			srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
				got := k.meet(srvmoveHostileRoom)
				bad := k.later(func() *httptest.ResponseRecorder {
					return k.sendRaw(srvmoveHostileRoom, strings.NewReader(""), size)
				})
				k.want("bad size", <-bad, 413, "too big, or of unknown size\n")
				k.want("proper send", k.send(srvmoveHostileRoom, "history"), 204, "")
				k.want("receiver", <-got, 200, "history")
			})
		})
	}
}

func TestHostile_srvmoveSingleByte(t *testing.T) {
	srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
		got := k.meet(srvmoveHostileRoom)
		k.want("sender", k.send(srvmoveHostileRoom, "\x00"), 204, "")
		k.want("receiver", <-got, 200, "\x00")
		k.noRooms()
	})
}

type srvmoveHostileBadFlush struct{ *httptest.ResponseRecorder }

func (srvmoveHostileBadFlush) FlushError() error { return errors.New("connection reset") }

type srvmoveHostilePanic struct{}

func (srvmoveHostilePanic) Read([]byte) (int, error) { panic("srvmoveHostile") }

// The sender must never be told that all is well when it isn't.
func TestHostile_srvmoveNotAllPassed(t *testing.T) {
	const left = "the other device left\n"
	t.Run("data ends early without an error", func(t *testing.T) {
		srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
			got := k.meet(srvmoveHostileRoom)
			k.want("sender", k.sendRaw(srvmoveHostileRoom, strings.NewReader("hist"), 7), 409, left)
			if h := (<-got).Header().Get("Content-Length"); h != "7" {
				t.Errorf("receiver was promised %q bytes, so can't see that 3 of 7 are missing", h)
			}
			k.noRooms()
		})
	})
	t.Run("last bytes can't be flushed", func(t *testing.T) {
		srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
			k.later(func() *httptest.ResponseRecorder { return k.wait(srvmoveHostileRoom) })
			go k.moveReceive(srvmoveHostileBadFlush{httptest.NewRecorder()},
				srvmoveHostileRequest(k.t.Context(), srvmoveHostileRoom, srvmoveHostileOther, nil, 0))
			synctest.Wait()
			k.want("sender", k.send(srvmoveHostileRoom, "history"), 409, left)
			k.noRooms()
		})
	})
	t.Run("receiving panics", func(t *testing.T) {
		srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
			k.later(func() *httptest.ResponseRecorder { return k.wait(srvmoveHostileRoom) })
			go func() {
				defer func() { recover() }() // as net/http does
				k.receive(srvmoveHostileRoom, srvmoveHostileOther)
			}()
			synctest.Wait()
			k.want("sender", k.sendRaw(srvmoveHostileRoom, srvmoveHostilePanic{}, 7), 409, left)
			k.noRooms()
		})
	})
	t.Run("receiver vanished just before the data", func(t *testing.T) {
		srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
			m, _, _ := k.moves.enter(srvmoveHostileRoom, "a", time.Now())
			m.taken = true // and nobody reads m.data
			start := time.Now()
			k.want("sender", k.send(srvmoveHostileRoom, "history"), 409, left)
			if d := time.Since(start); d != 20*time.Second {
				t.Errorf("gave up after %v, not 20s", d)
			}
		})
	})
}

func TestHostile_srvmoveReceiverHangsUp(t *testing.T) {
	srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
		sender := k.later(func() *httptest.ResponseRecorder { return k.wait(srvmoveHostileRoom) })
		ctx, cancel := context.WithCancel(k.t.Context())
		go k.moveReceive(httptest.NewRecorder(), srvmoveHostileRequest(ctx, srvmoveHostileRoom, srvmoveHostileOther, nil, 0))
		k.want("waiting sender", <-sender, 200, "")
		cancel()
		k.noRooms() // at once, not after the 20 s hold
		k.want("sending after that", k.send(srvmoveHostileRoom, "history"), 409, "nobody is waiting for this\n")
	})
}

func TestHostile_srvmoveSecondSend(t *testing.T) {
	srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
		got := k.meet(srvmoveHostileRoom)
		body, feed := io.Pipe()
		first := k.later(func() *httptest.ResponseRecorder { return k.sendRaw(srvmoveHostileRoom, body, 7) })
		io.WriteString(feed, "his")
		k.want("intruder", k.send(srvmoveHostileRoom, "forged!"), 409, "nobody is waiting for this\n")
		io.WriteString(feed, "tory")
		feed.Close()
		k.want("first sender", <-first, 204, "")
		k.want("receiver", <-got, 200, "history")
	})
}

func TestHostile_srvmoveSendTooSoon(t *testing.T) {
	srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
		sender := k.later(func() *httptest.ResponseRecorder { return k.wait(srvmoveHostileRoom) })
		early := k.later(func() *httptest.ResponseRecorder { return k.send(srvmoveHostileRoom, "early") })
		k.want("before anyone came", <-early, 409, "nobody is waiting for this\n")
		got := k.later(func() *httptest.ResponseRecorder { return k.receive(srvmoveHostileRoom, srvmoveHostileOther) })
		k.want("waiting sender", <-sender, 200, "")
		k.want("sender", k.send(srvmoveHostileRoom, "history"), 204, "")
		k.want("receiver", <-got, 200, "history")
	})
}

// Someone trying codes learns nothing from how they are refused.
func TestHostile_srvmoveRefusalsLookTheSame(t *testing.T) {
	srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
		name := func(c string) string { return strings.Repeat(c, 32) }
		now := time.Now()
		k.moves.rooms[name("a")] = &room{made: now, seen: now.Add(-moveGrace)}
		k.moves.rooms[name("b")] = &room{made: now.Add(-moveLife), waiting: 1}
		k.moves.rooms[name("c")] = &room{made: now, waiting: 1, taken: true}
		for what, code := range map[string]string{"abandoned": name("a"), "too old": name("b"), "being used": name("c"), "wrong": name("d")} {
			w := k.receive(code, srvmoveHostileOther)
			k.want(what, w, 404, "nothing is waiting under this code\n")
			if len(w.Header()) != 2 { // Content-Type and nosniff, from http.Error
				t.Errorf("%s: headers %v", what, w.Header())
			}
		}
	})
}

func TestHostile_srvmoveGuessing(t *testing.T) {
	srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
		sender := k.later(func() *httptest.ResponseRecorder { return k.wait(srvmoveHostileRoom) })
		for i := range 29 { // opening the room was one of the 30
			k.want(fmt.Sprint("guess ", i), k.receive(fmt.Sprintf("%032x", i), srvmoveHostileSender), 404, "nothing is waiting under this code\n")
		}
		w := k.receive(srvmoveHostileRoom, srvmoveHostileSender)
		k.want("the right code, too late", w, 429, "too many at once\n")
		if h := w.Header().Get("Retry-After"); h != "120" {
			t.Errorf("Retry-After %q, not 120", h)
		}
		// None of that used up the code.
		got := k.later(func() *httptest.ResponseRecorder { return k.receive(srvmoveHostileRoom, srvmoveHostileOther) })
		k.want("sender", <-sender, 200, "")
		k.send(srvmoveHostileRoom, "history")
		k.want("the real receiver", <-got, 200, "history")
	})
}

// Changing what a visitor can choose freely must not give a new allowance.
func TestHostile_srvmoveDisguises(t *testing.T) {
	for _, c := range []struct {
		what         string
		trust        bool
		from, header func(i int) string
		neighbour    [2]string // address and header of someone else
	}{
		{"hopping within an IPv6 /64", false,
			func(i int) string { return fmt.Sprintf("[2001:db8:0:1::%x]:%d", i+1, 1000+i) }, nil,
			[2]string{"[2001:db8:0:2::1]:1000", ""}},
		{"forged X-Forwarded-For without a proxy", false,
			func(int) string { return srvmoveHostileOther },
			func(i int) string { return fmt.Sprintf("203.0.113.%d", i) },
			[2]string{srvmoveHostileSender, ""}},
		{"forged X-Forwarded-For before the proxy's own", true,
			func(int) string { return "10.0.0.1:80" },
			func(i int) string { return fmt.Sprintf("203.0.113.%d, 198.51.100.7", i) },
			[2]string{"10.0.0.1:80", "198.51.100.8"}},
	} {
		t.Run(c.what, func(t *testing.T) {
			a := &api{registry: newRegistry(Limits{}), trustProxy: c.trust}
			try := func(from, header string) int {
				r := srvmoveHostileRequest(t.Context(), srvmoveHostileRoom, from, nil, 0)
				if header != "" {
					r.Header.Set("X-Forwarded-For", header)
				}
				w := httptest.NewRecorder()
				a.moveReceive(w, r)
				return w.Code
			}
			for i := range 32 {
				header := ""
				if c.header != nil {
					header = c.header(i)
				}
				want := 404
				if i >= 30 {
					want = 429
				}
				if s := try(c.from(i), header); s != want {
					t.Fatalf("attempt %d from %s (%q): %d, want %d", i+1, c.from(i), header, s, want)
				}
			}
			if s := try(c.neighbour[0], c.neighbour[1]); s != 404 {
				t.Errorf("someone else is refused too: %d", s)
			}
		})
	}
}

func TestHostile_srvmovePollingCantStretchACode(t *testing.T) {
	srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
		for i := range 30 { // 20 s each, so 10 minutes
			k.want(fmt.Sprint("poll ", i), k.wait(srvmoveHostileRoom), 204, "")
		}
		w := k.wait(srvmoveHostileRoom)
		k.want("after 10 minutes", w, 410, "this code is too old\n")
		if h := w.Header().Get("Retry-After"); h != "" {
			t.Errorf("told to retry a dead code in %s s", h)
		}
		if n := k.moves.rooms[srvmoveHostileRoom].waiting; n != 0 {
			t.Errorf("%d still counted as waiting", n)
		}
	})
}

func TestHostile_srvmoveReconnectWithinGrace(t *testing.T) {
	srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
		ctx, cancel := context.WithCancel(k.t.Context())
		go k.moveWait(httptest.NewRecorder(), srvmoveHostileRequest(ctx, srvmoveHostileRoom, srvmoveHostileSender, nil, 0))
		time.Sleep(15 * time.Second)
		cancel() // the phone's screen locks
		synctest.Wait()
		time.Sleep(moveGrace - time.Nanosecond)
		got := k.later(func() *httptest.ResponseRecorder { return k.receive(srvmoveHostileRoom, srvmoveHostileOther) })
		start := time.Now()
		k.want("sender is back", k.wait(srvmoveHostileRoom), 200, "")
		if d := time.Since(start); d != 0 {
			t.Errorf("told only after %v", d)
		}
		k.want("sender", k.send(srvmoveHostileRoom, "history"), 204, "")
		k.want("receiver", <-got, 200, "history")
	})
}

func TestHostile_srvmoveOneOfTwoWaitersLeaves(t *testing.T) {
	srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
		ctx, cancel := context.WithCancel(k.t.Context())
		go k.moveWait(httptest.NewRecorder(), srvmoveHostileRequest(ctx, srvmoveHostileRoom, srvmoveHostileSender, nil, 0))
		stays := k.later(func() *httptest.ResponseRecorder { return k.wait(srvmoveHostileRoom) })
		cancel()
		time.Sleep(moveGrace + time.Second)
		got := k.later(func() *httptest.ResponseRecorder { return k.receive(srvmoveHostileRoom, srvmoveHostileOther) })
		k.want("the one who stayed", <-stays, 200, "")
		k.want("sender", k.send(srvmoveHostileRoom, "history"), 204, "")
		k.want("receiver", <-got, 200, "history")
	})
}

func srvmoveHostileLeave(m *room, now time.Time) {
	m.waiting--
	m.seen = now
}

func TestHostile_srvmoveFloods(t *testing.T) {
	now := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)
	check := func(t *testing.T, what string, v *movers, name, client string, at time.Time, status, wait int) {
		t.Helper()
		m, s, w := v.enter(name, client, at)
		if s != status || w != wait || (m != nil) != (status == 0) {
			t.Errorf("%s: room %v, status %d, wait %d; want status %d, wait %d", what, m != nil, s, w, status, wait)
		}
	}
	t.Run("abandoned rooms fill the memory", func(t *testing.T) {
		v := newMovers()
		for i := range maxRooms - 1 {
			v.rooms[fmt.Sprint(i)] = &room{made: now, seen: now.Add(-time.Minute)}
		}
		check(t, "the last place", v, "last", "a", now, 0, 0)
		check(t, "one more", v, "more", "b", now, 503, 60)
		check(t, "coming back", v, "last", "a", now, 0, 0)
		if len(v.rooms) != 1000 {
			t.Errorf("%d rooms", len(v.rooms))
		}
		v.sweep(now.Add(moveLife))
		check(t, "after the sweep", v, "more", "b", now.Add(moveLife), 0, 0)
	})
	t.Run("a full server answers in full", func(t *testing.T) {
		srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
			for i := range maxMoves {
				k.moves.rooms[fmt.Sprint(i)] = &room{made: time.Now(), waiting: 1}
			}
			w := k.wait(srvmoveHostileRoom)
			k.want("wait", w, 503, "too many at once\n")
			if h := w.Header().Get("Retry-After"); h != "60" { // the page tells "busy" from it
				t.Errorf("Retry-After %q, not 60", h)
			}
		})
	})
	t.Run("rooms being moved count too", func(t *testing.T) {
		v := newMovers()
		for i := range maxMovesEach {
			v.rooms[fmt.Sprint(i)] = &room{client: "a", made: now.Add(-time.Hour), taken: true}
		}
		check(t, "a fourth", v, "more", "a", now, 429, 60)
	})
	t.Run("refusals cost nothing", func(t *testing.T) {
		v := newMovers()
		for i := range maxMovesEach {
			check(t, "opening", v, fmt.Sprint(i), "a", now, 0, 0)
		}
		for range 100 {
			check(t, "a fourth", v, "more", "a", now, 429, 60)
		}
		if n := v.buckets["a"].tokens; n != 27 || len(v.rooms) != 3 {
			t.Errorf("%v attempts and %d rooms left, want 27 and 3", n, len(v.rooms))
		}
	})
	t.Run("abandoned rooms free the client's places", func(t *testing.T) {
		v := newMovers()
		for i := range maxMovesEach {
			m, _, _ := v.enter(fmt.Sprint(i), "a", now)
			srvmoveHostileLeave(m, now)
		}
		check(t, "within the grace", v, "more", "a", now.Add(moveGrace-1), 429, 60)
		check(t, "after it", v, "more", "a", now.Add(moveGrace), 0, 0)
	})
	t.Run("a spent allowance keeps open rooms", func(t *testing.T) {
		v := newMovers()
		check(t, "opening", v, "mine", "a", now, 0, 0)
		for v.allow("a", now) == 0 {
		}
		check(t, "coming back", v, "mine", "a", now, 0, 0)
		check(t, "a new one", v, "more", "a", now.Add(time.Minute), 429, 60) // half a token is back
		if len(v.rooms) != 1 {
			t.Errorf("%d rooms, not 1", len(v.rooms))
		}
	})
	t.Run("a move under way outlives its code", func(t *testing.T) {
		v := newMovers()
		check(t, "opening", v, "moving", "a", now, 0, 0)
		check(t, "opening", v, "idle", "a", now, 0, 0)
		v.rooms["moving"].taken = true
		v.sweep(now.Add(moveLife - 1))
		if len(v.rooms) != 2 {
			t.Errorf("swept early: %d rooms left", len(v.rooms))
		}
		v.sweep(now.Add(moveLife))
		if v.rooms["moving"] == nil || v.rooms["idle"] != nil {
			t.Errorf("after 10 minutes: moving kept %v, idle kept %v", v.rooms["moving"] != nil, v.rooms["idle"] != nil)
		}
		check(t, "the sender reconnects", v, "moving", "a", now.Add(moveLife), 0, 0)
	})
	t.Run("rooms saved up by one client", func(t *testing.T) {
		v := newMovers()
		at := now
		for i := range 4 * maxMovesEach {
			m, s, _ := v.enter(fmt.Sprint(i), "a", at)
			if s != 0 {
				t.Fatalf("room %d: %d", i, s)
			}
			srvmoveHostileLeave(m, at)
			if i%maxMovesEach == maxMovesEach-1 {
				at = at.Add(moveGrace)
			}
		}
		for i := range 4 * maxMovesEach {
			v.enter(fmt.Sprint(i), "a", at)
		}
		live := 0
		for _, m := range v.rooms {
			if m.live(at) {
				live++
			}
		}
		if live > 3 {
			t.Errorf("one client has %d rooms waiting at once, more than 3", live)
		}
	})
}

func TestHostile_srvmoveInvariants(t *testing.T) {
	start := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)
	t.Run("waiting as told is enough, and needed", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(1, 2))
		v, now, refused := newMovers(), start, 0
		for i := range 2000 {
			now = now.Add(time.Duration(rnd.Int64N(int64(100 * time.Second))))
			wait := v.allow("a", now)
			if wait == 0 {
				continue
			}
			refused++
			if wait > 120 {
				t.Fatalf("step %d: told to wait %d s, but one comes back every 120", i, wait)
			}
			// Less a millisecond, as allow forgives rounding.
			if wait > 1 && v.allow("a", now.Add(time.Duration(wait-1)*time.Second-time.Millisecond)) == 0 {
				t.Fatalf("step %d: told to wait %d s, but a second less was enough", i, wait)
			}
			now = now.Add(time.Duration(wait) * time.Second)
			if again := v.allow("a", now); again != 0 {
				t.Fatalf("step %d: waited %d s as told, then told to wait %d more", i, wait, again)
			}
		}
		if refused < 100 {
			t.Fatalf("only %d refusals, so nothing was checked", refused)
		}
	})
	t.Run("sweeping never changes an answer", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(3, 4))
		swept, kept, now := newMovers(), newMovers(), start
		for i := range 2000 {
			if rnd.IntN(200) == 0 {
				now = now.Add(time.Duration(rnd.Int64N(int64(2 * time.Hour)))) // a quiet time
			}
			now = now.Add(time.Duration(rnd.Int64N(int64(40 * time.Second))))
			client := fmt.Sprint(rnd.IntN(3))
			swept.sweep(now)
			if a, b := swept.allow(client, now), kept.allow(client, now); a != b {
				t.Fatalf("step %d, client %s: wait %d with sweeping, %d without", i, client, a, b)
			}
		}
	})
	t.Run("a greedy client gets 30 and then 30 an hour", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(5, 6))
		v, now, got := newMovers(), start, 0
		for now.Before(start.Add(10 * time.Hour)) {
			if v.allow("a", now) == 0 {
				got++
			}
			if most := 30 + 30*now.Sub(start).Hours() + 1e-3; float64(got) > most {
				t.Fatalf("%d attempts after %v, more than %.1f", got, now.Sub(start), most)
			}
			now = now.Add(time.Duration(rnd.Int64N(int64(10 * time.Second))))
		}
		if got < 329 {
			t.Errorf("only %d attempts in 10 hours, not 30 + 300", got)
		}
	})
	t.Run("many moves at once never mix", func(t *testing.T) {
		srvmoveHostileBubble(t, func(k srvmoveHostileKit) {
			rnd := rand.New(rand.NewPCG(7, 8))
			var wg sync.WaitGroup
			for i := range maxMoves {
				name := fmt.Sprintf("%016x%016x", rnd.Uint64(), rnd.Uint64())
				data := make([]byte, 1+rnd.IntN(20_000))
				for j := range data {
					data[j] = byte(rnd.Uint32())
				}
				from := fmt.Sprintf("192.0.2.%d:1", i)
				come := time.Duration(1+rnd.IntN(19)) * time.Second
				wg.Go(func() {
					w := httptest.NewRecorder()
					k.moveWait(w, srvmoveHostileRequest(k.t.Context(), name, from, nil, 0))
					if s := k.sendRaw(name, bytes.NewReader(data), int64(len(data))); w.Code != 200 || s.Code != 204 {
						t.Errorf("move %d: sender got %d and %d, want 200 and 204", i, w.Code, s.Code)
					}
				})
				wg.Go(func() {
					time.Sleep(come)
					if w := k.receive(name, from); w.Code != 200 || !bytes.Equal(w.Body.Bytes(), data) {
						t.Errorf("move %d: got %d with %d bytes, not the %d sent", i, w.Code, w.Body.Len(), len(data))
					}
				})
			}
			wg.Wait()
			k.noRooms()
		})
	})
}

// srvmoveHostileNet is the whole server on connections in memory, so that its
// timeouts run on the fake clock.
type srvmoveHostileNet struct {
	t     *testing.T
	conns chan net.Conn
	done  chan struct{}
	once  sync.Once
	tr    *http.Transport
	reg   *registry
}

func (n *srvmoveHostileNet) Accept() (net.Conn, error) {
	select {
	case c := <-n.conns:
		return c, nil
	case <-n.done:
		return nil, net.ErrClosed
	}
}
func (n *srvmoveHostileNet) Close() error   { n.once.Do(func() { close(n.done) }); return nil }
func (n *srvmoveHostileNet) Addr() net.Addr { return &net.TCPAddr{} }
func (n *srvmoveHostileNet) dial() net.Conn {
	a, b := net.Pipe()
	n.conns <- b
	return a
}

func srvmoveHostileServer(t *testing.T, f func(n *srvmoveHostileNet)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		h, reg := newHandler(fstest.MapFS{}, Config{})
		n := &srvmoveHostileNet{t: t, conns: make(chan net.Conn), done: make(chan struct{}), reg: reg}
		n.tr = &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) { return n.dial(), nil }}
		s := &http.Server{Handler: h}
		go s.Serve(n)
		defer time.Sleep(time.Second) // net/http lingers half a second on the fake clock
		defer n.tr.CloseIdleConnections()
		defer s.Close()
		f(n)
	})
}

type srvmoveHostileReply struct {
	status int
	header http.Header
	body   string
	err    error
}

func (n *srvmoveHostileNet) ask(method, what, body string, headers ...string) srvmoveHostileReply {
	r, _ := http.NewRequest(method, "http://speed.test/api/move/"+srvmoveHostileRoom+"/"+what, strings.NewReader(body))
	for i := 0; i < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	res, err := n.tr.RoundTrip(r)
	if err != nil {
		return srvmoveHostileReply{err: err}
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	return srvmoveHostileReply{res.StatusCode, res.Header, string(b), err}
}

func (n *srvmoveHostileNet) later(method, what, body string) <-chan srvmoveHostileReply {
	c := make(chan srvmoveHostileReply, 1)
	go func() { c <- n.ask(method, what, body) }()
	synctest.Wait()
	return c
}

// raw writes a request by hand and leaves the rest to the caller.
func (n *srvmoveHostileNet) raw(what string, size int, body string) net.Conn {
	c := n.dial()
	fmt.Fprintf(c, "POST /api/move/%s/%s HTTP/1.1\r\nHost: speed.test\r\nContent-Length: %d\r\n\r\n%s", srvmoveHostileRoom, what, size, body)
	synctest.Wait()
	return c
}

func (n *srvmoveHostileNet) rooms() int {
	synctest.Wait()
	n.reg.moves.mu.Lock()
	defer n.reg.moves.mu.Unlock()
	return len(n.reg.moves.rooms)
}

func TestHostile_srvmoveBrokenConnections(t *testing.T) {
	for _, c := range []struct {
		what, part string
		stall      bool
		after      time.Duration
	}{
		{"sender hangs up half way", "hist", false, 0},
		{"sender hangs up before the first byte", "", false, 0},
		{"sender stalls half way", "hist", true, 2 * time.Minute},
	} {
		t.Run(c.what, func(t *testing.T) {
			srvmoveHostileServer(t, func(n *srvmoveHostileNet) {
				sender := n.later("POST", "wait", "")
				got := n.later("POST", "receive", "")
				if r := <-sender; r.status != 200 {
					t.Fatalf("waiting sender got %d (%v)", r.status, r.err)
				}
				start := time.Now()
				conn := n.raw("send", 7, c.part)
				defer conn.Close()
				if !c.stall {
					conn.Close()
				}
				// A short answer that looks complete would be taken for the data.
				if r := <-got; r.err != io.ErrUnexpectedEOF || r.body != c.part {
					t.Errorf("receiver got %d %q, error %v; want %q cut off", r.status, r.body, r.err, c.part)
				}
				if d := time.Since(start); d != c.after {
					t.Errorf("receiver was let go after %v, not %v", d, c.after)
				}
				if k := n.rooms(); k != 0 {
					t.Errorf("%d rooms left", k)
				}
			})
		})
	}
	t.Run("receiver never reads", func(t *testing.T) {
		srvmoveHostileServer(t, func(n *srvmoveHostileNet) {
			sender := n.later("POST", "wait", "")
			start := time.Now()
			conn := n.raw("receive", 0, "")
			defer conn.Close()
			if r := <-sender; r.status != 200 {
				t.Fatalf("waiting sender got %d (%v)", r.status, r.err)
			}
			if r := n.ask("POST", "send", strings.Repeat("x", 200_000)); r.status == 204 {
				t.Error("the sender was told that everything arrived")
			}
			if d := time.Since(start); d < 2*time.Minute || d > 141*time.Second { // net/http adds half a second
				t.Errorf("let go after %v; want the 2m that a slow device gets, and at most 2m20s", d)
			}
			if k := n.rooms(); k != 0 {
				t.Errorf("%d rooms left", k)
			}
		})
	})
}

// What is passed on came from a stranger, so no browser may ever show it as a page.
func TestHostile_srvmoveScriptInData(t *testing.T) {
	srvmoveHostileServer(t, func(n *srvmoveHostileNet) {
		const data = "<!doctype html><script>alert(1)</script>\r\n0\r\n\r\nHTTP/1.1 200 OK\r\n\r\n\x00\xff"
		sender := n.later("POST", "wait", "")
		got := n.later("POST", "receive", "")
		<-sender
		if r := n.ask("POST", "send", data); r.status != 204 {
			t.Errorf("sender got %d (%v)", r.status, r.err)
		}
		r := <-got
		if r.status != 200 || r.body != data {
			t.Errorf("receiver got %d %q", r.status, r.body)
		}
		for name, want := range map[string]string{
			"Content-Type":           "application/octet-stream",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control":          "no-store, no-transform",
			"Content-Length":         fmt.Sprint(len(data)),
		} {
			if h := r.header.Get(name); h != want {
				t.Errorf("%s: %q, want %q", name, h, want)
			}
		}
	})
}

func TestHostile_srvmoveOtherWebsites(t *testing.T) {
	for what, try := range map[string]func(n *srvmoveHostileNet) srvmoveHostileReply{
		"another site's form can't use up a code": func(n *srvmoveHostileNet) srvmoveHostileReply {
			return n.ask("POST", "receive", "", "Origin", "https://evil.example")
		},
		"a link or image can't use up a code": func(n *srvmoveHostileNet) srvmoveHostileReply {
			return n.ask("GET", "receive", "", "Sec-Fetch-Site", "cross-site")
		},
	} {
		t.Run(what, func(t *testing.T) {
			srvmoveHostileServer(t, func(n *srvmoveHostileNet) {
				sender := n.later("POST", "wait", "")
				if r := try(n); r.status < 400 || r.status > 499 {
					t.Errorf("got %d (%v), not a refusal", r.status, r.err)
				}
				got := n.later("POST", "receive", "")
				if r := <-sender; r.status != 200 {
					t.Errorf("sender got %d", r.status)
				}
				n.ask("POST", "send", "history")
				if r := <-got; r.status != 200 || r.body != "history" {
					t.Errorf("the real receiver got %d %q", r.status, r.body)
				}
			})
		})
	}
}

// The privacy promise at the top of move.go: nothing is logged, also when it goes wrong.
func TestHostile_srvmoveLogsNothing(t *testing.T) {
	var out bytes.Buffer
	old := log.Writer()
	log.SetOutput(&out)
	defer log.SetOutput(old)
	srvmoveHostileServer(t, func(n *srvmoveHostileNet) {
		n.ask("POST", "receive", "")
		n.ask("POST", "send", "nobody")
		sender := n.later("POST", "wait", "")
		got := n.later("POST", "receive", "")
		<-sender
		n.raw("send", 7, "hist").Close()
		<-got
	})
	if out.Len() != 0 {
		t.Errorf("logged %q", out.String())
	}
}
