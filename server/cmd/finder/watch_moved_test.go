package main

import (
	"strings"
	"testing"
)

// secondRouterAnswers is a line that broke where a second router at home answers for the
// step at which the provider was on the network before.
func secondRouterAnswers(s *fndwatchSequenceState) { s.internet = false }

// Two homes often have routers with the same address. What was the provider's step in one
// can be a second router in the other, which mustn't put the blame on the provider's network.
func TestSameRouterAddressElsewhere(t *testing.T) {
	t.Run("after sleep", func(t *testing.T) {
		fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
			r.warm()
			r.net.set(func(s *fndwatchSequenceState) { s.at = 0 })
			r.rounds(3600, 3640, 2)
			r.net.set(secondRouterAnswers)
			r.round(3642)
			r.net.set(fndwatchSequenceWell)
			r.round(3644)
			r.same("outages", r.outages, []string{"outside 3641-3643"})
		})
	})
	t.Run("after changing networks awake", func(t *testing.T) {
		fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
			r.warm()
			r.net.set(func(s *fndwatchSequenceState) { s.offline = true })
			r.rounds(60, 66, 1)
			r.net.set(func(s *fndwatchSequenceState) { fndwatchSequenceWell(s); s.at = 0 })
			r.rounds(70, 90, 2)
			r.net.set(secondRouterAnswers)
			r.round(92)
			r.net.set(fndwatchSequenceWell)
			r.round(94)
			r.same("outages", r.outages, []string{"home 59-68 offline", "outside 91-93"})
		})
	})
	t.Run("at home again, and one search fails", func(t *testing.T) {
		fndwatchSequenceTest(t, func(r *fndwatchSequenceRig) {
			r.warm()
			r.net.set(func(s *fndwatchSequenceState) { s.at = 0 })
			r.round(3600)
			r.net.set(func(s *fndwatchSequenceState) { s.at = 3 })
			r.rounds(3602, 3608, 2)
			r.times("find", 0, 3600, 3604)
			r.net.set(fndwatchSequenceLine)
			r.round(3610)
			r.net.set(fndwatchSequenceWell)
			r.round(3612)
			r.same("outages", r.outages, []string{"line 3609-3611"})
		})
	})
}

// A connection can be so busy that pings wait for more than a second, and so count as lost.
// The good ones from before the speed test began don't show that it copes well.
func TestLagLostWhileBusyIsNotLittle(t *testing.T) {
	f := fndlagHostileCalm()
	f.set(2, 110, 260, fndlagHostileLost)
	got := fndlagHostileResult(t, f)
	if !strings.Contains(got, "for a while most got lost") || strings.Contains(got, "if the speed test ran") {
		t.Errorf("half of the pings got lost, but:\n%s", got)
	}
}
