package main

import (
	"context"
	"os"
	"strconv"
	"testing"
	"testing/synctest"
	"time"
)

// A disk that takes long to save isn't a computer that sleeps, which would end the outage.
func TestASlowDiskDoesntSplitAnOutage(t *testing.T) {
	was, watch := settle, stopwatch
	t.Cleanup(func() { settle, stopwatch = was, watch })
	stopwatch = func() func() time.Duration { // Windows' own doesn't know the time in here
		begun := time.Now()
		return func() time.Duration { return time.Since(begun) }
	}
	synctest.Test(t, func(t *testing.T) {
		begun, stalls := time.Now(), 0
		settle = func(*os.File) error {
			if stalls == 0 && time.Since(begun) > 6*time.Minute {
				stalls++
				time.Sleep(11 * time.Second)
			}
			return nil
		}
		s, unlock, err := openStore(t.TempDir(), func(string) {})
		if err != nil {
			t.Fatal(err)
		}
		defer unlock()
		f := &fakeNet{start: begun, cuts: []cut{{"line", 5 * time.Minute, 10 * time.Minute}}}
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Minute)
		defer cancel()
		newWatcher(f, s, false).run(ctx)
		time.Sleep(2 * slowWait)
		r, err := load(s.dir, time.Now())
		if err != nil || stalls != 1 || len(r.Outages) != 1 {
			t.Fatalf("%d stalls, %v, outages %+v", stalls, err, r.Outages)
		}
		if off := (r.Outages[0].End - r.Outages[0].Start).dur() - 5*time.Minute; off.Abs() > 3*time.Second {
			t.Errorf("the outage's length is off by %v", off)
		}
	})
}

// Some computers start with a wrong clock until they are online.
func TestAWrongYearDeletesNothing(t *testing.T) {
	s, unlock, err := openStore(t.TempDir(), func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	now := time.Now()
	old := now.Add(-keepFor - 48*time.Hour)
	s.hour(hour{At: at(old.Truncate(time.Hour)), Rounds: 1})
	s.hour(hour{At: at(now.Truncate(time.Hour)), Rounds: 9})
	if err := s.prune(now.AddDate(3, 0, 0)); err != nil {
		t.Fatal(err)
	}
	r, err := load(s.dir, now)
	if err != nil || len(r.Hours) != 1 || r.Hours[0].Rounds != 9 {
		t.Errorf("got %v, %+v; want the new hour and not the old one", err, r.Hours)
	}
}

func TestAWishWhileTheFinderStartsIsHeard(t *testing.T) {
	dir, port := t.TempDir(), freePort(t)
	if err := savePrivately(dir, homeAskName, []byte(`{"ask":"early","at":`+strconv.FormatInt(int64(at(clock())), 10)+`}`)); err != nil {
		t.Fatal(err)
	}
	live(t, dir, port, false)
	for range 100 {
		if loadHome(dir).Ask == "early" {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Error("nobody answered")
}
