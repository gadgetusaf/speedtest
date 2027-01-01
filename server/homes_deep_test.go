package main

import (
	"errors"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

// steady lets finders report every minute, long enough for all doubts to end.
func (s *homeSite) steady(fs ...*testFinder) {
	s.t.Helper()
	for range 12 {
		s.pass(time.Minute)
		for _, f := range fs {
			if status := f.state(); status != http.StatusOK {
				s.t.Fatalf("state: %d", status)
			}
		}
	}
	s.deliver()
	s.pushed = nil
}

// Requests can overtake each other between reading the clock and getting their turn.
func TestLookOutOfOrder(t *testing.T) {
	s := newHomeSite(t, 2)
	f := s.paired()
	f.state()
	s.pass(3 * time.Minute)
	s.h.mu.Lock()
	defer s.h.mu.Unlock()
	anyone, saved, trusted := s.h.anyone, s.h.saved, s.h.trusted
	if got := s.h.look(s.at.Add(-time.Second)); !got.Equal(s.at) {
		t.Errorf("time went back by %v", s.at.Sub(got))
	}
	if !s.h.anyone.Equal(anyone) || !s.h.saved.Equal(saved) || !s.h.trusted.Equal(trusted) {
		t.Error("a request that was overtaken counts as a clock that was set back")
	}
	s.h.look(s.at.Add(-time.Hour))
	if !s.h.trusted.Equal(s.at.Add(-time.Hour)) {
		t.Error("a clock that was set back isn't noticed")
	}
}

// When this site can't be reached, all homes fall silent at once. That alarms nobody at first.
func TestAllSilentAtOnce(t *testing.T) {
	s := newHomeSite(t, 2)
	f, g := s.paired(), s.paired()
	f.messages(aPhone, true)
	g.messages(aLaptop, true)
	s.steady(f, g)

	// Less than 5 minutes, but the second finder waits longer before it tries again.
	s.pass(4*time.Minute + 30*time.Second)
	f.state()
	for range 3 {
		s.pass(time.Minute)
		f.state()
	}
	g.state()
	s.deliver()
	if len(s.pushed) != 0 || g.look().Away != nil {
		t.Errorf("messages about a short break of our own: %v", s.pushed)
	}

	s.steady(f, g)
	s.pass(2*silentAfter - time.Minute)
	f.want("after 9 minutes", "silent")
	if len(s.pushed) != 0 {
		t.Errorf("alarmed before the homes could come back: %v", s.pushed)
	}
	s.pass(time.Minute)
	if len(s.pushed) != 2 {
		t.Errorf("after 10 minutes: %v", s.pushed)
	}

	// One alone is told of after 5 minutes, as ever.
	f.state()
	g.state()
	s.steady(f, g)
	for range 5 {
		s.pass(time.Minute)
		f.state()
	}
	if len(s.pushed) != 1 || s.pushed[0] != aLaptop {
		t.Errorf("one of two is silent: %v", s.pushed)
	}
}

func TestPushServiceDownForAWhile(t *testing.T) {
	s := newHomeSite(t, 1)
	f := s.paired()
	f.messages(aPhone, true)
	f.messages(aLaptop, true)
	s.steady(f)
	s.answer = func(string) (int, error) { return http.StatusServiceUnavailable, nil }
	s.pass(2 * silentAfter)
	if len(s.pushed) != 6 {
		t.Errorf("%d tries in the first 5 minutes, not 3 for each", len(s.pushed))
	}
	s.answer, s.pushed = nil, nil
	if status := f.messages(aLaptop, false); status != http.StatusNoContent {
		t.Fatalf("turning off: %d", status)
	}
	s.pass(2 * time.Hour)
	if len(s.pushed) != 1 || s.pushed[0] != aPhone {
		t.Errorf("once the service is back: %v", s.pushed)
	}
}

func TestResultsThatCannotBeRead(t *testing.T) {
	s := newHomeSite(t, 1)
	f := s.paired()
	get := func() int {
		status, _, _ := s.do("GET", "/api/home/results", nil, "X-Home", f.id, "X-Home-Read", f.read)
		return status
	}
	if status := get(); status != http.StatusNotFound {
		t.Errorf("before there are any: %d", status)
	}
	f.put("results", []byte("results"))
	path := s.h.resultsPath(f.id)
	os.Remove(path)
	if err := os.Mkdir(path, 0o700); err != nil { // opens, but can't be read
		t.Fatal(err)
	}
	if status := get(); status != http.StatusServiceUnavailable {
		t.Errorf("with a disk that fails: %d, as if there were none", status)
	}
}

// Told is saved at once, so without more a restart would lose a message that didn't get through.
func TestRestartKeepsAMessageThatIsOwed(t *testing.T) {
	silence := func(t *testing.T) (*homeSite, *testFinder) {
		s := newHomeSite(t, 1)
		f := s.paired()
		f.messages(aPhone, true)
		f.messages(aLaptop, true)
		s.steady(f)
		s.answer = func(e string) (int, error) {
			if e == aPhone {
				return http.StatusServiceUnavailable, nil
			}
			return http.StatusCreated, nil
		}
		s.pass(silentAfter + homeTick)
		if !s.h.all[f.id].Told || len(s.pushed) < 2 {
			t.Fatalf("not told: %v", s.pushed)
		}
		s.h.close()
		s.answer, s.pushed = nil, nil
		s.start(1)
		return s, f
	}

	t.Run("still silent", func(t *testing.T) {
		s, f := silence(t)
		s.pass(settling - homeTick)
		if len(s.pushed) != 0 {
			t.Errorf("told before we can tell: %v", s.pushed)
		}
		s.pass(time.Hour)
		if len(s.pushed) != 1 || s.pushed[0] != aPhone {
			t.Errorf("got %v, not one for the phone", s.pushed)
		}
		if b, _ := os.ReadFile(s.h.path(f.id)); strings.Contains(string(b), "waiting") {
			t.Error("the file still says it is owed")
		}
		s.start(1)
		s.pass(2 * time.Hour)
		if len(s.pushed) != 1 {
			t.Errorf("told again after another restart: %v", s.pushed)
		}
	})

	t.Run("no network at first", func(t *testing.T) {
		s, _ := silence(t)
		s.answer = func(string) (int, error) { return 0, errors.New("no route to host") }
		s.pass(settling)
		s.answer, s.pushed = nil, nil
		s.pass(time.Hour)
		if len(s.pushed) != 1 || s.pushed[0] != aPhone {
			t.Errorf("got %v, not one for the phone", s.pushed)
		}
	})

	t.Run("back meanwhile", func(t *testing.T) {
		s, f := silence(t)
		f.state()
		s.deliver()
		n := len(s.pushed)
		for range 30 {
			s.pass(time.Minute)
			f.state()
		}
		if n != 2 || len(s.pushed) != n || s.h.all[f.id].Waiting != nil {
			t.Errorf("%d messages about the return, then %v", n, s.pushed)
		}
	})

	t.Run("turned off meanwhile", func(t *testing.T) {
		s, f := silence(t)
		f.messages(aPhone, false)
		if b, _ := os.ReadFile(s.h.path(f.id)); strings.Contains(string(b), aPhone) {
			t.Error("the address of a device without messages is still stored")
		}
		s.pass(time.Hour)
		if len(s.pushed) != 0 {
			t.Errorf("got %v", s.pushed)
		}
	})
}
