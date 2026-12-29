package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestGapsServerMoveSize(t *testing.T) {
	c := serve(t, Config{}, nil)
	room := "/api/move/" + fmt.Sprintf("%032x", 1) + "/send"
	for size, want := range map[int]int{4 << 20: http.StatusConflict, 4<<20 + 1: http.StatusRequestEntityTooLarge} {
		r, _ := http.NewRequest("POST", room, http.NoBody)
		r.SetPathValue("room", fmt.Sprintf("%032x", 1))
		r.ContentLength = int64(size)
		w := httptest.NewRecorder()
		(&api{registry: c.reg}).moveSend(w, r)
		if w.Code != want {
			t.Errorf("%d bytes: %d, want %d", size, w.Code, want)
		}
	}
}

// Many clients together can't save up rooms either.
func TestGapsServerSavedUpRooms(t *testing.T) {
	v, now := newMovers(), time.Now()
	enter := func(i int, at time.Time) int {
		_, status, _ := v.enter(fmt.Sprint(i), fmt.Sprint(i/maxMovesEach), at)
		return status
	}
	leave := func(i int, at time.Time) {
		v.rooms[fmt.Sprint(i)].waiting--
		v.rooms[fmt.Sprint(i)].seen = at
	}
	for i := range maxMoves + 1 {
		at := now.Add(time.Duration(i/maxMoves) * moveGrace)
		if status := enter(i, at); status != 0 {
			t.Fatalf("room %d: %d", i, status)
		}
		leave(i, at)
	}
	now = now.Add(2 * moveGrace)
	for i := range maxMoves {
		if status := enter(i, now); status != 0 {
			t.Fatalf("back in room %d: %d", i, status)
		}
	}
	if status := enter(maxMoves, now); status != http.StatusServiceUnavailable {
		t.Errorf("one room too many: %d", status)
	}
	// One that never gave up its place needs no new one.
	leave(0, now)
	if status := enter(0, now.Add(moveGrace-1)); status != 0 {
		t.Errorf("a sender asking again: %d", status)
	}
}
