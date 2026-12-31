package main

import (
	"context"
	"net/netip"
	"testing"
	"testing/synctest"
	"time"
)

// sleepNet: the computer sleeps while an outage is on, in the middle of a look.
type sleepNet struct {
	*fakeNet
	at, wake time.Duration
}

func (f sleepNet) public(i int, second bool) (time.Duration, bool) {
	t := time.Since(f.start)
	if second && t >= f.at && t < f.wake {
		time.Sleep(f.wake - t) // frozen; the ping sent on waking is answered
		time.Sleep(20 * time.Millisecond)
		return 20 * time.Millisecond, true
	}
	return f.fakeNet.public(i, second)
}

func TestSleepDuringAnOutageIsntPartOfIt(t *testing.T) {
	var n notes
	synctest.Test(t, func(t *testing.T) {
		f := &fakeNet{start: time.Now(), cuts: []cut{{"line", 600 * time.Second, 630 * time.Second}}}
		s := sleepNet{fakeNet: f, at: 625 * time.Second, wake: 625*time.Second + 8*time.Hour}
		ctx, cancel := context.WithTimeout(t.Context(), 9*time.Hour)
		defer cancel()
		newWatcher(s, &n, false).run(ctx)
		time.Sleep(2 * slowWait)
	})
	if len(n.outages) != 1 || (n.outages[0].End-n.outages[0].Start).dur() > 35*time.Second {
		t.Errorf("an outage of 30 seconds, and then 8 hours of sleep: %+v", n.outages)
	}
}

// restartNet: silence costs as long as ask() takes on a second try.
type waitNet struct{ *fakeNet }

func (f waitNet) slow(second bool, r time.Duration, ok bool) (time.Duration, bool) {
	if second && !ok {
		time.Sleep(silence - pingWait)
	}
	return r, ok
}
func (f waitNet) router(a netip.Addr, second bool) (time.Duration, bool) {
	r, ok := f.fakeNet.router(a, second)
	return f.slow(second, r, ok)
}
func (f waitNet) public(i int, second bool) (time.Duration, bool) {
	r, ok := f.fakeNet.public(i, second)
	return f.slow(second, r, ok)
}

func TestAShortRestartIsAtHome(t *testing.T) {
	for _, d := range []float64{8, 12, 16, 20, 30} {
		var n notes
		synctest.Test(t, func(t *testing.T) {
			f := &fakeNet{start: time.Now(), cuts: []cut{{"home", seconds(600), seconds(600 + d)}, {"line", seconds(600), seconds(700)}}}
			ctx, cancel := context.WithTimeout(t.Context(), time.Hour)
			defer cancel()
			newWatcher(waitNet{f}, &n, false).run(ctx)
			time.Sleep(2 * slowWait)
		})
		if len(n.outages) != 1 || n.outages[0].Fault != atHome {
			t.Errorf("router gone %vs, line back after 100s: %+v", d, n.outages)
		}
	}
}

const silence = secondWait
