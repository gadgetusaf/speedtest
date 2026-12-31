package main

import (
	"context"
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
		time.Sleep(2 * slowWait)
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
