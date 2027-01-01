package main

import (
	"errors"
	"net/http"
	"os"
	"slices"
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

// A computer without a battery starts years ago, and a minute later its clock is set right.
func TestHomesSurviveAClockFarBehind(t *testing.T) {
	s := newHomeSite(t, 2)
	f := s.paired()
	f.state()
	s.h.close()
	heard := s.at
	late := heard.Add(3 * 24 * time.Hour)
	for range 2 { // the second start must not take the first one's word
		s.at = time.Unix(1000, 0)
		s.start(2)
		f.messages(aPhone, true) // saves the home
		s.pass(time.Minute)
		f.messages(aPhone, false)
		if got := f.look().Heard; got > s.at.UnixMilli() {
			t.Errorf("heard from in the future: %d", got)
		}
	}
	s.at = late
	s.pass(2 * time.Hour)
	if s.h.all[f.id] == nil {
		t.Fatal("deleted after 3 days of silence")
	}
	if got := f.look().Heard; got != heard.UnixMilli() {
		t.Errorf("last heard from at %v, want %v", time.UnixMilli(got), heard)
	}

	// The same while the server runs.
	s.at = time.Unix(1000, 0)
	s.pass(time.Minute)
	s.at = late.Add(3 * time.Hour)
	s.pass(2 * time.Hour)
	if s.h.all[f.id] == nil || f.look().Heard != heard.UnixMilli() {
		t.Error("a clock that was wrong for a minute counts as years of silence")
	}
	s.at = heard.Add(homeKept + time.Hour)
	s.pass(2 * time.Hour)
	if s.h.all[f.id] != nil {
		t.Error("still there after 90 days")
	}
}

func TestInvitationsSurviveAClockAhead(t *testing.T) {
	s := newHomeSite(t, 2)
	code, right := s.invite(), s.at
	s.at = right.AddDate(1, 0, 0)
	s.start(2)
	s.invite()
	s.pass(30 * time.Minute)
	if status := s.finder().pair(code); status != http.StatusForbidden {
		t.Errorf("one that seems too old: %d", status)
	}
	if n := s.h.invited(s.at); n != 1 || len(s.h.invites.now()) != 2 {
		t.Errorf("%d invitations seem usable", n)
	}
	s.at = right.Add(time.Hour)
	if status := s.finder().pair(code); status != http.StatusCreated {
		t.Errorf("once the clock is right: %d", status)
	}
	s.at = right.AddDate(2, 0, 0)
	s.pass(2 * time.Hour)
	if n := len(s.h.invites.now()); n != 0 {
		t.Errorf("%d old invitations are kept", n)
	}
}

func TestRestartKeepsTheMessageAboutAReturn(t *testing.T) {
	for _, tried := range []bool{true, false} {
		s := newHomeSite(t, 1)
		f := s.paired()
		f.messages(aPhone, true)
		f.messages(aLaptop, true)
		s.steady(f)
		s.pass(silentAfter + homeTick)
		s.answer = func(e string) (int, error) {
			if e == aPhone {
				return http.StatusServiceUnavailable, nil
			}
			return http.StatusCreated, nil
		}
		f.state()
		want := 2
		if tried { // or the restart comes before the first try
			s.deliver()
			want = 1 // the laptop has it
		}
		s.h.close()
		s.answer, s.pushed = nil, nil
		s.start(1)
		for range 30 {
			s.pass(time.Minute)
			f.state()
		}
		if len(s.pushed) != want || !slices.Contains(s.pushed, aPhone) {
			t.Errorf("tried %v: got %v, want %d with the phone", tried, s.pushed, want)
		}
		if b, _ := os.ReadFile(s.h.path(f.id)); strings.Contains(string(b), "waiting") {
			t.Error("the file still says it is owed")
		}
	}
}

func TestDeletingUnknownHomesIsLimited(t *testing.T) {
	s := newHomeSite(t, 1)
	f := s.paired()
	s.h.clients = map[string]bucket{}
	ask := func(id string) int {
		status, _, _ := s.do("DELETE", "/api/home", nil, "X-Home", id, "X-Home-Delete", f.drop)
		return status
	}
	if status := ask(strings.Repeat("a", 32)); status != http.StatusNoContent || len(s.h.clients) != 1 {
		t.Fatalf("an unknown one: %d, counted for %d", status, len(s.h.clients))
	}
	for who := range s.h.clients {
		s.h.clients[who] = bucket{1, s.at} // as if it had asked all hour
	}
	if status := ask(f.id); status != http.StatusNoContent { // and counts once
		t.Errorf("a real one: %d", status)
	}
	if status := ask(strings.Repeat("b", 32)); status != http.StatusTooManyRequests {
		t.Errorf("one too many: %d", status)
	}
}
