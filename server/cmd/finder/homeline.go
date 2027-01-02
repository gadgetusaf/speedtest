package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"
)

// lineTest is a test of the finder's own line that someone at home asked for, as the phone
// gets to see it. Only the last few are here; `keepAsked` puts the result with the others.
type lineTest struct {
	id    string
	begun time.Time
	stop  context.CancelFunc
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

// asked is what else is known about such a test.
type asked struct {
	from, to    time.Time
	down, up    int64
	busy, quiet bool // what the home was doing before; neither if that isn't known
}

// askedTest tests the line now, within the month's data. The caller holds the turn. wasBusy says
// that the home was using the line a moment ago, which counts if it isn't known for now.
func (t *tester) askedTest(ctx context.Context, wasBusy bool) (r speedTest, a asked, err error) {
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
		return r, a, errNoCount
	}
	share, known := t.b.meter.inUse(now)
	testing, stop := context.WithCancel(ctx)
	defer stop()
	t.b.ours.begin(now, stop)
	r, down, up, err := t.test(testing, left)
	end := clock()
	t.b.ours.end(end)
	t.asked = down + up
	t.plan.Data[thisMonth] = before + down + up
	t.store()
	if err != nil && testing.Err() != nil && ctx.Err() == nil {
		err = errors.New("the internet didn't answer any more")
	}
	return r, asked{now, end, down, up, known && share > quietShare || !known && wasBusy, known && share <= quietShare}, err
}

// keepAsked keeps the result of askedTest, which tells how fast the line can be and if the
// router's counter notices tests. That takes up to 25 seconds, and needs no turn.
func (t *tester) keepAsked(ctx context.Context, r speedTest, a asked) {
	r.At, r.Asked = at(a.from), true
	r.made(t.how())
	r.VPN = t.b.online.tunneled(a.from)
	t.compare(ctx, &r, a.from, a.to, a.down, a.up, a.quiet)
	t.save(r)
	t.b.past.add(r)
}

func (h *homeServer) askLine(w http.ResponseWriter, _ *http.Request) {
	id, no := h.beginLine(time.Now())
	if no != nil {
		homeNo(w, no)
		return
	}
	homeJSON(w, http.StatusAccepted, map[string]string{"id": id})
}

// lately is when the line was tested for a phone in the last hour, as far as results were kept.
// Otherwise starting the finder again would start the hour over.
func lately(tests []speedTest, now time.Time) (begun []time.Time) {
	for _, r := range tests {
		if age := now.Sub(r.At.time()); r.Asked && age >= 0 && age < time.Hour {
			begun = append(begun, r.At.time())
		}
	}
	return begun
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
	if !h.t.b.turn.TryLock() {
		no := ownTest
		return "", &no
	}
	if h.t.lines, no = wait(h.t.lines, lineHourly, now); no != nil {
		h.t.b.turn.Unlock()
		return "", no
	}
	h.t.load()
	if _, ok := h.t.left(clock()); !ok {
		used := dataText(float64(h.t.used(clock())) / 1e6)
		h.t.b.turn.Unlock()
		return "", &homeRefusal{Reason: "monthly", RetryAfter: 3600, Text: fmt.Sprintf("%s of %s", used, dataText(float64(h.t.most)/1e6))}
	}
	h.t.lines = append(h.t.lines, now)
	// No older than one phone's test can take.
	age := clock().Sub(h.before.at)
	wasBusy := h.before.busy && age >= 0 && age < homeLife
	base := h.base
	ctx, stop := context.WithCancel(base)
	l := &lineTest{id: rand.Text(), begun: now, stop: stop, lineState: lineState{State: "running"}}
	h.line = l
	h.lines = slices.DeleteFunc(h.lines, func(l *lineTest) bool { return now.Sub(l.begun) >= time.Hour })
	h.lines = append(h.lines[max(0, len(h.lines)-lineKept+1):], l)
	h.jobs.Go(func() {
		defer stop()
		r, a, err := h.t.askedTest(ctx, wasBusy)
		if n := len(h.t.lines); err != nil && a.down+a.up == 0 && n > 0 {
			h.t.lines = h.t.lines[:n-1] // it used no data, so it isn't one of the few an hour
		}
		h.t.b.turn.Unlock()
		h.mu.Lock()
		h.last = time.Now()
		if err != nil {
			l.lineState = lineState{State: "failed", Text: err.Error()} // these hold no addresses, see `plain`
			h.mu.Unlock()
			return
		}
		l.lineState = lineState{State: "done", Down: r.Down, Up: r.Up, Crowded: r.Crowded, Busy: a.busy}
		h.mu.Unlock()
		h.t.keepAsked(base, r, a) // the phone has its result by now
	})
	return l.id, nil
}

func (h *homeServer) seeLine(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	i := slices.IndexFunc(h.lines, func(l *lineTest) bool { return l.id == r.PathValue("id") })
	if i < 0 {
		h.mu.Unlock()
		http.Error(w, "unknown test", http.StatusNotFound)
		return
	}
	state := h.lines[i].lineState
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
