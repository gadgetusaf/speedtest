package main

import (
	"fmt"
	"slices"
	"strings"
)

// place is where pings get lost or slow. web/finder.ts places them the same way;
// testdata/placing.json checks both.
type place string

const (
	fine      place = ""        // too little to speak of
	inHome    place = "home"    // up to the router
	onTheLine place = "line"    // between the router and the provider
	farther   place = "beyond"  // after the provider's first step
	homeLine  place = "inside"  // at home or on the line: the router can't be judged
	afterHome place = "after"   // after the router: the provider can't be judged
	nowhere   place = "unclear" // spread out, or no step can be judged
)

var placeNames = []struct {
	place place
	name  string
}{
	{inHome, "at home"}, {onTheLine, "on the line to your provider"}, {afterHome, "after your router"},
	{homeLine, "at home or on the line"}, {farther, "in the provider's network or beyond"}, {nowhere, "unclear where"},
}

// tally counts pings in an hour to the router, the provider and the internet: how many
// were sent, got lost, and were answered slowly.
type tally [3][3]int

const (
	slowBy   = 60  // ms above usual, the same as where the page starts to give advice
	minPings = 300 // 10 minutes
)

// kind is what to place, by its column in a tally.
type kind int

const (
	loss kind = 1
	lag  kind = 2
)

// worth is the share of pings from which it is worth mentioning.
func (k kind) worth() float64 {
	if k == loss {
		return 0.01
	}
	return 0.05
}

func (t tally) share(step int, k kind) float64 {
	n := t[step][0]
	if k == lag { // only those that came back
		n -= t[step][1]
	}
	if n <= 0 {
		return 0
	}
	return float64(t[step][k]) / float64(n)
}

// judges says if the router and the provider can be used as evidence. Many answer pings
// late or not at all when they are busy, which shows when the internet is fine.
func judges(hours []tally, k kind) (ok [2]bool) {
	var calm tally
	for _, t := range hours {
		if t[2][0] >= minPings && t.share(2, k) < k.worth()/2 {
			for i := range t {
				for j := range t[i] {
					calm[i][j] += t[i][j]
				}
			}
		}
	}
	for i := range ok {
		ok[i] = calm.share(i, k)-calm.share(2, k) < k.worth()/2
	}
	return ok
}

// where places one hour. Each ping is a packet of its own, so what was lost in one round
// says nothing about where. Only shares of many pings do.
func (t tally) where(k kind, judge [2]bool) place {
	all := t.share(2, k)
	if t[2][0] < minPings || all < k.worth() {
		return fine
	}
	for i := range judge {
		// A step that never answered shows nothing, and more than on the whole way can
		// only be the step's own doing.
		judge[i] = judge[i] && t[i][0] >= t[2][0]/2 && t[i][0] > t[i][1] && t.share(i, k) <= all*1.5+k.worth()
	}
	return locate(t.share(0, k), t.share(1, k), all, judge)
}

// locate finds the step that adds at least two thirds of what the whole way has.
func locate(router, provider, all float64, judge [2]bool) place {
	if !judge[1] {
		provider = all
	}
	provider = min(provider, all)
	router = min(router, provider)
	enough := all*2/3 - 1e-9 // shares are rarely exact
	switch {
	case !judge[0] && !judge[1]:
		return nowhere
	case !judge[0] && provider >= enough:
		return homeLine
	case router >= enough && judge[0]:
		return inHome
	case all-provider >= enough:
		return farther
	case judge[0] && provider-router >= enough && judge[1]:
		return onTheLine
	case judge[0] && provider-router >= enough:
		return afterHome
	}
	return nowhere
}

func measured(hours []hour) (ts []tally) {
	for _, h := range hours {
		if h.Steps[2][0] >= minPings {
			ts = append(ts, h.Steps)
		}
	}
	return ts
}

// troubles says in how many hours pings got lost or slow, and where. `all` is everything
// known, which shows which steps to trust.
func troubles(hours, all []hour) []string {
	ts, known := measured(hours), measured(all)
	if len(ts) == 0 {
		return nil
	}
	var out []string
	mayBeOwn := false
	for _, k := range []kind{loss, lag} {
		judge := judges(known, k)
		counts := map[place]int{}
		n := 0
		for _, t := range ts {
			if p := t.where(k, judge); p != fine {
				counts[p]++
				n++
			}
		}
		what := "1% or more of pings got lost"
		if k == lag {
			what = fmt.Sprintf("5%% or more of pings took %d ms longer than usual", slowBy)
			mayBeOwn = counts[onTheLine]+counts[afterHome]+counts[homeLine] > 0
		}
		if n == 0 {
			out = append(out, fmt.Sprintf("In none of %s %s.", hoursText(len(ts)), what))
			continue
		}
		var parts []string
		for _, p := range placeNames {
			if c := counts[p.place]; c > 0 {
				parts = append(parts, fmt.Sprintf("%d %s", c, p.name))
			}
		}
		out = append(out, fmt.Sprintf("In %d of %s %s: %s.", n, hoursText(len(ts)), what, strings.Join(parts, ", ")))
	}
	if mayBeOwn {
		out = append(out, "Slow pings on the line often come from big downloads or uploads at home, not from the provider.")
	}
	return out
}

// typically is the ping when nothing is in the way: a quarter are faster.
func typically(v []float64) float64 {
	if len(v) == 0 {
		return 0
	}
	return slices.Sorted(slices.Values(v))[len(v)/4]
}

// timings collects the first pings of an hour: the router, the provider and each of
// the public services, whose distances differ. A VPN makes them longer.
type timings struct {
	sent  [ways]int
	pings [ways][]float64
	past  [ways][]float64 // what was typical in each hour of the last day
}

// Where the public services begin in timings.
const (
	direct     = 2
	throughVPN = direct + len(publicServices)
	ways       = throughVPN + len(publicServices)
)

func (m *timings) add(i int, rtt float64, ok bool) {
	m.sent[i]++
	if ok {
		m.pings[i] = append(m.pings[i], rtt)
	}
}

func (m *timings) public() []float64 { return slices.Concat(m.pings[direct:]...) }

func (m *timings) tally() (t tally) {
	var each [len(m.sent)][3]int
	for i, v := range m.pings {
		usual := slices.Min(append([]float64{typically(v)}, m.past[i]...))
		each[i] = [3]int{m.sent[i], m.sent[i] - len(v), 0}
		for _, p := range v {
			if p >= usual+slowBy {
				each[i][2]++
			}
		}
	}
	t[0], t[1] = each[0], each[1]
	addPublic(&t, each[direct:throughVPN])
	addPublic(&t, each[throughVPN:])
	return t
}

// addPublic leaves out a service that ignores pings, which shows nothing, and one that is
// far worse than both others, which has a problem of its own.
func addPublic(t *tally, public [][3]int) {
	for i, s := range public {
		odd := s[0] == s[1]
		for _, k := range []kind{loss, lag} {
			worst := 0.0
			for j, o := range public {
				if j != i {
					worst = max(worst, tally{2: o}.share(2, k))
				}
			}
			odd = odd || tally{2: s}.share(2, k) > 3*worst+k.worth()
		}
		if !odd {
			for c := range s {
				t[2][c] += s[c]
			}
		}
	}
}

// next starts another hour.
func (m *timings) next() {
	for i, v := range m.pings {
		if len(v) >= minPings/3 {
			m.past[i] = append(m.past[i], typically(v))
			m.past[i] = m.past[i][max(0, len(m.past[i])-24):]
		}
		m.sent[i], m.pings[i] = 0, nil
	}
}

func hoursText(n int) string {
	if n == 1 {
		return "1 hour"
	}
	return fmt.Sprintf("%d hours", n)
}
