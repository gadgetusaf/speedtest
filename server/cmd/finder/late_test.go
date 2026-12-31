package main

import (
	"context"
	"math/rand/v2"
	"net/netip"
	"testing"
	"testing/synctest"
	"time"
)

// lateNet is a home whose pings really go through ask, and answer after `delay`.
type lateNet struct {
	*fakeNet
	delay func(since time.Duration) time.Duration // less than 0: never
}

func (l lateNet) router(netip.Addr, bool) (time.Duration, bool) { return 3 * time.Millisecond, true }
func (l lateNet) step(int) (time.Duration, bool)                { return 0, false }
func (l lateNet) public(i int, second bool) (time.Duration, bool) {
	return ask(publicService(i), second)
}

func (l lateNet) long(i int) (time.Duration, bool) { return realProber{}.long(i) }

func (l lateNet) pings(t *testing.T) {
	was := sendPing
	t.Cleanup(func() { sendPing = was })
	sendPing = func(_ netip.Addr, _ int, wait time.Duration) (reply, error) {
		d := l.delay(time.Since(l.start))
		if d < 0 || d > wait {
			time.Sleep(wait)
			return reply{}, errNoReply
		}
		time.Sleep(d)
		return reply{rtt: d}, nil
	}
}

// watchLate says which outages the watcher finds in ten minutes.
func watchLate(t *testing.T, delay func(time.Duration) time.Duration) (found []outage) {
	synctest.Test(t, func(t *testing.T) {
		l := lateNet{&fakeNet{start: time.Now()}, delay}
		l.pings(t)
		s, unlock, err := openStore(t.TempDir(), func(string) {})
		if err != nil {
			t.Fatal(err)
		}
		defer unlock()
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Minute)
		defer cancel()
		newWatcher(l, s, false).run(ctx)
		time.Sleep(2 * longWait)
		synctest.Wait() // for pings that are still under way
		r, err := load(s.dir, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		found = r.Outages
	})
	return
}

func TestAFullLineIsNoOutage(t *testing.T) {
	full := func(at time.Duration) time.Duration {
		if at > 3*time.Minute && at < 5*time.Minute {
			return 1500 * time.Millisecond // behind an upload that fills the line
		}
		return 20 * time.Millisecond
	}
	if found := watchLate(t, full); len(found) != 0 {
		t.Errorf("late answers were taken for an outage: %+v", found)
	}
}

func TestWaitingLongerStillTimesAnOutage(t *testing.T) {
	const from, to = 3*time.Minute + 300*time.Millisecond, 3*time.Minute + 41*time.Second
	found := watchLate(t, func(at time.Duration) time.Duration {
		if at > from && at < to {
			return -1
		}
		return 20 * time.Millisecond
	})
	if len(found) != 1 {
		t.Fatalf("found %+v, want one outage", found)
	}
	if off := (found[0].End - found[0].Start).dur() - (to - from); off.Abs() > 2*time.Second {
		t.Errorf("the outage's length is off by %v", off)
	}
}

func TestOnlyTheSecondTryWaitsLonger(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := lateNet{&fakeNet{start: time.Now()}, func(time.Duration) time.Duration { return 1500 * time.Millisecond }}
		l.pings(t)
		a := publicService(0)
		if _, ok := ask(a, false); ok {
			t.Error("the first try waited")
		}
		if rtt, ok := ask(a, true); !ok || rtt != 1500*time.Millisecond {
			t.Errorf("the second try got %v, %v", rtt, ok)
		}
		time.Sleep(secondWait) // until pings that are still under way are done
		synctest.Wait()
		l.delay = func(time.Duration) time.Duration { return -1 }
		l.pings(t)
		begun := time.Now()
		if _, ok := ask(a, true); ok || time.Since(begun) != secondWait {
			t.Errorf("silence: answered is %v after %v", ok, time.Since(begun))
		}
		time.Sleep(secondWait)
		synctest.Wait()
	})
}

// With the long queues of some modems, an answer takes far longer than any look waits.
func TestAVeryFullLineIsNoOutage(t *testing.T) {
	for _, wait := range []time.Duration{2900 * time.Millisecond, 3 * time.Second, 3100 * time.Millisecond, 3500 * time.Millisecond, 8 * time.Second, 12 * time.Second, 25 * time.Second} {
		if found := watchLate(t, func(at time.Duration) time.Duration {
			if at > 3*time.Minute && at < 6*time.Minute {
				return wait
			}
			return 20 * time.Millisecond
		}); len(found) != 0 {
			t.Errorf("answers after %v were taken for an outage: %+v", wait, found)
		}
	}
}

// A queue that fills and drains, instead of being there at once.
func TestAQueueThatGrowsIsNoOutage(t *testing.T) {
	found := watchLate(t, func(at time.Duration) time.Duration {
		s := (at - 3*time.Minute).Seconds()
		if s < 0 || s > 100 {
			return 20 * time.Millisecond
		}
		return time.Duration(min(s, 100-s, 9)*0.9*float64(time.Second)) + 20*time.Millisecond
	})
	if len(found) != 0 {
		t.Errorf("found %+v", found)
	}
}

// Everything that was sent in the break comes at its end, all at once.
func TestABreakThatHoldsAnswersBackIsAnOutage(t *testing.T) {
	const from, to = 3 * time.Minute, 3*time.Minute + 14*time.Second
	found := watchLate(t, func(at time.Duration) time.Duration {
		if at > from && at < to {
			return to - at
		}
		return 20 * time.Millisecond
	})
	if len(found) != 1 {
		t.Fatalf("found %+v, want one outage", found)
	}
	if off := (found[0].End - found[0].Start).dur() - (to - from); off.Abs() > 4*time.Second {
		t.Errorf("the outage's length is off by %v", off)
	}
}

func TestAnOutageOnAVeryFullLine(t *testing.T) {
	const from, to = 4 * time.Minute, 5 * time.Minute
	found := watchLate(t, func(at time.Duration) time.Duration {
		switch {
		case at > from && at < to:
			return -1
		case at > 3*time.Minute && at < 6*time.Minute:
			return 6 * time.Second
		}
		return 20 * time.Millisecond
	})
	if len(found) != 1 {
		t.Fatalf("found %+v, want one outage", found)
	}
	if off := (found[0].End - found[0].Start).dur() - (to - from); off.Abs() > 12*time.Second {
		t.Errorf("the outage's length is off by %v", off)
	}
}

// Late answers from just before don't hide that the cable was pulled.
func TestUnpluggedWhileTheLineIsFull(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		at := cut{"unplugged", 4 * time.Minute, 5 * time.Minute}
		l := lateNet{&fakeNet{start: time.Now(), cuts: []cut{at}}, nil}
		l.delay = func(since time.Duration) time.Duration {
			switch {
			case since > at.from && since < at.to:
				return -1
			case since > 3*time.Minute:
				return 6 * time.Second
			}
			return 20 * time.Millisecond
		}
		l.pings(t)
		n := &notes{}
		ctx, cancel := context.WithTimeout(t.Context(), 8*time.Minute)
		defer cancel()
		newWatcher(l, n, false).run(ctx)
		time.Sleep(2 * longWait)
		synctest.Wait()
		if len(n.outages) != 1 || !n.outages[0].Offline {
			t.Fatalf("found %+v, want one outage without a network", n.outages)
		}
		if off := (n.outages[0].End - n.outages[0].Start).dur() - (at.to - at.from); off.Abs() > 12*time.Second {
			t.Errorf("the outage's length is off by %v", off)
		}
	})
}

// One answer that was still under way when an outage began must not join those after it.
func TestALateAnswerBeforeALongOutageDoesntEraseIt(t *testing.T) {
	for _, before := range []time.Duration{0, time.Second, 3 * time.Second, 5 * time.Second} {
		const from, to = 4 * time.Minute, 5 * time.Minute
		found := watchLate(t, func(at time.Duration) time.Duration {
			switch {
			case at > from-before && at < from: // sent just before, held up by the queue
				return 4 * time.Second
			case at >= from && at < to:
				return -1
			case at >= to && at < 6*time.Minute:
				return 6 * time.Second
			}
			return 20 * time.Millisecond
		})
		if len(found) != 1 {
			t.Errorf("%v before: found %+v, want one outage", before, found)
		} else if off := (found[0].End - found[0].Start).dur() - (to - from); off.Abs() > 12*time.Second {
			t.Errorf("%v before: the outage's length is off by %v", before, off)
		}
	}
}

// Delays around what a look waits for: one look fails, and the next just gets its answer.
func TestDelaysAroundTheLimitAreNoOutage(t *testing.T) {
	for seed := range uint64(40) {
		found := watchLate(t, func(at time.Duration) time.Duration {
			if at > 3*time.Minute && at < 6*time.Minute {
				luck := rand.New(rand.NewPCG(seed, uint64(at)))
				return 2500*time.Millisecond + time.Duration(luck.Float64()*float64(time.Second))
			}
			return 20 * time.Millisecond
		})
		if len(found) != 0 {
			t.Errorf("run %d: found %+v", seed, found)
		}
	}
}
