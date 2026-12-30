package main

import (
	"context"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// What an hour adds to each step's usual ping, in ms: router, provider, three services.
type fndplaceSequenceExtra [5]float64

var (
	fndplaceSequenceUsual = fndplaceSequenceExtra{3, 8, 15, 25, 35}
	fndplaceSequenceSent  = [5]int{1800, 1800, 600, 600, 600}
	fndplaceSequenceLine  = fndplaceSequenceExtra{0, 100, 100, 100, 100}
)

// fndplaceSequencePings adds n answered pings to one step.
func fndplaceSequencePings(m *timings, step, n int, rtt float64) {
	for range n {
		m.add(step, rtt, true)
	}
}

// fndplaceSequenceHour adds a whole hour without loss.
func fndplaceSequenceHour(m *timings, extra fndplaceSequenceExtra) {
	for i, n := range fndplaceSequenceSent {
		fndplaceSequencePings(m, i, n, fndplaceSequenceUsual[i]+extra[i])
	}
}

func fndplaceSequenceSame[T comparable](t *testing.T, what string, got, want T) {
	t.Helper()
	if got != want {
		t.Errorf("%s:\n got %v\nwant %v", what, got, want)
	}
}

func TestSequenceTimingsfndplaceSequence(t *testing.T) {
	calm := tally{{1800, 0, 0}, {1800, 0, 0}, {1800, 0, 0}}
	line := tally{{1800, 0, 0}, {1800, 0, 1800}, {1800, 0, 1800}}
	for _, c := range []struct {
		name string
		do   func(m *timings)
		want tally // of the hour under way at the end
	}{
		{"nothing sent yet", func(m *timings) {}, tally{}},
		{"a new hour starts empty", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
			m.add(0, 0, false)
			m.next()
		}, tally{}},
		{"lag all hour, after a calm one", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
			m.next()
			fndplaceSequenceHour(m, fndplaceSequenceLine)
		}, line},
		{"slow from the very first hour is this connection's usual", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceLine)
		}, calm},
		{"an hour ended twice teaches nothing the second time", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{60, 60, 60, 60, 60})
			m.next()
			m.next()
			fndplaceSequenceHour(m, fndplaceSequenceExtra{60, 60, 60, 60, 60})
		}, calm},
		{"99 pings are too few to learn from", func(m *timings) {
			for i := range fndplaceSequenceSent {
				fndplaceSequencePings(m, i, 99, fndplaceSequenceUsual[i])
			}
			m.next()
			fndplaceSequenceHour(m, fndplaceSequenceLine)
		}, calm},
		{"100 pings are enough to learn from", func(m *timings) {
			for i := range fndplaceSequenceSent {
				fndplaceSequencePings(m, i, 100, fndplaceSequenceUsual[i])
			}
			m.next()
			fndplaceSequenceHour(m, fndplaceSequenceLine)
		}, line},
		{"a calm hour is remembered through 23 slow ones", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
			m.next()
			for range 23 {
				fndplaceSequenceHour(m, fndplaceSequenceLine)
				m.next()
			}
			fndplaceSequenceHour(m, fndplaceSequenceLine)
		}, line},
		{"after a whole slow day, slow is usual", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
			m.next()
			for range 24 {
				fndplaceSequenceHour(m, fndplaceSequenceLine)
				m.next()
			}
			fndplaceSequenceHour(m, fndplaceSequenceLine)
		}, calm},
		{"hours cut short don't push out what was learned", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
			m.next()
			for range 30 {
				for i := range fndplaceSequenceSent {
					fndplaceSequencePings(m, i, 20, 500)
				}
				m.next()
			}
			fndplaceSequenceHour(m, fndplaceSequenceLine)
		}, line},
		{"60 ms more is slow, a little less isn't", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
			m.next()
			fndplaceSequenceHour(m, fndplaceSequenceExtra{60, 59.99, 60, 60, 60})
		}, tally{{1800, 0, 1800}, {1800, 0, 0}, {1800, 0, 1800}}},
		{"pings lost during lag are lost, not slow", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
			for i := range fndplaceSequenceSent {
				for range 60 {
					m.add(i, 999, false)
				}
			}
		}, tally{{1860, 60, 0}, {1860, 60, 0}, {1980, 180, 0}}},
		{"a service that fails halfway is left out", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
			for range 600 {
				m.add(3, 0, false)
			}
		}, tally{{1800, 0, 0}, {1800, 0, 0}, {1200, 0, 0}}},
		{"and counts again once it has recovered", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
			for range 600 {
				m.add(3, 0, false)
			}
			m.next()
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
		}, calm},
		{"a service that alone gets slow is left out", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
			m.next()
			fndplaceSequenceHour(m, fndplaceSequenceExtra{4: 200})
		}, tally{{1800, 0, 0}, {1800, 0, 0}, {1200, 0, 0}}},
		{"two services that get slow together are not", func(m *timings) {
			fndplaceSequenceHour(m, fndplaceSequenceExtra{})
			m.next()
			fndplaceSequenceHour(m, fndplaceSequenceExtra{2: 200, 4: 200})
		}, tally{{1800, 0, 0}, {1800, 0, 0}, {1800, 0, 1200}}},
	} {
		t.Run(c.name, func(t *testing.T) {
			var m timings
			c.do(&m)
			fndplaceSequenceSame(t, c.name, m.tally(), c.want)
			// The hour under way is saved every minute: looking must change nothing.
			fndplaceSequenceSame(t, c.name+", asked again", m.tally(), c.want)
		})
	}

	t.Run("it doesn't matter when in the hour it was slow", func(t *testing.T) {
		want := tally{{1800, 0, 0}, {1800, 0, 0}, {1800, 0, 540}}
		for _, first := range []bool{true, false} {
			var m timings
			for i, n := range fndplaceSequenceSent {
				for j := range n {
					rtt := fndplaceSequenceUsual[i]
					if i >= 2 && (first && j < 180 || !first && j >= n-180) {
						rtt += 300
					}
					m.add(i, rtt, true)
				}
			}
			fndplaceSequenceSame(t, map[bool]string{true: "slow at first", false: "slow at last"}[first], m.tally(), want)
		}
	})

	t.Run("summing up leaves the pings in order", func(t *testing.T) {
		var m timings
		for _, v := range []float64{90, 10, 50, 30} {
			m.add(2, v, true)
			m.add(4, v+1, true)
		}
		all := m.public()
		want := []float64{90, 10, 50, 30, 91, 11, 51, 31}
		if !slices.Equal(all, want) {
			t.Errorf("public pings: %v, want %v", all, want)
		}
		slices.Sort(all) // a caller's copy
		m.tally()
		if got := typically(m.pings[2]); got != 30 {
			t.Errorf("typical of 90, 10, 50, 30 is %v, want 30: one of four is faster", got)
		}
		if got := m.public(); !slices.Equal(got, want) {
			t.Errorf("public pings afterwards: %v, want %v", got, want)
		}
	})
}

func TestSequencePlacesfndplaceSequence(t *testing.T) {
	calm := tally{{1800, 0, 0}, {1800, 0, 0}, {1800, 0, 0}}
	home := tally{{1800, 54, 0}, {1800, 54, 0}, {1800, 54, 0}}
	line := tally{{1800, 0, 0}, {1800, 54, 0}, {1800, 54, 0}}
	deaf := tally{{1800, 900, 0}, {1800, 0, 0}, {1800, 0, 0}} // only the router's own doing
	for _, c := range []struct {
		name  string
		k     kind
		hours []tally
		want  []place
	}{
		{"a router that stops answering halfway can't be judged before either", loss,
			[]tally{calm, home, deaf, line}, []place{fine, homeLine, fine, homeLine}},
		{"a router too busy in one hour is still judged in the next", loss,
			[]tally{{{1800, 400, 0}, {1800, 54, 0}, {1800, 54, 0}}, home, line}, []place{homeLine, inHome, onTheLine}},
		{"a provider too busy in one hour is still judged in the next", loss,
			[]tally{{{1800, 0, 0}, {1800, 400, 0}, {1800, 54, 0}}, line}, []place{afterHome, onTheLine}},
		{"299 calm pings say nothing about the router", loss,
			[]tally{{{299, 299, 0}, {299, 0, 0}, {299, 0, 0}}, home}, []place{fine, inHome}},
		{"300 do", loss,
			[]tally{{{300, 300, 0}, {300, 0, 0}, {300, 0, 0}}, home}, []place{fine, homeLine}},
		{"an hour that is only just not bad is no calm one", loss,
			[]tally{{{1800, 900, 0}, {1800, 0, 0}, {1800, 9, 0}}, home}, []place{fine, inHome}},
		{"the provider was found after half the hour", loss,
			[]tally{{{1800, 0, 0}, {900, 27, 0}, {1800, 54, 0}}}, []place{onTheLine}},
		{"the provider was found later than that", loss,
			[]tally{{{1800, 0, 0}, {899, 27, 0}, {1800, 54, 0}}}, []place{afterHome}},
		{"the router went silent for most of the hour", lag,
			[]tally{{{1800, 1790, 0}, {1800, 0, 360}, {1800, 0, 360}}, {{1800, 0, 0}, {1800, 0, 360}, {1800, 0, 360}}}, []place{onTheLine, onTheLine}},
		{"a router that loses its own pings can still show lag", lag,
			[]tally{deaf, {{1800, 900, 180}, {1800, 0, 360}, {1800, 0, 360}}}, []place{fine, inHome}},
	} {
		t.Run(c.name, func(t *testing.T) {
			before := slices.Clone(c.hours)
			place1 := func(hours []tally) (got []place) {
				judge := judges(hours, c.k)
				for _, h := range hours {
					got = append(got, h.where(c.k, judge))
				}
				return got
			}
			if got := place1(c.hours); !slices.Equal(got, c.want) {
				t.Errorf("%v: %q, want %q", c.hours, got, c.want)
			}
			if !slices.Equal(c.hours, before) {
				t.Errorf("placing changed the hours to %v, from %v", c.hours, before)
			}
			// A clock set back can list the hours in another order.
			slices.Reverse(before)
			got := place1(before)
			slices.Reverse(got)
			if !slices.Equal(got, c.want) {
				t.Errorf("backwards: %q, want %q", got, c.want)
			}
		})
	}
}

func TestSequenceTroublesfndplaceSequence(t *testing.T) {
	calm := hour{Steps: tally{{1800, 0, 0}, {1800, 0, 0}, {1800, 0, 0}}}
	at := func(k kind, router, provider, all int) hour {
		h := calm
		h.Steps[0][k], h.Steps[1][k], h.Steps[2][k] = router, provider, all
		return h
	}
	const (
		noLoss = "In none of %d hours 1%% or more of pings got lost."
		noLag  = "In none of %d hours 5%% or more of pings took 60 ms longer than usual."
		own    = "Slow pings on the line often come from big downloads or uploads at home, not from the provider."
	)
	none := func(s string, n string) string {
		return strings.Replace(strings.ReplaceAll(strings.Replace(s, "%d", n, 1), "%%", "%"), "of 1 hours", "of 1 hour", 1)
	}
	old, short := hour{Rounds: 1800}, hour{Steps: tally{{299, 99, 0}, {299, 99, 0}, {299, 99, 0}}}
	for _, c := range []struct {
		name  string
		hours []hour
		want  []string
	}{
		{"only hours cut short", []hour{short, short}, nil},
		{"updated halfway, with hours cut short", []hour{old, old, short, at(loss, 0, 54, 54), calm, short}, []string{
			"In 1 of 2 hours 1% or more of pings got lost: 1 on the line to your provider.", none(noLag, "2")}},
		{"trouble that moved is told in the order of the way", []hour{
			at(loss, 0, 0, 54), at(loss, 27, 54, 54), at(loss, 0, 54, 54), at(loss, 0, 0, 54), at(loss, 54, 54, 54), calm}, []string{
			"In 5 of 6 hours 1% or more of pings got lost: 1 at home, 1 on the line to your provider, 2 in the provider's network or beyond, 1 unclear where.",
			none(noLag, "6")}},
		{"loss on the line, then lag beyond: no word about downloads", []hour{at(loss, 0, 54, 54), at(lag, 0, 0, 360)}, []string{
			"In 1 of 2 hours 1% or more of pings got lost: 1 on the line to your provider.",
			"In 1 of 2 hours 5% or more of pings took 60 ms longer than usual: 1 in the provider's network or beyond."}},
		{"lag while the provider can't be seen", []hour{calm, {Steps: tally{{1800, 0, 0}, {}, {1800, 0, 360}}}}, []string{
			none(noLoss, "2"),
			"In 1 of 2 hours 5% or more of pings took 60 ms longer than usual: 1 after your router.", own}},
		{"lag while the router is slow by itself", []hour{at(lag, 900, 0, 0), at(lag, 360, 360, 360)}, []string{
			none(noLoss, "2"),
			"In 1 of 2 hours 5% or more of pings took 60 ms longer than usual: 1 at home or on the line.", own}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := troubles(c.hours, c.hours); !slices.Equal(got, c.want) {
				t.Errorf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(c.want, "\n"))
			}
		})
	}

	t.Run("several at once on the same hours", func(t *testing.T) {
		hours := []hour{at(loss, 0, 54, 54), calm, at(lag, 360, 360, 360)}
		want := []string{
			"In 1 of 3 hours 1% or more of pings got lost: 1 on the line to your provider.",
			"In 1 of 3 hours 5% or more of pings took 60 ms longer than usual: 1 at home."}
		var wg sync.WaitGroup
		for n := range 4 {
			wg.Go(func() {
				if got := troubles(hours, hours); !slices.Equal(got, want) {
					t.Errorf("reader %d: %q, want %q", n, got, want)
				}
			})
		}
		wg.Wait()
	})

	t.Run("an hour interrupted by a power cut is placed as one", func(t *testing.T) {
		now := time.Date(2026, 3, 29, 1, 30, 0, 0, time.UTC)
		part := hour{At: ms(now.Truncate(time.Hour).UnixMilli()), Rounds: 200, Steps: tally{{200, 0, 0}, {200, 6, 0}, {200, 6, 0}}}
		dir := t.TempDir()
		s, unlock, err := openStore(dir, func(string) {})
		if err != nil {
			t.Fatal(err)
		}
		s.pruned = now
		s.now(part, nil) // and then the power went
		unlock()
		one, err := load(dir, now)
		if err != nil {
			t.Fatal(err)
		}
		if got := troubles(one.Hours, one.Hours); got != nil {
			t.Errorf("200 pings: %q, want nothing", got)
		}
		if err := s.prune(now); err != nil { // starting again
			t.Fatal(err)
		}
		s.append(entry{Hour: &part})
		both, err := load(dir, now)
		if err != nil {
			t.Fatal(err)
		}
		want := []string{"In 1 of 1 hour 1% or more of pings got lost: 1 on the line to your provider.", none(noLag, "1")}
		if got := troubles(both.Hours, both.Hours); !slices.Equal(got, want) {
			t.Errorf("both parts: %q, want %q", got, want)
		}
	})
}

// fndplaceSequenceNet changes some answers of a fakeNet.
type fndplaceSequenceNet struct {
	*fakeNet
	at     netip.Addr            // the router, if not the usual one
	public func(i int) (ok bool) // if it says no, the ping fails at once
}

func (f *fndplaceSequenceNet) network() network {
	n := f.fakeNet.network()
	if f.at.IsValid() {
		n.router = f.at
	}
	return n
}

type fndplaceSequencePublic struct{ *fndplaceSequenceNet }

func (f fndplaceSequencePublic) public(i int, second bool) (time.Duration, bool) {
	if f.fndplaceSequenceNet.public != nil && !second && !f.fndplaceSequenceNet.public(i) {
		return 0, false
	}
	return f.fakeNet.public(i, second)
}

// fndplaceSequenceRun is a watcher driven round by round, on a clock that can be set.
type fndplaceSequenceRun struct {
	t   *testing.T
	net *fndplaceSequenceNet
	n   *notes
	w   *watcher
	set time.Duration // how far the clock was set forward
}

func (r *fndplaceSequenceRun) rounds(n int) {
	for range n {
		r.w.round(r.t.Context(), clock().Add(r.set))
		time.Sleep(every)
	}
}

// sum stops watching and adds up all hours.
func (r *fndplaceSequenceRun) sum() (s tally) {
	r.w.stop(clock().Add(r.set))
	for _, h := range r.n.hours {
		s = join(hour{Steps: s, Rounds: 1}, h).Steps
	}
	return s
}

func TestSequenceWatchingfndplaceSequence(t *testing.T) {
	lagging := func(p [4]float64) func(*fakeNet) [4]float64 {
		return func(*fakeNet) [4]float64 { return p }
	}
	far := lagging([4]float64{0, 0, 200})
	slow := func(r *fndplaceSequenceRun, want int) {
		r.t.Helper()
		s := r.sum()
		fndplaceSequenceSame(r.t, "internet pings sent, lost and slow", s[2], [3]int{1300, 0, want})
	}
	for _, c := range []struct {
		name string
		do   func(r *fndplaceSequenceRun)
	}{
		{"lag after the clock was set back by hours is a new start", func(r *fndplaceSequenceRun) {
			r.rounds(1000)
			r.set, r.net.slow = -3*time.Hour, far
			r.rounds(300)
			slow(r, 0)
		}},
		{"a clock set back by seconds is no new start", func(r *fndplaceSequenceRun) {
			r.rounds(1000)
			r.set, r.net.slow = -5*time.Second, far
			r.rounds(300)
			slow(r, 300)
		}},
		{"a pause of seconds is no new start", func(r *fndplaceSequenceRun) {
			r.rounds(1000)
			time.Sleep(7 * time.Second)
			r.net.slow = far
			r.rounds(300)
			slow(r, 300)
		}},
		{"another router is a new start", func(r *fndplaceSequenceRun) {
			r.rounds(1000)
			r.net.at, r.net.slow = netip.MustParseAddr("10.0.0.1"), far
			r.rounds(300)
			slow(r, 0)
			if len(r.n.hours) != 2 || r.n.hours[0].Steps[2][0] != 1000 || r.n.hours[1].Steps[2][0] != 300 {
				r.t.Errorf("pings on two networks were mixed: %+v", r.n.hours)
			}
		}},
		{"lag across the turn of the hour counts in both", func(r *fndplaceSequenceRun) {
			next := clock().Truncate(time.Hour).Add(time.Hour)
			for clock().Before(next.Add(-10 * time.Minute)) {
				r.rounds(1)
			}
			r.net.slow = lagging([4]float64{0, 100})
			var before, after int
			for clock().Before(next.Add(10 * time.Minute)) {
				if clock().Before(next) {
					before++
				} else {
					after++
				}
				r.rounds(1)
			}
			r.net.slow = nil
			r.rounds(600)
			r.sum()
			if len(r.n.hours) != 2 {
				r.t.Fatalf("%d hours, want 2: %+v", len(r.n.hours), r.n.hours)
			}
			for i, want := range []int{before, after} {
				if got := r.n.hours[i].Steps; got[0][2] != 0 || got[1][2] != want || got[2][2] != want {
					r.t.Errorf("hour %d: %v, want %d slow to the provider and the internet, none to the router", i, got, want)
				}
			}
		}},
		{"an outage is neither loss nor lag", func(r *fndplaceSequenceRun) {
			r.rounds(600)
			from := time.Since(r.net.start)
			r.net.cuts = []cut{{"beyond", from, from + 5*time.Minute}}
			r.rounds(600)
			s := r.sum()
			if len(r.n.outages) != 1 {
				r.t.Errorf("outages: %+v, want one", r.n.outages)
			}
			for i, step := range s {
				if step[0] < 600 || step[1] != 0 || step[2] != 0 {
					r.t.Errorf("step %d: %v sent, lost and slow, want none lost or slow", i, step)
				}
			}
		}},
		{"stopped while asking a second time", func(r *fndplaceSequenceRun) {
			r.rounds(400)
			r.net.public = func(int) bool { return false }
			ctx, cancel := context.WithTimeout(r.t.Context(), 500*time.Millisecond)
			defer cancel()
			r.w.round(ctx, clock())
			fndplaceSequenceSame(r.t, "internet pings", r.sum()[2], [3]int{400, 0, 0})
		}},
		{"stopped twice", func(r *fndplaceSequenceRun) {
			r.rounds(400)
			r.w.stop(clock())
			fndplaceSequenceSame(r.t, "internet pings", r.sum()[2], [3]int{400, 0, 0})
			fndplaceSequenceSame(r.t, "hours", len(r.n.hours), 1)
		}},
		{"two services stop answering pings", func(r *fndplaceSequenceRun) {
			r.net.public = func(i int) bool { return i == 0 }
			for range 3 {
				r.rounds(1800)
			}
			r.sum()
			var lost int
			for _, h := range r.n.hours {
				lost += h.Lost
			}
			fndplaceSequenceSame(r.t, "lost, as the report counts it", lost, 0)
			if got := troubles(r.n.hours, r.n.hours); len(got) != 2 || !strings.HasPrefix(got[0], "In none of ") || !strings.HasSuffix(got[0], " hours 1% or more of pings got lost.") {
				r.t.Errorf("%q, want no hours with loss", got)
			}
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				net := &fndplaceSequenceNet{fakeNet: &fakeNet{start: time.Now()}}
				n := &notes{}
				r := &fndplaceSequenceRun{t: t, net: net, n: n, w: newWatcher(fndplaceSequencePublic{net}, n, false)}
				r.w.woke, r.w.lastRun = clock(), clock()
				defer time.Sleep(2 * slowWait) // lookups under way finish by themselves
				c.do(r)
			})
		})
	}
}
