package main

import (
	"fmt"
	"math"
	"time"
)

// Alerts about slow internet, for those who turned them on: one message when a low speed test was
// confirmed by a second, and one when the speed is back to usual.

const (
	spellMost = lineDays // by then, the slow speed is what is usual
	textMost  = 1900     // letters, as Discord takes 2000
)

// slowSpell is a time in which the internet is slow.
type slowSpell struct {
	Since ms      `json:"since"` // the test that confirmed it
	Down  float64 `json:"down"`
	Up    float64 `json:"up"`
	// What was usual before. Later on, the slow tests would change that.
	UsualDown float64 `json:"usualDown"`
	UsualUp   float64 `json:"usualUp"`
	// Why is what may explain it, or isn't known.
	Why string `json:"why,omitempty"`
	// Told means that a message said so.
	Told bool `json:"told,omitempty"`
	// Back is when it was as fast as usual again, with BackDown and BackUp.
	Back     ms      `json:"back,omitempty"`
	BackDown float64 `json:"backDown,omitempty"`
	BackUp   float64 `json:"backUp,omitempty"`
	// Sending is saved before a message goes out. If it is still there after a restart, the message
	// may have arrived, and counts as told: a finder that keeps crashing mustn't repeat it.
	Sending bool `json:"sending,omitempty"`
}

// good says if it makes sense, as files can be damaged.
func (s *slowSpell) good() bool {
	if s == nil {
		return true
	}
	speed := func(x float64) bool { return x > 0 && x < 1e7 }
	return s.Since > 0 && s.Since < math.MaxInt64/2 && s.Back >= 0 && s.Back < math.MaxInt64/2 && len(s.Why) < 300 &&
		speed(s.Down) && speed(s.Up) && speed(s.UsualDown) && speed(s.UsualUp) && (s.Back == 0 || speed(s.BackDown) && speed(s.BackUp))
}

func (s *slowSpell) restarted() *slowSpell {
	if s == nil || !s.Sending {
		return s
	}
	if s.Back > 0 {
		return nil
	}
	s.Told, s.Sending = true, false
	return s
}

// speed is told each speed test that the finder did by itself, once it is known what is usual.
func (a *alerts) speed(r speedTest, usualDown, usualUp float64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.on || !a.settings.Slow || r.Asked {
		return
	}
	s := a.q.Slow
	if s != nil && r.At.time().Sub(s.Since.time()).Abs() > spellMost {
		s = nil
	}
	switch {
	case r.Low && r.Again && s == nil:
		s = &slowSpell{Since: r.At, Down: r.Down, Up: r.Up, UsualDown: usualDown, UsualUp: usualUp, Why: r.homeText(usualDown, usualUp)}
		if r.Home == "unknown" {
			s.Why += " It isn't known what else your home was doing."
		}
	case r.Low && r.Again: // slow again before anyone heard that it was over
		s.Back = 0
	case s != nil && s.Back == 0 && r.Down >= lowShare*s.UsualDown && r.Up >= lowShare*s.UsualUp:
		s.Back, s.BackDown, s.BackUp = r.At, r.Down, r.Up
	}
	a.q.Slow = s
	a.save()
}

// tell puts it in words; "" if there is nothing new.
func (s *slowSpell) tell(now time.Time) string {
	if s == nil || s.Told && s.Back == 0 {
		return ""
	}
	since := whenIn(s.Since.time(), now)
	back := ""
	if s.Back > 0 {
		back = fmt.Sprintf("The speed is back to usual: %s down and %s up at %s.", mbpsText(s.BackDown), mbpsText(s.BackUp), whenIn(s.Back.time(), now))
	}
	if s.Told {
		return fmt.Sprintf("%s It was low since %s.", back, since)
	}
	text := fmt.Sprintf("The internet seemed slow at %s: %s down and %s up, where %s and %s are usual. The speed test before that was low too.%s",
		since, mbpsText(s.Down), mbpsText(s.Up), mbpsText(s.UsualDown), mbpsText(s.UsualUp), s.Why)
	if back != "" {
		text += " " + back
	}
	return text
}

// withSpeed adds what there is to say about the speed to a message, and notes that before it is
// sent. `over` means that it also says that the speed is back.
func (a *alerts) withSpeed(text string, now time.Time) (all string, s *slowSpell, over bool) {
	if s = a.q.Slow; s != nil && s.Back > 0 && s.Back < at(now.Add(-alertKeep)) {
		a.q.Slow = nil // too old to tell
		a.save()
		return text, nil, false
	}
	line := s.tell(now)
	if line == "" || len(text)+len(line) >= textMost {
		return text, nil, false // if it doesn't fit, it is in the next
	}
	s.Sending = true
	if a.save(); a.broken {
		s.Sending = false
		return text, nil, false // or each restart could send it again
	}
	if text != "" {
		text += "\n"
	}
	return text + line, s, s.Back > 0
}

// spoke notes if the message went out.
func (a *alerts) spoke(s *slowSpell, over, ok bool) {
	s.Sending = false
	switch {
	case !ok:
	case !over:
		s.Told = true
	case s.Back == 0: // and meanwhile it got slow again
		s.Told = false
	case a.q.Slow == s:
		a.q.Slow = nil
	}
	if a.on {
		a.save()
	}
}
