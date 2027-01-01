package main

import (
	"context"
	"slices"
	"sync"
	"time"
)

// Behind a line that is very full, an answer can take longer than secondWait. Then every look
// fails although nothing is broken. So from the first ping without an answer on, patient ones run
// beside the looks. If their answers keep coming, only late, it is no outage.

const (
	longWait = 30 * time.Second
	drying   = 5 * time.Second // without a late answer for this long, the line isn't just full
)

// longer is a prober that can send patient pings.
type longer interface {
	long(i int) (time.Duration, bool)
}

func (realProber) long(i int) (time.Duration, bool) {
	r, err := sendPing(publicService(i), plentySize, longWait)
	return r.rtt, err == nil && !r.expired
}

type lateAnswer struct{ sent, back time.Time }

type longPings struct {
	down time.Time // when the outage that goes on was noticed
	end  context.CancelFunc
	mu   sync.Mutex
	late []lateAnswer
}

func startLong(ctx context.Context, p longer) *longPings {
	ctx, end := context.WithCancel(ctx)
	l := &longPings{end: end}
	go func() {
		tick := time.NewTicker(pingWait)
		defer tick.Stop()
		for turn := 0; ; turn++ {
			go func() {
				sent := clock()
				if rtt, ok := p.long(turn % len(publicServices)); ok && rtt >= pingWait {
					l.add(lateAnswer{sent, sent.Add(rtt)})
				}
			}()
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			}
		}
	}()
	return l
}

func (l *longPings) add(a lateAnswer) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.late = append(l.late, a)
}

// flows says if late answers keep coming, about as far apart as their pings left. In a short
// break, some modems and mobile networks hold everything back and then deliver it at once.
// Those answers are late too, but nothing got through meanwhile.
func (l *longPings) flows(now time.Time) (first, last lateAnswer, ok bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.late) == 0 {
		return
	}
	slices.SortFunc(l.late, func(a, b lateAnswer) int { return a.sent.Compare(b.sent) }) // they can overtake each other
	l.late = l.late[max(0, len(l.late)-600):]
	// Only those after the last gap: with one, a whole outage can lie between them.
	last = l.late[len(l.late)-1]
	first = last
	for _, a := range slices.Backward(l.late) {
		if first.sent.Sub(a.sent) >= drying {
			break
		}
		first = a
	}
	apart := last.sent.Sub(first.sent)
	return first, last, apart >= pingWait*9/10 && last.back.Sub(first.back) >= apart/2 && now.Sub(last.back) < drying
}

func (w *watcher) endLong() {
	if w.long != nil {
		w.long.end()
		w.long = nil
	}
}

// onlyFull looks at the patient pings when nothing answered in time. If the line is only full, it
// takes back the outage that seemed to begin, or ends one that was real before the answers came.
func (w *watcher) onlyFull(s *seen) bool {
	if w.long == nil || s.public && w.down == nil || s.net.offline || s.net.six != w.six {
		return false
	}
	now := clock()
	if s.public && s.rtt >= pingWait { // the look itself got a late answer just now
		w.long.add(lateAnswer{now.Add(-s.rtt), now})
	}
	first, last, ok := w.long.flows(now)
	if !ok {
		return false
	}
	if w.down != nil {
		if first.sent.Sub(w.long.down) <= secondWait {
			w.down, w.saved = nil, time.Time{}
			w.write(func() { w.j.now(w.summary()) }) // it may have been saved already
			w.j.say("Answers do come, but %.0f seconds late: something fills the line. That is no outage.", last.back.Sub(last.sent).Seconds())
		} else {
			w.recovered(later(w.down.start, first.sent))
		}
	}
	if !s.public {
		s.public, s.six, s.rtt, s.back = true, false, last.back.Sub(last.sent), last.sent
	}
	return true
}
