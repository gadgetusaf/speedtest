package main

import (
	"slices"
	"strings"
	"testing"
)

var fndplaceRulesBoth = [2]bool{true, true}

func TestRulesShareOf_fndplace(t *testing.T) {
	for _, c := range []struct {
		name string
		step [3]int
		k    kind
		want float64
	}{
		{"loss is a share of all sent", [3]int{200, 100, 25}, loss, 0.5},
		{"lag is a share of those that came back", [3]int{200, 100, 25}, lag, 0.25},
	} {
		t.Run(c.name, func(t *testing.T) {
			for step := range 3 {
				var h tally
				h[step] = c.step
				if got := h.share(step, c.k); got != c.want {
					t.Errorf("step %d, %v: %v, want %v", step, c.step, got, c.want)
				}
			}
		})
	}
}

func TestRulesWhere_fndplace(t *testing.T) {
	for _, c := range []struct {
		name string
		h    tally
		k    kind
		want place
	}{
		{"loss just under 1%", tally{{1800, 17, 0}, {1800, 17, 0}, {1800, 17, 0}}, loss, fine},
		{"loss of exactly 1%", tally{{1800, 18, 0}, {1800, 18, 0}, {1800, 18, 0}}, loss, inHome},
		{"lag just under 5%", tally{{1800, 0, 89}, {1800, 0, 89}, {1800, 0, 89}}, lag, fine},
		{"lag of exactly 5%", tally{{1800, 0, 90}, {1800, 0, 90}, {1800, 0, 90}}, lag, inHome},
		{"299 pings are too few", tally{{299, 60, 0}, {299, 60, 0}, {299, 60, 0}}, loss, fine},
		{"300 pings are enough", tally{{300, 60, 0}, {300, 60, 0}, {300, 60, 0}}, loss, inHome},
		{"provider asked half as often", tally{{1000, 0, 0}, {500, 50, 0}, {1000, 100, 0}}, loss, onTheLine},
		{"provider asked less than that", tally{{1000, 0, 0}, {499, 50, 0}, {1000, 100, 0}}, loss, afterHome},
		// All lose 10%, so up to 1.5 times that and 1% more is believed.
		{"router loses 15.9% of 10%", tally{{1000, 159, 0}, {1000, 100, 0}, {1000, 100, 0}}, loss, inHome},
		{"router loses 16.1% of 10%", tally{{1000, 161, 0}, {1000, 100, 0}, {1000, 100, 0}}, loss, homeLine},
		// For lag it is 5% more.
		{"provider lags 19.9% of 10%", tally{{1000, 0, 0}, {1000, 0, 199}, {1000, 0, 100}}, lag, onTheLine},
		{"provider lags 20.1% of 10%", tally{{1000, 0, 0}, {1000, 0, 201}, {1000, 0, 100}}, lag, afterHome},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := c.h.where(c.k, fndplaceRulesBoth); got != c.want {
				t.Errorf("%v, kind %d: %q, want %q", c.h, c.k, got, c.want)
			}
		})
	}
}

// A step that never answers has no slow answers either. That is no proof that it is fast.
func TestRulesSilentStepsAndLag_fndplace(t *testing.T) {
	for _, c := range []struct {
		name string
		h    tally
		want place
	}{
		{"router", tally{{1800, 1800, 0}, {1800, 0, 400}, {1800, 0, 410}}, homeLine},
		{"provider", tally{{1800, 0, 0}, {1800, 1800, 0}, {1800, 0, 410}}, afterHome},
	} {
		t.Run(c.name, func(t *testing.T) {
			calm := tally{c.h[0], c.h[1], {1800, 0, 0}}
			calm[0][2], calm[1][2] = 0, 0
			if got := c.h.where(lag, judges([]tally{calm, c.h}, lag)); got != c.want {
				t.Errorf("%v: %q, want %q", c.h, got, c.want)
			}
		})
	}
}

// Exactly two thirds are enough, also when the shares can't be written exactly.
func TestRulesExactlyTwoThirds_fndplace(t *testing.T) {
	for _, c := range []struct {
		h    tally
		want place
	}{
		{tally{{1800, 18, 0}, {1800, 54, 0}, {1800, 54, 0}}, onTheLine},
		{tally{{1800, 0, 0}, {1800, 18, 0}, {1800, 54, 0}}, farther},
	} {
		t.Run("36 of 54 lost, "+string(c.want), func(t *testing.T) {
			if got := c.h.where(loss, fndplaceRulesBoth); got != c.want {
				t.Errorf("%v: %q, want %q", c.h, got, c.want)
			}
		})
	}
}

func TestRulesJudges_fndplace(t *testing.T) {
	for _, c := range []struct {
		name  string
		hours []tally
		k     kind
		want  [2]bool
	}{
		{"nothing known against them", nil, loss, [2]bool{true, true}},
		{"loss around half a percent", []tally{{{1000, 4, 0}, {1000, 5, 0}, {1000, 0, 0}}}, loss, [2]bool{true, false}},
		{"lag around two and a half percent", []tally{{{1000, 0, 25}, {1000, 0, 24}, {1000, 0, 0}}}, lag, [2]bool{false, true}},
		{"only what the internet doesn't have too", []tally{{{1000, 8, 0}, {1000, 10, 0}, {1000, 4, 0}}}, loss, [2]bool{true, false}},
		{"an hour with half a percent lost isn't calm", []tally{{{1000, 200, 0}, {1000, 200, 0}, {1000, 5, 0}}}, loss, [2]bool{true, true}},
		{"a calm hour needs 300 pings", []tally{
			{{299, 200, 0}, {299, 200, 0}, {299, 0, 0}},
			{{300, 200, 0}, {300, 0, 0}, {300, 0, 0}},
		}, loss, [2]bool{false, true}},
		{"calm hours count together", []tally{
			{{1000, 8, 0}, {1000, 8, 0}, {1000, 0, 0}},
			{{1000, 0, 0}, {1000, 4, 0}, {1000, 0, 0}},
		}, loss, [2]bool{true, false}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := judges(c.hours, c.k); got != c.want {
				t.Errorf("%v, kind %d: %v, want %v", c.hours, c.k, got, c.want)
			}
		})
	}
}

// Of 90, two thirds are 60.
func TestRulesTwoThirds_fndplace(t *testing.T) {
	type in struct {
		router, provider float64
		judge            [2]bool
	}
	noRouter, noProvider := [2]bool{false, true}, [2]bool{true, false}
	for _, c := range []struct {
		name        string
		enough      in
		want        place
		justTooFew  in
		wantInstead place
	}{
		{"at home", in{60, 90, fndplaceRulesBoth}, inHome, in{59, 90, fndplaceRulesBoth}, nowhere},
		{"on the line", in{30, 90, fndplaceRulesBoth}, onTheLine, in{31, 90, fndplaceRulesBoth}, nowhere},
		{"beyond", in{0, 30, fndplaceRulesBoth}, farther, in{0, 31, fndplaceRulesBoth}, nowhere},
		{"after the router", in{30, 0, noProvider}, afterHome, in{31, 0, noProvider}, nowhere},
		{"at home or on the line", in{0, 60, noRouter}, homeLine, in{0, 59, noRouter}, nowhere},
		// What got past a step can't have been held up there.
		{"router worse than the provider", in{90, 30, fndplaceRulesBoth}, farther, in{90, 31, fndplaceRulesBoth}, nowhere},
		{"provider worse than the whole way", in{30, 200, fndplaceRulesBoth}, onTheLine, in{31, 200, fndplaceRulesBoth}, nowhere},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := locate(c.enough.router, c.enough.provider, 90, c.enough.judge); got != c.want {
				t.Errorf("%+v of 90: %q, want %q", c.enough, got, c.want)
			}
			if got := locate(c.justTooFew.router, c.justTooFew.provider, 90, c.justTooFew.judge); got != c.wantInstead {
				t.Errorf("%+v of 90: %q, want %q", c.justTooFew, got, c.wantInstead)
			}
		})
	}
}

func TestRulesTroubles_fndplace(t *testing.T) {
	const (
		noLoss = "In none of 2 hours 1% or more of pings got lost."
		noLag  = "In none of 2 hours 5% or more of pings took 60 ms longer than usual."
		remark = "Slow pings on the line often come from big downloads or uploads at home, not from the provider."
	)
	calm := tally{{1000, 0, 0}, {1000, 0, 0}, {1000, 0, 0}}
	slow := func(where string) string {
		return "In 1 of 2 hours 5% or more of pings took 60 ms longer than usual: 1 " + where + "."
	}
	for _, c := range []struct {
		name  string
		hours []tally
		want  []string
	}{
		{"every place, from near to far", []tally{
			{{0, 0, 0}, {0, 0, 0}, {1000, 60, 0}},
			{{1000, 0, 0}, {1000, 0, 0}, {1000, 60, 0}},
			{{0, 0, 0}, {1000, 60, 0}, {1000, 60, 0}},
			{{1000, 0, 0}, {0, 0, 0}, {1000, 60, 0}},
			{{1000, 0, 0}, {1000, 60, 0}, {1000, 60, 0}},
			{{1000, 60, 0}, {1000, 60, 0}, {1000, 60, 0}},
			{{1000, 60, 0}, {1000, 60, 0}, {1000, 60, 0}},
		}, []string{
			"In 7 of 7 hours 1% or more of pings got lost: 2 at home, 1 on the line to your provider, 1 after your router, " +
				"1 at home or on the line, 1 in the provider's network or beyond, 1 unclear where.",
			"In none of 7 hours 5% or more of pings took 60 ms longer than usual.",
		}},
		{"short hours aren't among those counted", []tally{
			{{299, 90, 0}, {299, 90, 0}, {299, 90, 0}}, {{300, 0, 0}, {300, 0, 0}, {300, 0, 0}}, calm,
		}, []string{noLoss, noLag}},
		{"loss on the line isn't this home's doing", []tally{calm, {{1000, 0, 0}, {1000, 60, 0}, {1000, 60, 0}}},
			[]string{"In 1 of 2 hours 1% or more of pings got lost: 1 on the line to your provider.", noLag}},
		{"lag at home and beyond has no remark", []tally{
			{{1000, 0, 90}, {1000, 0, 90}, {1000, 0, 90}}, {{1000, 0, 0}, {1000, 0, 0}, {1000, 0, 90}},
		}, []string{noLoss, "In 2 of 2 hours 5% or more of pings took 60 ms longer than usual: 1 at home, 1 in the provider's network or beyond."}},
		{"lag after the router may be own", []tally{calm, {{1000, 0, 0}, {0, 0, 0}, {1000, 0, 90}}},
			[]string{noLoss, slow("after your router"), remark}},
		{"lag at home or on the line may be own", []tally{calm, {{0, 0, 0}, {1000, 0, 90}, {1000, 0, 90}}},
			[]string{noLoss, slow("at home or on the line"), remark}},
	} {
		t.Run(c.name, func(t *testing.T) {
			var hours []hour
			for _, h := range c.hours {
				hours = append(hours, hour{Steps: h})
			}
			if got := troubles(hours, hours); !slices.Equal(got, c.want) {
				t.Errorf("%v:\n%s\nwant\n%s", c.hours, strings.Join(got, "\n"), strings.Join(c.want, "\n"))
			}
		})
	}
}

func TestRulesTypically_fndplace(t *testing.T) {
	for _, c := range []struct {
		v    []float64
		want float64
	}{
		{nil, 0},
		{[]float64{40, 10, 30, 20}, 20},
		{[]float64{70, 60, 50, 40, 30, 20, 10}, 20},
	} {
		if got := typically(c.v); got != c.want {
			t.Errorf("%v: %v, want %v", c.v, got, c.want)
		}
	}
}

// fndplaceRulesFill adds n answered pings of rtt ms, and some that got lost.
func fndplaceRulesFill(m *timings, i, n int, rtt float64, lost int) {
	for range n {
		m.add(i, rtt, true)
	}
	for range lost {
		m.add(i, 0, false)
	}
}

func TestRulesTally_fndplace(t *testing.T) {
	type pings struct {
		i, n int
		rtt  float64
		lost int
	}
	for _, c := range []struct {
		name string
		past []pings // an hour before
		now  []pings
		want tally
	}{
		{"slow from 60 ms above usual", nil,
			[]pings{{0, 100, 10, 0}, {0, 3, 69.99, 0}, {0, 2, 70, 0}, {1, 100, 20, 0}, {1, 4, 80, 5}},
			tally{{105, 0, 2}, {109, 5, 4}, {}}},
		{"an hour slow throughout, after a fast one", []pings{{0, 100, 10, 0}},
			[]pings{{0, 100, 70, 0}}, tally{{100, 0, 100}, {}, {}}},
		{"faster than the hour before", []pings{{0, 100, 100, 0}},
			[]pings{{0, 100, 10, 0}, {0, 5, 75, 0}}, tally{{105, 0, 5}, {}, {}}},
		{"a distant service isn't slow", nil,
			[]pings{{2, 100, 10, 0}, {3, 100, 10, 0}, {4, 100, 200, 0}}, tally{{}, {}, {300, 0, 0}}},
		// The others lose 1% and 2%, so one may lose up to 7%.
		{"a service that loses a bit more than others", nil,
			[]pings{{2, 99, 10, 1}, {3, 98, 10, 2}, {4, 94, 10, 6}}, tally{{}, {}, {300, 9, 0}}},
		{"a service that loses far more than both others", nil,
			[]pings{{2, 99, 10, 1}, {3, 98, 10, 2}, {4, 92, 10, 8}}, tally{{}, {}, {200, 3, 0}}},
		{"a service that lags far more than both others", nil,
			[]pings{{2, 82, 10, 0}, {2, 18, 90, 0}, {3, 98, 10, 0}, {3, 2, 90, 0}, {4, 96, 10, 0}, {4, 4, 90, 0}},
			tally{{}, {}, {200, 0, 6}}},
		{"two bad services are no exception", nil,
			[]pings{{2, 50, 10, 50}, {3, 50, 10, 50}, {4, 100, 10, 0}}, tally{{}, {}, {300, 100, 0}}},
	} {
		t.Run(c.name, func(t *testing.T) {
			var m timings
			for _, p := range c.past {
				fndplaceRulesFill(&m, p.i, p.n, p.rtt, p.lost)
			}
			m.next()
			for _, p := range c.now {
				fndplaceRulesFill(&m, p.i, p.n, p.rtt, p.lost)
			}
			if got := m.tally(); got != c.want {
				t.Errorf("%+v after %+v: %v, want %v", c.now, c.past, got, c.want)
			}
		})
	}
}

// An hour needs 100 answers to say what is usual, however many were sent.
func TestRulesHoursTooShortToRemember_fndplace(t *testing.T) {
	for answered, slow := range map[int]int{99: 0, 100: 100} {
		var m timings
		fndplaceRulesFill(&m, 0, answered, 10, 50)
		m.next()
		fndplaceRulesFill(&m, 0, 100, 80, 0)
		if got, want := m.tally(), (tally{{100, 0, slow}, {}, {}}); got != want {
			t.Errorf("after an hour with %d answers: %v, want %v", answered, got, want)
		}
	}
}

func TestRulesUsualIsFromTheLastDay_fndplace(t *testing.T) {
	var m timings
	fndplaceRulesFill(&m, 0, 100, 10, 0)
	m.next()
	for later := 1; later <= 25; later++ {
		fndplaceRulesFill(&m, 0, 100, 80, 0)
		want := 100
		if later > 24 { // the fast hour is more than a day ago
			want = 0
		}
		if got := m.tally()[0][2]; got != want {
			t.Errorf("%d hours after a fast one: %d slow pings, want %d", later, got, want)
		}
		m.next()
	}
}
