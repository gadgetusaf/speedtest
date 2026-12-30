package main

import (
	"context"
	"fmt"
	"math"
	"math/rand/v2"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

const (
	fndplaceHostileNoLoss = "In none of %s 1%% or more of pings got lost."
	fndplaceHostileNoLag  = "In none of %s 5%% or more of pings took 60 ms longer than usual."
	fndplaceHostileOwn    = "Slow pings on the line often come from big downloads or uploads at home, not from the provider."
)

func fndplaceHostileNone(hours int) []string {
	return []string{fmt.Sprintf(fndplaceHostileNoLoss, hoursText(hours)), fmt.Sprintf(fndplaceHostileNoLag, hoursText(hours))}
}

func fndplaceHostileHours(ts ...tally) (hours []hour) {
	for _, t := range ts {
		hours = append(hours, hour{Rounds: 1800, Steps: t})
	}
	return hours
}

func fndplaceHostileSame(t *testing.T, got, want []string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Errorf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

// What is on the disk may be old, cut short or edited. One bad line mustn't take the
// others with it, nor be counted as an hour that was measured.
func TestHostileFilesfndplace(t *testing.T) {
	now := time.Date(2026, 3, 4, 12, 0, 0, 0, time.UTC)
	first := at(now.Add(-5 * time.Hour))
	line := func(n int, steps string) string {
		return fmt.Sprintf(`{"hour":{"at":%d,"watched":3600000,"rounds":1800%s}}`, first+ms(n)*3_600_000, steps)
	}
	calm := line(0, `,"steps":[[1800,0,0],[1800,0,0],[1800,0,0]]`)
	const lossBeyond = "In 1 of %s 1%% or more of pings got lost: 1 in the provider's network or beyond."
	for _, c := range []struct {
		name, log, now string
		want           []string
	}{
		{name: "an older finder's hour between newer ones", log: calm + "\n" + line(1, ""), want: fndplaceHostileNone(1)},
		{name: "only the router's step", log: line(1, `,"steps":[[1800,1800,0]]`)},
		{name: "the internet's step lacks its counts", log: line(1, `,"steps":[[1800,0,0],[1800,0,0],[1800]]`), want: fndplaceHostileNone(1)},
		{name: "a step and a column too many", log: line(1, `,"steps":[[1800,0,0,9],[1800,0,0,9],[1800,54,0,900],[1800,1800,0]]`),
			want: []string{fmt.Sprintf(lossBeyond, hoursText(1)), fmt.Sprintf(fndplaceHostileNoLag, hoursText(1))}},
		{name: "counts are words", log: line(1, `,"steps":[["1800","0","0"],["1800","0","0"],["1800","54","0"]]`) + "\n" + calm, want: fndplaceHostileNone(1)},
		{name: "cut short within the steps", log: calm + "\n" + strings.TrimSuffix(line(1, `,"steps":[[1800,0,0],[1800,0,0],[1800,54,0]]`), `,0]]}}`), want: fndplaceHostileNone(1)},
		{name: "an hour in two parts, each too short to judge",
			log: line(1, `,"steps":[[200,0,0],[200,0,0],[200,4,0]]`), now: line(1, `,"steps":[[200,0,0],[200,0,0],[200,4,0]]`),
			want: []string{fmt.Sprintf(lossBeyond, hoursText(1)), fmt.Sprintf(fndplaceHostileNoLag, hoursText(1))}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			for name, text := range map[string]string{logName: c.log, nowName: c.now} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			r, err := load(dir, now)
			if err != nil {
				t.Fatal(err)
			}
			fndplaceHostileSame(t, troubles(r.Hours, r.Hours), c.want)
		})
	}
}

func TestHostileCountsfndplace(t *testing.T) {
	const loss1 = "In 1 of 1 hour 1% or more of pings got lost: 1 "
	for _, c := range []struct {
		name  string
		hours []tally
		want  []string
	}{
		{"one ping too few, all lost", []tally{{{299, 299, 0}, {299, 299, 0}, {299, 299, 0}}, {{1800, 0, 0}, {1800, 0, 0}, {1800, 0, 0}}}, fndplaceHostileNone(1)},
		// None came back, so none of them was slow, and no step shows anything.
		{"every ping lost at every step", []tally{{{1800, 1800, 0}, {1800, 1800, 0}, {1800, 1800, 0}}},
			[]string{loss1 + "unclear where.", fmt.Sprintf(fndplaceHostileNoLag, hoursText(1))}},
		{"every place at once", []tally{
			{{1800, 0, 0}, {1800, 0, 0}, {1800, 90, 0}},
			{{0, 0, 0}, {0, 0, 0}, {1800, 90, 0}},
			{{0, 0, 0}, {1800, 90, 0}, {1800, 90, 0}},
			{{1800, 0, 0}, {0, 0, 0}, {1800, 90, 0}},
			{{1800, 0, 0}, {1800, 90, 0}, {1800, 90, 0}},
			{{1800, 90, 0}, {1800, 90, 0}, {1800, 90, 0}},
		}, []string{"In 6 of 6 hours 1% or more of pings got lost: 1 at home, 1 on the line to your provider, 1 after your router, 1 at home or on the line, 1 in the provider's network or beyond, 1 unclear where.",
			fmt.Sprintf(fndplaceHostileNoLag, hoursText(6))}},
		// Slow is a share of the pings that came back: 60 of 900, not of 1800.
		{"half lost, a few of the rest slow", []tally{{{1800, 900, 60}, {1800, 900, 60}, {1800, 900, 60}}},
			[]string{loss1 + "at home.", "In 1 of 1 hour 5% or more of pings took 60 ms longer than usual: 1 at home."}},
	} {
		t.Run(c.name, func(t *testing.T) {
			fndplaceHostileSame(t, allTroubles(fndplaceHostileHours(c.hours...)), c.want)
		})
	}
}

// The hint about big downloads belongs to lag that may be on the line, and to nothing else.
func TestHostileOwnTrafficfndplace(t *testing.T) {
	for _, c := range []struct {
		name  string
		steps tally
		where string
		hint  bool
	}{
		{"home", tally{{1800, 0, 400}, {1800, 0, 400}, {1800, 0, 400}}, "at home", false},
		{"after a router without a provider", tally{{1800, 0, 0}, {0, 0, 0}, {1800, 0, 400}}, "after your router", true},
		{"no router", tally{{0, 0, 0}, {1800, 0, 400}, {1800, 0, 400}}, "at home or on the line", true},
		{"beyond", tally{{1800, 0, 0}, {1800, 0, 0}, {1800, 0, 400}}, "in the provider's network or beyond", false},
		{"nothing to judge by", tally{{0, 0, 0}, {0, 0, 0}, {1800, 0, 400}}, "unclear where", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			want := []string{fmt.Sprintf(fndplaceHostileNoLoss, hoursText(1)), "In 1 of 1 hour 5% or more of pings took 60 ms longer than usual: 1 " + c.where + "."}
			if c.hint {
				want = append(want, fndplaceHostileOwn)
			}
			fndplaceHostileSame(t, allTroubles(fndplaceHostileHours(c.steps)), want)
		})
	}
	t.Run("loss on the line", func(t *testing.T) {
		got := allTroubles(fndplaceHostileHours(tally{{1800, 0, 0}, {1800, 90, 0}, {1800, 90, 0}}))
		fndplaceHostileSame(t, got, []string{"In 1 of 1 hour 1% or more of pings got lost: 1 on the line to your provider.", fmt.Sprintf(fndplaceHostileNoLag, hoursText(1))})
	})
}

// Steps that lie: they answer late, seldom or never, whatever the connection does.
func TestHostileStepsfndplace(t *testing.T) {
	for _, c := range []struct {
		name string
		kind kind
		hour tally
		want place
	}{
		{"a busy router answers late", lag, tally{{1800, 0, 1700}, {1800, 0, 400}, {1800, 0, 410}}, homeLine},
		{"a busy provider answers late", lag, tally{{1800, 0, 0}, {1800, 0, 1700}, {1800, 0, 410}}, afterHome},
		{"a router asked in less than half of the hour", loss, tally{{899, 0, 0}, {1800, 90, 0}, {1800, 90, 0}}, homeLine},
		{"a provider asked in less than half of the hour", loss, tally{{1800, 0, 0}, {899, 0, 0}, {1800, 90, 0}}, afterHome},
		{"a silent router and lag", lag, tally{{1800, 1800, 0}, {1800, 0, 400}, {1800, 0, 400}}, homeLine},
		{"a silent provider and lag", lag, tally{{1800, 0, 0}, {1800, 1800, 0}, {1800, 0, 400}}, afterHome},
		{"both silent and lag", lag, tally{{1800, 1800, 0}, {1800, 1800, 0}, {1800, 0, 400}}, nowhere},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := c.hour.where(c.kind, judges([]tally{c.hour}, c.kind)); got != c.want {
				t.Errorf("%v is placed %q, want %q", c.hour, got, c.want)
			}
		})
	}
}

func TestHostileEvidencefndplace(t *testing.T) {
	calm := tally{{1800, 0, 0}, {1800, 0, 0}, {1800, 0, 0}}
	for _, c := range []struct {
		name  string
		hours []tally
		want  [2]bool
	}{
		{"a few pings right after starting prove nothing", []tally{{{299, 299, 0}, {299, 299, 0}, {299, 0, 0}}}, [2]bool{true, true}},
		// 6 of 2100 is little, though it is 2% of the short hour.
		{"a short hour weighs less than a whole one", []tally{calm, {{300, 6, 0}, {300, 0, 0}, {300, 0, 0}}}, [2]bool{true, true}},
		{"each step is judged by its own pings", []tally{calm, {{1800, 0, 0}, {1800, 400, 0}, {1800, 0, 0}}}, [2]bool{true, false}},
		{"what happens in a bad hour isn't held against them", []tally{{{1800, 400, 0}, {1800, 400, 0}, {1800, 90, 0}}}, [2]bool{true, true}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := judges(c.hours, loss); got != c.want {
				t.Errorf("%v: %v, want %v", c.hours, got, c.want)
			}
		})
	}
	// An answer from farther away clears everything before it.
	t.Run("a step worse than the one after it", func(t *testing.T) {
		if got := locate(0.5, 0, 0.5, [2]bool{true, true}); got != farther {
			t.Errorf("a provider that lost nothing: %q, want %q", got, farther)
		}
	})
}

func fndplaceHostileAdd(m *timings, step, n int, rtt float64, ok bool) {
	for range n {
		m.add(step, rtt, ok)
	}
}

func TestHostileTimingsfndplace(t *testing.T) {
	// later is one step's count in an hour of 100 ms, after what `before` did.
	later := func(before func(m *timings)) [3]int {
		var m timings
		before(&m)
		fndplaceHostileAdd(&m, 0, 300, 100, true)
		return m.tally()[0]
	}
	quick := func(m *timings) {
		fndplaceHostileAdd(m, 0, 300, 5, true)
		m.next()
	}
	slowHours := func(n int) func(m *timings) {
		return func(m *timings) {
			quick(m)
			for range n {
				fndplaceHostileAdd(m, 0, 300, 100, true)
				m.next()
			}
		}
	}
	for _, c := range []struct {
		name   string
		before func(m *timings)
		want   [3]int
	}{
		{"an hour without an answer isn't a ping of 0", func(m *timings) {
			fndplaceHostileAdd(m, 0, 1800, 0, false)
			m.next()
		}, [3]int{300, 0, 0}},
		{"too few answers to know what is usual", func(m *timings) {
			fndplaceHostileAdd(m, 0, 99, 5, true)
			fndplaceHostileAdd(m, 0, 1000, 0, false)
			m.next()
		}, [3]int{300, 0, 0}},
		{"just enough answers", func(m *timings) {
			fndplaceHostileAdd(m, 0, 100, 5, true)
			m.next()
		}, [3]int{300, 0, 300}},
		{"idle hours don't push out what was usual", func(m *timings) {
			quick(m)
			for range 1000 {
				m.next()
			}
		}, [3]int{300, 0, 300}},
		{"remembered for a day", slowHours(23), [3]int{300, 0, 300}},
		{"but not for longer", slowHours(24), [3]int{300, 0, 0}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := later(c.before); got != c.want {
				t.Errorf("sent, lost, slow: %v, want %v", got, c.want)
			}
		})
	}
	t.Run("pings of nothing and of forever", func(t *testing.T) {
		var m timings
		fndplaceHostileAdd(&m, 1, 200, 0, true)
		fndplaceHostileAdd(&m, 1, 7, 59.99, true)
		fndplaceHostileAdd(&m, 1, 5, 60, true)
		fndplaceHostileAdd(&m, 1, 3, math.Inf(1), true)
		fndplaceHostileAdd(&m, 1, 2, math.Inf(1), false)
		if got, want := m.tally(), (tally{1: {217, 2, 8}}); got != want {
			t.Errorf("%v, want %v", got, want)
		}
	})
	t.Run("the typical ping doesn't reorder what it reads", func(t *testing.T) {
		v := []float64{math.MaxFloat64, 3, 0, 2, 9, 1, 7, 8}
		was := slices.Clone(v)
		if got := typically(v); got != 2 || !slices.Equal(v, was) {
			t.Errorf("typically(%v) = %v and left %v, want 2", was, got, v)
		}
	})
	t.Run("the internet's pings are only the services'", func(t *testing.T) {
		var m timings
		for i := range m.sent {
			m.add(i, float64(i), true)
		}
		if got := m.public(); !slices.Equal(got, []float64{2, 3, 4, 5, 6, 7}) {
			t.Errorf("%v, want [2 3 4 5 6 7]", got)
		}
	})
}

// A public service with troubles of its own says nothing about this connection.
func TestHostileServicesfndplace(t *testing.T) {
	type service struct{ sent, lost, slow int }
	for _, c := range []struct {
		name     string
		services [3]service
		want     [3]int
	}{
		{"one is slow all by itself", [3]service{{600, 0, 90}, {500, 1, 2}, {400, 2, 1}}, [3]int{900, 3, 3}},
		{"one loses pings and another is slow", [3]service{{600, 90, 0}, {500, 0, 90}, {400, 2, 1}}, [3]int{400, 2, 1}},
		{"two lose as many", [3]service{{600, 30, 0}, {600, 30, 0}, {600, 0, 0}}, [3]int{1800, 60, 0}},
		{"worse than the others, but not by far", [3]service{{600, 36, 0}, {600, 12, 0}, {600, 12, 0}}, [3]int{1800, 60, 0}},
		{"worse than the others by far", [3]service{{600, 48, 0}, {600, 12, 0}, {600, 12, 0}}, [3]int{1200, 24, 0}},
	} {
		t.Run(c.name, func(t *testing.T) {
			var m timings
			for i, s := range c.services {
				fndplaceHostileAdd(&m, 2+i, s.lost, 0, false)
				fndplaceHostileAdd(&m, 2+i, s.slow, 500, true)
				fndplaceHostileAdd(&m, 2+i, s.sent-s.lost-s.slow, 20, true)
			}
			if got := m.tally()[2]; got != c.want {
				t.Errorf("%v: %v, want %v", c.services, got, c.want)
			}
		})
	}
}

// fndplaceHostileNet blocks pings to all public services but the last.
type fndplaceHostileNet struct{ *fakeNet }

func (f fndplaceHostileNet) public(i int, second bool) (time.Duration, bool) {
	if i < 2 && !second {
		return f.answer(false, 0)
	}
	return f.fakeNet.public(i, second)
}

func TestHostileTwoServicesBlockedfndplace(t *testing.T) {
	var n notes
	synctest.Test(t, func(t *testing.T) {
		f := fndplaceHostileNet{&fakeNet{start: time.Now()}}
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Hour-time.Second) // no round starts a fourth
		defer cancel()
		newWatcher(f, &n, false).run(ctx)
		time.Sleep(2 * slowWait)
	})
	hours := n.hours[1:] // in the first, it is still finding out who answers
	fndplaceHostileSame(t, troubles(hours, hours), fndplaceHostileNone(len(hours)))
}

func fndplaceHostileRandom(r *rand.Rand) (t tally) {
	for i := range t {
		sent := 2 * r.IntN(1000)
		lost := r.IntN(sent/(1+r.IntN(40)) + 1)
		t[i] = [3]int{sent, lost, r.IntN((sent-lost)/(1+r.IntN(10)) + 1)}
	}
	return t
}

func TestHostileInvariantsfndplace(t *testing.T) {
	line := regexp.MustCompile(`^In (none|\d+) of (\d+) hours? [^:]*?(?:\.|: (.*)\.)$`)
	t.Run("any numbers at all give counts that add up", func(t *testing.T) {
		r := rand.New(rand.NewPCG(1, 1))
		odd := []int{0, 1, -1, 2, 299, 300, 1800, -1800, math.MaxInt, math.MinInt, math.MaxInt32}
		for range 3000 {
			hours := make([]hour, 1+r.IntN(5))
			measured := 0
			for i := range hours {
				for a := range 3 {
					for b := range 3 {
						hours[i].Steps[a][b] = odd[r.IntN(len(odd))]
					}
				}
				if hours[i].Steps[2][0] >= 300 {
					measured++
				}
			}
			got := troubles(hours, hours)
			if measured == 0 {
				if got != nil {
					t.Fatalf("%v: %q, want nothing", hours, got)
				}
				continue
			}
			if len(got) < 2 {
				t.Fatalf("%v: %q, want a line on loss and one on lag", hours, got)
			}
			for _, l := range got[:2] {
				m := line.FindStringSubmatch(l)
				if m == nil || m[2] != strconv.Itoa(measured) {
					t.Fatalf("%v: %q, want %d hours", hours, l, measured)
				}
				sum := 0
				for part := range strings.SplitSeq(m[3], ", ") {
					n, _, _ := strings.Cut(part, " ")
					c, _ := strconv.Atoi(n)
					sum += c
				}
				if n, _ := strconv.Atoi(m[1]); n != sum || n > measured {
					t.Fatalf("%v: %q: the places add up to %d", hours, l, sum)
				}
			}
		}
	})
	t.Run("the order of the hours doesn't matter", func(t *testing.T) {
		r := rand.New(rand.NewPCG(2, 2))
		for range 1000 {
			var ts []tally
			for range 2 + r.IntN(8) {
				ts = append(ts, fndplaceHostileRandom(r))
			}
			hours := fndplaceHostileHours(ts...)
			want := troubles(hours, hours)
			slices.Reverse(hours)
			if got := troubles(hours, hours); !slices.Equal(got, want) {
				t.Fatalf("%v: %q, but backwards %q", ts, want, got)
			}
		}
	})
	t.Run("nothing is blamed on a step without evidence", func(t *testing.T) {
		r := rand.New(rand.NewPCG(3, 3))
		allowed := map[[2]bool][]place{
			{false, false}: {nowhere},
			{true, false}:  {inHome, afterHome, nowhere},
			{false, true}:  {homeLine, farther, nowhere},
			{true, true}:   {inHome, onTheLine, farther, nowhere},
		}
		seen := map[place]int{}
		for judge, places := range allowed {
			for range 3000 {
				a, b, all := r.Float64(), r.Float64(), 0.01+r.Float64()
				got := locate(a, b, all, judge)
				if seen[got]++; !slices.Contains(places, got) {
					t.Fatalf("locate(%v, %v, %v, %v) is %q, want one of %q", a, b, all, judge, got, places)
				}
			}
		}
		if len(seen) != len(placeNames) {
			t.Errorf("only %v came up", seen)
		}
	})
	t.Run("ten times the pings, the same place", func(t *testing.T) {
		r := rand.New(rand.NewPCG(4, 4))
		for range 5000 {
			one := fndplaceHostileRandom(r)
			one[2][0] += 300 // enough to be judged
			ten := one
			for i := range ten {
				for j := range ten[i] {
					ten[i][j] *= 10
				}
			}
			for _, k := range []kind{loss, lag} {
				a, b := one.where(k, judges([]tally{one}, k)), ten.where(k, judges([]tally{ten}, k))
				if a != b {
					t.Fatalf("kind %d: %v is %q, but ten times that is %q", k, one, a, b)
				}
			}
		}
	})
	t.Run("every ping is counted once, and at least one service counts", func(t *testing.T) {
		r := rand.New(rand.NewPCG(5, 5))
		for round := range 300 {
			var m timings
			var sent, lost [5]int
			for i := range sent {
				drop, spike := r.Float64()*r.Float64(), r.Float64()*r.Float64()
				for range 1 + r.IntN(200) {
					ok := r.Float64() >= drop
					rtt := r.Float64() * 20
					if r.Float64() < spike {
						rtt += 1000
					}
					m.add(i, rtt, ok)
					sent[i]++
					if !ok {
						lost[i]++
					}
				}
			}
			got := m.tally()
			for i := range 2 {
				if got[i][0] != sent[i] || got[i][1] != lost[i] || got[i][2] < 0 || got[i][1]+got[i][2] > got[i][0] {
					t.Fatalf("round %d, step %d: %v, but %d sent and %d lost", round, i, got[i], sent[i], lost[i])
				}
			}
			whole := false // the total is that of some of the services, each of them whole
			for some := 1; some < 8; some++ {
				s, l := 0, 0
				for i := range 3 {
					if some>>i&1 == 1 {
						s, l = s+sent[2+i], l+lost[2+i]
					}
				}
				whole = whole || got[2][0] == s && got[2][1] == l
			}
			if !whole || got[2][1]+got[2][2] > got[2][0] {
				t.Fatalf("round %d: the internet is %v, from services with %v sent and %v lost", round, got[2], sent[2:], lost[2:])
			}
		}
	})
}
