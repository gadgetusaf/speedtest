package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net/http"
	"time"
)

// lineTest is a test of the finder's own line that someone at home asked for. Only the
// latest is kept, and only in memory.
type lineTest struct {
	id   string
	stop context.CancelFunc
	lineState
}

type lineState struct {
	State string  `json:"state"` // "running", "done" or "failed"
	Down  float64 `json:"down,omitempty"`
	Up    float64 `json:"up,omitempty"`
	// Crowded means that other people were using the site, and Busy that the home was using
	// the line. Both can make a result too low.
	Crowded bool   `json:"crowded,omitempty"`
	Busy    bool   `json:"busy,omitempty"`
	Text    string `json:"text,omitempty"` // what went wrong
}

func (l *lineTest) running() bool { return l.State == "running" }

var errNoCount = errors.New("it can't save how much data the tests use, so it doesn't test")

// askedTest tests the line now, within the month's data. The caller holds the turn.
func (t *tester) askedTest(ctx context.Context) (r speedTest, busy bool, err error) {
	now := clock()
	left, _ := t.left(now)
	thisMonth, before := month(now), t.used(now)
	// If the power goes during the test, this much counts.
	guess := max(t.expected(now), t.asked)
	if guess == 0 {
		guess = 1e9
	}
	if left > 0 {
		guess = min(guess, left)
	}
	t.plan.Data[thisMonth] = before + guess
	if t.unsaved() {
		t.plan.Data[thisMonth] = before
		return r, false, errNoCount
	}
	share, known := t.b.meter.inUse(now)
	testing, stop := context.WithCancel(ctx)
	defer stop()
	t.b.ours.begin(now, stop)
	r, down, up, err := t.test(testing, left)
	t.b.ours.end(clock())
	t.asked = down + up
	t.plan.Data[thisMonth] = before + down + up
	t.store()
	if err != nil && testing.Err() != nil && ctx.Err() == nil {
		err = errors.New("the internet didn't answer any more")
	}
	return r, known && share > quietShare, err
}

func (h *homeServer) askLine(w http.ResponseWriter, _ *http.Request) {
	id, no := h.beginLine(time.Now())
	if no != nil {
		homeNo(w, no)
		return
	}
	homeJSON(w, http.StatusAccepted, map[string]string{"id": id})
}

func (h *homeServer) beginLine(now time.Time) (id string, no *homeRefusal) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.site == "" {
		return "", &homeRefusal{Reason: "nosite", RetryAfter: 3600}
	}
	// The one that follows a phone's test may still begin when time is up.
	if h.base.Err() != nil || h.closing && now.Sub(h.last) >= homeFollow {
		return "", &homeRefusal{Reason: "closed", RetryAfter: 60}
	}
	if no := h.busy(now); no != nil {
		return "", no
	}
	if h.lines, no = wait(h.lines, lineHourly, now); no != nil {
		return "", no
	}
	if !h.t.b.turn.TryLock() {
		no := ownTest
		return "", &no
	}
	h.t.load()
	if _, ok := h.t.left(clock()); !ok {
		used := dataText(float64(h.t.used(clock())) / 1e6)
		h.t.b.turn.Unlock()
		return "", &homeRefusal{Reason: "monthly", RetryAfter: 3600, Text: fmt.Sprintf("%s of %s", used, dataText(float64(h.t.most)/1e6))}
	}
	h.lines = append(h.lines, now)
	ctx, stop := context.WithCancel(h.base)
	l := &lineTest{id: rand.Text(), stop: stop, lineState: lineState{State: "running"}}
	h.line = l
	h.jobs.Go(func() {
		defer stop()
		r, busy, err := h.t.askedTest(ctx)
		h.t.b.turn.Unlock()
		h.mu.Lock()
		defer h.mu.Unlock()
		h.last = time.Now()
		if err != nil {
			l.lineState = lineState{State: "failed", Text: err.Error()} // these hold no addresses, see `plain`
			return
		}
		l.lineState = lineState{State: "done", Down: r.Down, Up: r.Up, Crowded: r.Crowded, Busy: busy}
	})
	return l.id, nil
}

func (h *homeServer) seeLine(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	l := h.line
	if l == nil || l.id != r.PathValue("id") {
		h.mu.Unlock()
		http.Error(w, "unknown test", http.StatusNotFound)
		return
	}
	state := l.lineState
	h.mu.Unlock()
	homeJSON(w, http.StatusOK, state)
}

func (h *homeServer) stopLine(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	if l := h.line; l != nil && l.id == r.PathValue("id") {
		l.stop()
	}
	h.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}
