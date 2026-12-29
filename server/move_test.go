package main

import (
	"bytes"
	"crypto/rand"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

const roomA = "/api/move/0123456789abcdef0123456789abcdef"

func (c client) status(path string, body []byte) int {
	c.t.Helper()
	s, _, _ := c.do("POST", path, bytes.NewReader(body))
	return s
}

// waitFor returns once a sender is in the room.
func (c client) waitFor(name string) {
	c.t.Helper()
	for range 200 {
		c.reg.moves.mu.Lock()
		m := c.reg.moves.rooms[name]
		ok := m != nil && m.waiting > 0
		c.reg.moves.mu.Unlock()
		if ok {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	c.t.Fatal("the sender never came")
}

func TestMovePassesDataOnce(t *testing.T) {
	c := serve(t, Config{}, nil)
	data := make([]byte, maxMove)
	rand.Read(data)
	sent := make(chan [2]int, 1)
	go func() {
		a := c.status(roomA+"/wait", nil)
		sent <- [2]int{a, c.status(roomA+"/send", data)}
	}()
	c.waitFor(roomA[len("/api/move/"):])

	// Two ask at the same moment: only one may get it.
	var mu sync.Mutex
	var got []string
	codes := map[int]int{}
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() {
			s, _, body := c.do("POST", roomA+"/receive", nil)
			mu.Lock()
			defer mu.Unlock()
			codes[s]++
			if s == http.StatusOK {
				got = append(got, body)
			}
		})
	}
	wg.Wait()
	if codes[200] != 1 || codes[404] != 1 || got[0] != string(data) {
		t.Fatalf("got %v", codes)
	}
	if s := <-sent; s != [2]int{200, 204} {
		t.Errorf("sender got %v", s)
	}
	if s := c.status(roomA+"/receive", nil); s != http.StatusNotFound {
		t.Errorf("a used code gives %d", s)
	}
	if n := len(c.reg.moves.rooms); n != 0 {
		t.Errorf("%d rooms left", n)
	}
}

func TestMoveRefusesNonsense(t *testing.T) {
	c := serve(t, Config{}, nil)
	for _, room := range []string{"x", strings.Repeat("g", 32), strings.Repeat("A", 32), strings.Repeat("a", 33)} {
		if s := c.status("/api/move/"+room+"/wait", nil); s != 400 {
			t.Errorf("%s: %d", room, s)
		}
	}
	if s := c.status(roomA+"/send", []byte("x")); s != http.StatusConflict {
		t.Errorf("sending without a receiver: %d", s)
	}
	if s := c.status(roomA+"/send", make([]byte, maxMove+1)); s != http.StatusRequestEntityTooLarge {
		t.Errorf("too big: %d", s)
	}
	// Without a size there is no telling when it is complete.
	if s, _, _ := c.do("POST", roomA+"/send", io.MultiReader(strings.NewReader("x"))); s != http.StatusRequestEntityTooLarge {
		t.Errorf("unknown size: %d", s)
	}
	if s, _, _ := c.do("GET", roomA+"/receive", nil); s == 200 {
		t.Error("GET works")
	}
	if s, _, _ := c.do("POST", roomA+"/wait", nil, "Sec-Fetch-Site", "cross-site"); s != http.StatusForbidden {
		t.Errorf("another website: %d", s)
	}
}

func TestMoveLimits(t *testing.T) {
	now := time.Now()
	v := newMovers()
	for i := range maxMovesEach {
		if _, s, _ := v.enter(fmt.Sprint(i), "a", now); s != 0 {
			t.Fatal(s)
		}
	}
	if _, s, _ := v.enter("more", "a", now); s != http.StatusTooManyRequests {
		t.Errorf("a fourth room: %d", s)
	}
	if _, s, _ := v.enter("0", "a", now); s != 0 {
		t.Errorf("coming back to a room: %d", s)
	}
	for i := range maxMoves - maxMovesEach {
		v.enter(fmt.Sprint("b", i), fmt.Sprint(i), now)
	}
	if _, s, _ := v.enter("more", "z", now); s != http.StatusServiceUnavailable {
		t.Errorf("a full server: %d", s)
	}
	if _, s, _ := v.enter("0", "a", now.Add(moveLife)); s != http.StatusGone {
		t.Errorf("an old room: %d", s)
	}
	for range movesPerHour {
		if v.allow("guesser", now) != 0 {
			t.Fatal("refused too early")
		}
	}
	if w := v.allow("guesser", now); w != 120 {
		t.Errorf("wait %d s, not 120", w)
	}
	v.sweep(now.Add(time.Hour))
	if len(v.rooms)+len(v.buckets) != 0 {
		t.Errorf("kept %d rooms and %d clients", len(v.rooms), len(v.buckets))
	}
}

// Whoever leaves, the other is told, and nothing stays behind.
func TestMoveWhenOneLeaves(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := &api{registry: newRegistry(Limits{})}
		ask := func(f http.HandlerFunc, body string) *answer {
			r, _ := http.NewRequestWithContext(t.Context(), "POST", "/", strings.NewReader(body))
			r.SetPathValue("room", strings.Repeat("a", 32))
			w := &answer{h: http.Header{}}
			f(w, r)
			return w
		}
		if s := ask(a.moveWait, "").status; s != 204 {
			t.Errorf("nobody came: %d", s)
		}
		time.Sleep(moveGrace) // the sender closed the page
		if s := ask(a.moveReceive, "").status; s != 404 {
			t.Errorf("sender gone: %d", s)
		}
		go func() {
			if s := ask(a.moveWait, "").status; s != 200 {
				t.Errorf("someone came: %d", s)
			}
		}()
		synctest.Wait()
		if s := ask(a.moveReceive, "").status; s != http.StatusGatewayTimeout {
			t.Errorf("sender came back but never sent: %d", s)
		}
		// The receiver's connection breaks half way.
		go ask(a.moveWait, "")
		synctest.Wait()
		go func() {
			w := &answer{h: http.Header{}, broken: true}
			r, _ := http.NewRequestWithContext(t.Context(), "POST", "/", nil)
			r.SetPathValue("room", strings.Repeat("a", 32))
			a.moveReceive(w, r)
		}()
		synctest.Wait()
		if s := ask(a.moveSend, "hello").status; s != http.StatusConflict {
			t.Errorf("receiver broke off: %d", s)
		}
		synctest.Wait()
		if len(a.moves.rooms) != 0 {
			t.Error("a room is left")
		}
	})
}

type answer struct {
	h      http.Header
	status int
	broken bool
}

func (w *answer) Header() http.Header { return w.h }
func (w *answer) WriteHeader(s int)   { w.status = s }
func (w *answer) Write(b []byte) (int, error) {
	if w.broken {
		return 0, io.ErrClosedPipe
	}
	return len(b), nil
}
func (w *answer) Flush() {}
