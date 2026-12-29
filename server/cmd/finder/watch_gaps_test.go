package main

import (
	"slices"
	"testing"
)

// Both outages beside the pings are saved as soon as they are known, and again when one ends.
func TestGapsFndwatchSlowOutagesSaved(t *testing.T) {
	fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
		r.warm()
		r.saves = nil
		r.net.set(func(s *fndwatchSequenceState) { s.lookup, s.site = false, false })
		r.rounds(60, 90, 2)
		r.net.set(func(s *fndwatchSequenceState) { s.site = true })
		r.rounds(92, 100, 2)
		if want := []string{"60:", "70: dns 55-68 site 55-68", "94: dns 55-92"}; !slices.Equal(r.saves, want) {
			r.t.Errorf("saved %q, want %q", r.saves, want)
		}
	})
}
