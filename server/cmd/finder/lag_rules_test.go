package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

var fndlagRulesRouter = netip.MustParseAddr("192.168.1.1")

// fndlagRulesNet answers by script. Each script gets the number of the 200 ms turn and
// returns the ping in ms, or less than 0 for a lost one.
type fndlagRulesNet struct {
	net                        network
	providerAt                 int
	toRouter, toStep, toPublic func(turn int) float64
	first                      func(try, service int) bool // the pings that pick a public service

	begun  time.Time // when it said that it measures
	out    bytes.Buffer
	prompt time.Duration // when it asked for a speed test

	mu    sync.Mutex
	tries []int
	calls map[string][]int // the turns in which each was asked
}

func (f *fndlagRulesNet) Write(b []byte) (int, error) {
	if strings.HasPrefix(string(b), "Measuring") {
		f.begun = time.Now()
	}
	if strings.HasPrefix(string(b), "Now start") {
		f.prompt = time.Since(f.begun)
	}
	return f.out.Write(b)
}

func (f *fndlagRulesNet) ask(what string, script func(int) float64) (time.Duration, bool) {
	turn := int(time.Since(f.begun) / (200 * time.Millisecond))
	f.mu.Lock()
	if f.calls == nil {
		f.calls = map[string][]int{}
	}
	f.calls[what] = append(f.calls[what], turn)
	f.mu.Unlock()
	ping := script(turn)
	if ping < 0 {
		return 0, false
	}
	rtt := time.Duration(ping * float64(time.Millisecond))
	time.Sleep(rtt)
	return rtt, true
}

func (f *fndlagRulesNet) network() network { return f.net }
func (f *fndlagRulesNet) router(a netip.Addr, second bool) (time.Duration, bool) {
	return f.ask(fmt.Sprintf("router %s %v", a, second), f.toRouter)
}
func (f *fndlagRulesNet) public(i int, second bool) (time.Duration, bool) {
	if f.begun.IsZero() {
		f.tries = append(f.tries, i)
		return time.Millisecond, f.first == nil || f.first(len(f.tries)-1, i)
	}
	return f.ask(fmt.Sprintf("public %d %v", i, second), f.toPublic)
}
func (f *fndlagRulesNet) step(n int) (time.Duration, bool) {
	return f.ask(fmt.Sprintf("step %d", n), f.toStep)
}
func (f *fndlagRulesNet) findProvider(a netip.Addr) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.calls == nil {
		f.calls = map[string][]int{}
	}
	f.calls["find "+a.String()] = append(f.calls["find "+a.String()], 0)
	return f.providerAt
}
func (f *fndlagRulesNet) lookup() bool { panic("lag needs no lookups") }
func (f *fndlagRulesNet) site() bool   { panic("lag needs no site") }

// fndlagRulesRise is a script: `calm` ms, and `extra` more in turns from..to-1.
func fndlagRulesRise(calm, extra float64, from, to int) func(int) float64 {
	return func(turn int) float64 {
		if turn >= from && turn < to {
			return calm + extra
		}
		return calm
	}
}

// fndlagRulesHome slows each step by so much in the first 8 busy seconds, turns 50 to 89.
func fndlagRulesHome(router, provider, internet float64) *fndlagRulesNet {
	return &fndlagRulesNet{
		net: network{router: fndlagRulesRouter}, providerAt: 3,
		toRouter: fndlagRulesRise(30, router, 50, 90),
		toStep:   fndlagRulesRise(40, provider, 50, 90),
		toPublic: fndlagRulesRise(50, internet, 50, 90),
	}
}

func (f *fndlagRulesNet) show(t *testing.T, ctx func(context.Context) context.Context) (err error, took time.Duration) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		c := t.Context()
		if ctx != nil {
			c = ctx(c)
		}
		err = showLag(c, f, f)
		took = time.Since(start)
	})
	return err, took
}

// fndlagRulesLast is the last line, which is the conclusion.
func (f *fndlagRulesNet) last() string {
	lines := strings.Split(strings.TrimSuffix(f.out.String(), "\n"), "\n")
	return lines[len(lines)-1]
}

func (f *fndlagRulesNet) row(name string) string {
	for line := range strings.Lines(f.out.String()) {
		if strings.HasPrefix(line, name) {
			return strings.TrimSuffix(line, "\n")
		}
	}
	return ""
}

const (
	fndlagRulesQueue  = "Look for “Smart Queue” or “QoS” in your router's settings: it keeps big transfers from holding up everything else."
	fndlagRulesAtHome = "Most of it builds up between this computer and the router. Use a cable, or move closer to the router."
	fndlagRulesLine   = "Most of it builds up on the line to your provider. " + fndlagRulesQueue
	fndlagRulesAfter  = "Most of it builds up after your router. " + fndlagRulesQueue
	fndlagRulesInside = "Most of it builds up at home or on the line to your provider; your router can't be measured. With a cable to the router, it is most likely the line. " + fndlagRulesQueue
	fndlagRulesBeyond = "Most of it builds up in the provider's network or beyond, which nothing at home can change."
	fndlagRulesSpread = "It isn't clear where: it builds up in several places, or the steps on the way can't be measured."
	fndlagRulesTooFew = "Too many pings to the internet got lost to say more."
)

func fndlagRulesLittle(ms int) string {
	return fmt.Sprintf("Ping rose by %d ms at most. That is little, if the speed test ran during these 50 seconds.", ms)
}

// A place is named from 60 ms on, if two thirds of the rise was added there.
func TestRulesPlace_fndlag(t *testing.T) {
	const vpn, noRouter = 1, 2
	for _, c := range []struct {
		name                       string
		router, provider, internet float64
		hidden                     int
		want                       string
	}{
		{"two thirds at home", 60, 90, 90, 0, "Ping rose by 90 ms. " + fndlagRulesAtHome},
		{"just under two thirds at home", 59, 90, 90, 0, "Ping rose by 90 ms. " + fndlagRulesSpread},
		{"two thirds on the line", 30, 90, 90, 0, "Ping rose by 90 ms. " + fndlagRulesLine},
		{"just under two thirds on the line", 31, 90, 90, 0, "Ping rose by 90 ms. " + fndlagRulesSpread},
		{"two thirds beyond", 0, 30, 90, 0, "Ping rose by 90 ms. " + fndlagRulesBeyond},
		{"just under two thirds beyond", 0, 31, 90, 0, "Ping rose by 90 ms. " + fndlagRulesSpread},
		{"two thirds after the router, VPN", 30, 90, 90, vpn, "Ping rose by 90 ms. " + fndlagRulesAfter},
		{"no router found, two thirds up to the provider", 0, 60, 90, noRouter, "Ping rose by 90 ms. " + fndlagRulesInside},
		{"no router found, just under", 0, 59, 90, noRouter, "Ping rose by 90 ms. " + fndlagRulesSpread},
		{"60 ms is worth advice", 0, 60, 60, 0, "Ping rose by 60 ms. " + fndlagRulesLine},
		{"59 ms is little", 0, 59, 59, 0, fndlagRulesLittle(59)},
		// Up to a quarter and 10 ms more than the whole way still counts as evidence.
		{"router a little later than the internet", 135, 100, 100, 0, "Ping rose by 100 ms. " + fndlagRulesAtHome},
		{"router too late to be believed", 136, 100, 100, 0, "Ping rose by 100 ms. " + fndlagRulesInside},
		{"provider too late to be believed", 0, 136, 100, 0, "Ping rose by 100 ms. " + fndlagRulesAfter},
		{"router got faster, which adds nothing to the line", -20, 50, 90, 0, "Ping rose by 90 ms. " + fndlagRulesSpread},
		{"internet got faster", 0, 0, -20, 0, fndlagRulesLittle(0)},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := fndlagRulesHome(c.router, c.provider, c.internet)
			switch c.hidden {
			case vpn:
				f.net.vpn = true
			case noRouter:
				f.net.router = netip.Addr{}
			}
			if err, _ := f.show(t, nil); err != nil {
				t.Fatal(err)
			}
			if got := f.last(); got != c.want {
				t.Errorf("router %+g, provider %+g, internet %+g ms\n got %q\nwant %q", c.router, c.provider, c.internet, got, c.want)
			}
		})
	}
}

// fndlagRulesKeep loses all pings of turns from..to-1 but the first `keep` of those sent
// every `gap` turns.
func fndlagRulesKeep(script func(int) float64, from, to, gap, keep int) func(int) float64 {
	return func(turn int) float64 {
		if turn >= from && turn < to && (turn-from)/gap >= keep {
			return -1
		}
		return script(turn)
	}
}

// Half the quiet pings and a third of the busy ones must come back.
func TestRulesEnoughAnswers_fndlag(t *testing.T) {
	const router, provider = "Router", "Provider"
	for _, c := range []struct {
		name                                         string
		routerQuiet, routerBusy, stepQuiet, stepBusy int // answers of 50, 40, 10 and 8
		cant                                         string
	}{
		{"just enough of all", 25, 14, 5, 3, ""},
		{"router, 24 of 50 quiet", 24, 40, 10, 8, router},
		{"router, 13 of 40 busy", 50, 13, 10, 8, router},
		{"provider, 4 of 10 quiet", 50, 40, 4, 8, provider},
		{"provider, 2 of 8 busy", 50, 40, 10, 2, provider},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := fndlagRulesHome(10, 90, 90)
			f.toRouter = fndlagRulesKeep(fndlagRulesKeep(f.toRouter, 0, 50, 1, c.routerQuiet), 50, 90, 1, c.routerBusy)
			f.toStep = fndlagRulesKeep(fndlagRulesKeep(f.toStep, 0, 50, 5, c.stepQuiet), 50, 90, 5, c.stepBusy)
			if err, _ := f.show(t, nil); err != nil {
				t.Fatal(err)
			}
			for name, pings := range map[string]string{router: "  30.0 ms   40.0 ms", provider: "  40.0 ms  130.0 ms"} {
				want := fmt.Sprintf("%-10s %s", name, pings)
				if name == c.cant {
					want = fmt.Sprintf("%-10s can't be measured", name)
				}
				if got := f.row(name); !strings.HasPrefix(got, want) {
					t.Errorf("got %q, want it to begin with %q", got, want)
				}
			}
		})
	}

	t.Run("internet, 24 of 50 quiet", func(t *testing.T) {
		f := fndlagRulesHome(0, 90, 90)
		f.toPublic = fndlagRulesKeep(f.toPublic, 0, 50, 1, 24)
		if err, _ := f.show(t, nil); err != nil {
			t.Fatal(err)
		}
		if f.row("Internet") != "Internet   can't be measured" || f.last() != fndlagRulesTooFew {
			t.Errorf("got\n%s", &f.out)
		}
	})
	t.Run("internet, a quarter all the busy time", func(t *testing.T) {
		f := fndlagRulesHome(0, 90, 90)
		f.toPublic = func(turn int) float64 {
			if turn >= 50 && turn%4 != 0 {
				return -1
			}
			return 50
		}
		if err, _ := f.show(t, nil); err != nil {
			t.Fatal(err)
		}
		if f.row("Internet") != "Internet   can't be measured" || f.last() != fndlagRulesTooFew {
			t.Errorf("got\n%s", &f.out)
		}
	})
	// 13 of 40 is less than a third, so those 8 seconds can't be the ones to judge by
	// while others can.
	t.Run("a stretch with too few answers isn't picked", func(t *testing.T) {
		f := fndlagRulesHome(0, 90, 90)
		calm := f.toPublic
		f.toPublic = func(turn int) float64 {
			if turn >= 200 && turn < 240 { // 13 answers, even slower
				if turn >= 213 {
					return -1
				}
				return 350
			}
			if turn >= 160 && turn < 280 { // no window around them has more
				return -1
			}
			return calm(turn)
		}
		if err, _ := f.show(t, nil); err != nil {
			t.Fatal(err)
		}
		if want := "Ping rose by 90 ms. " + fndlagRulesLine; f.last() != want {
			t.Errorf("got %q, want %q", f.last(), want)
		}
	})
}

// The slowest 8 of the 50 busy seconds count, by their typical ping.
func TestRulesBusiest_fndlag(t *testing.T) {
	for _, c := range []struct {
		name           string
		router, public func(int) float64
		want           string
	}{
		{"only the first 4 busy seconds", fndlagRulesRise(30, 0, 0, 0), fndlagRulesRise(50, 80, 50, 70), "Ping rose by 80 ms. " + fndlagRulesAfter},
		// The last answers arrive after the last ping was sent.
		{"only the last 4 seconds", fndlagRulesRise(30, 0, 0, 0), fndlagRulesRise(50, 900, 280, 300), "Ping rose by 900 ms. " + fndlagRulesAfter},
		{"a shorter spike", fndlagRulesRise(30, 0, 0, 0), fndlagRulesRise(50, 900, 150, 169), fndlagRulesLittle(0)},
		{"longer but milder at home, then worse after it", fndlagRulesRise(30, 70, 50, 150),
			func(turn int) float64 {
				return max(fndlagRulesRise(50, 70, 50, 150)(turn), fndlagRulesRise(50, 150, 200, 240)(turn))
			}, "Ping rose by 150 ms. " + fndlagRulesAfter},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := &fndlagRulesNet{net: network{router: fndlagRulesRouter}, toRouter: c.router, toPublic: c.public}
			if err, _ := f.show(t, nil); err != nil {
				t.Fatal(err)
			}
			if f.last() != c.want {
				t.Errorf("got %q\nwant %q", f.last(), c.want)
			}
		})
	}
}

// The router and the internet 5 times a second, the provider once a second, for a minute.
func TestRulesSchedule_fndlag(t *testing.T) {
	f := fndlagRulesHome(0, 0, 0)
	f.providerAt = 4
	err, took := f.show(t, nil)
	if err != nil || took != time.Minute || f.prompt != 10*time.Second {
		t.Errorf("error %v, took %v, asked for a speed test after %v; want none, 1m and 10s", err, took, f.prompt)
	}
	want := map[string][]int{"find 192.168.1.1": {0}}
	for turn := range 300 {
		want["router 192.168.1.1 false"] = append(want["router 192.168.1.1 false"], turn)
		want["public 0 false"] = append(want["public 0 false"], turn)
		if turn%5 == 0 {
			want["step 4"] = append(want["step 4"], turn)
		}
	}
	for what := range want {
		if !reflect.DeepEqual(f.calls[what], want[what]) {
			t.Errorf("%s: asked in turns %v, want %v", what, f.calls[what], want[what])
		}
	}
	if len(f.calls) != len(want) {
		t.Errorf("asked for more than %d things: %v", len(want), f.calls)
	}
}

func TestRulesWholeOutput_fndlag(t *testing.T) {
	f := fndlagRulesHome(2.5, 100, 1000)
	lose := func(script func(int) float64, turns ...int) func(int) float64 {
		return func(turn int) float64 {
			for _, l := range turns {
				if l == turn {
					return -1
				}
			}
			return script(turn)
		}
	}
	f.toStep = lose(f.toStep, 0)                // 1 of 60
	f.toPublic = lose(f.toPublic, 10, 100, 299) // 3 of 300, over the whole minute
	if err, _ := f.show(t, nil); err != nil {
		t.Fatal(err)
	}
	want := `Measuring the quiet connection. Leave it alone for 10 seconds.
Now start a speed test, on any device at home. This takes 50 seconds.

Ping           Quiet   Busiest    Lost
Router       30.0 ms   32.5 ms    0.0%
Provider     40.0 ms  140.0 ms    1.7%
Internet     50.0 ms 1050.0 ms    1.0%

Ping rose by 1000 ms. ` + fndlagRulesBeyond + "\n"
	if got := f.out.String(); got != want {
		t.Errorf("got\n%s\nwant\n%s", got, want)
	}
}

func TestRulesPicksAService_fndlag(t *testing.T) {
	t.Run("the last one, on its second try", func(t *testing.T) {
		f := fndlagRulesHome(0, 0, 0)
		f.first = func(try, service int) bool { return try >= 3 && service == 2 }
		if err, _ := f.show(t, nil); err != nil {
			t.Fatal(err)
		}
		if want := []int{0, 1, 2, 0, 1, 2}; !reflect.DeepEqual(f.tries, want) {
			t.Errorf("tried %v, want %v", f.tries, want)
		}
		if len(f.calls["public 2 false"]) != 300 || len(f.calls["public 0 false"])+len(f.calls["public 1 false"]) > 0 {
			t.Errorf("pinged service 2 %d times, 0 %d times and 1 %d times; want only 2", len(f.calls["public 2 false"]), len(f.calls["public 0 false"]), len(f.calls["public 1 false"]))
		}
	})
	t.Run("none answers", func(t *testing.T) {
		f := fndlagRulesHome(0, 0, 0)
		f.first = func(int, int) bool { return false }
		err, _ := f.show(t, nil)
		if want := "the internet doesn't answer pings, so there is nothing to compare"; err == nil || err.Error() != want {
			t.Errorf("error %v, want %q", err, want)
		}
		if want := []int{0, 1, 2, 0, 1, 2}; !reflect.DeepEqual(f.tries, want) || f.out.Len() > 0 {
			t.Errorf("tried %v, want %v; printed %q, want nothing", f.tries, want, &f.out)
		}
	})
}

func TestRulesNoNetwork_fndlag(t *testing.T) {
	f := &fndlagRulesNet{net: network{offline: true}}
	err, _ := f.show(t, nil)
	if want := "this computer has no network at all"; err == nil || err.Error() != want {
		t.Errorf("error %v, want %q", err, want)
	}
	if f.out.Len() > 0 || len(f.tries)+len(f.calls) > 0 {
		t.Errorf("printed %q and pinged %v %v; want nothing", &f.out, f.tries, f.calls)
	}
}

// Inside a VPN the provider can't be seen, so nothing there is taken for it.
func TestRulesVPN_fndlag(t *testing.T) {
	f := fndlagRulesHome(0, 0, 0)
	f.net.vpn = true
	if err, _ := f.show(t, nil); err != nil {
		t.Fatal(err)
	}
	if f.row("Provider") != "Provider   can't be measured" {
		t.Errorf("got %q", f.row("Provider"))
	}
	if len(f.calls["find 192.168.1.1"])+len(f.calls["step 3"]) > 0 {
		t.Errorf("looked for the provider: %v", f.calls)
	}
}

func TestRulesStopped_fndlag(t *testing.T) {
	f := fndlagRulesHome(0, 0, 0)
	err, took := f.show(t, func(c context.Context) context.Context {
		c, cancel := context.WithCancel(c)
		time.AfterFunc(20*time.Second+100*time.Millisecond, cancel)
		return c
	})
	if err == nil || err.Error() != "stopped before the end" {
		t.Errorf("error %v, want %q", err, "stopped before the end")
	}
	if took < 20*time.Second || took > 21200*time.Millisecond {
		t.Errorf("stopped after %v, want within a ping of 20.1s", took)
	}
	if want := "Now start a speed test, on any device at home. This takes 50 seconds."; f.last() != want {
		t.Errorf("printed %q last, want no results after %q", f.last(), want)
	}
}

// fndlagRulesSteps is what `finder check` sees.
type fndlagRulesSteps struct {
	net                          network
	routerOK, names, siteAnswers bool
	provider, services           int
	weak                         []string // asked without the second try
}

func (s *fndlagRulesSteps) network() network { return s.net }
func (s *fndlagRulesSteps) router(_ netip.Addr, second bool) (time.Duration, bool) {
	if !second {
		s.weak = append(s.weak, "router")
	}
	return 3140 * time.Microsecond, s.routerOK
}
func (s *fndlagRulesSteps) public(i int, second bool) (time.Duration, bool) {
	if !second {
		s.weak = append(s.weak, "public")
	}
	return time.Millisecond, i >= len(publicServices)-s.services // the first ones fail first
}
func (s *fndlagRulesSteps) step(int) (time.Duration, bool) { return 0, false }
func (s *fndlagRulesSteps) findProvider(netip.Addr) int    { return s.provider }
func (s *fndlagRulesSteps) lookup() bool                   { return s.names }
func (s *fndlagRulesSteps) site() bool                     { return s.siteAnswers }

// fndlagRulesPrints returns what f writes to the terminal.
func fndlagRulesPrints(t *testing.T, f func() error) (stdout, stderr string, err error) {
	t.Helper()
	oldOut, oldErr := os.Stdout, os.Stderr
	defer func() { os.Stdout, os.Stderr = oldOut, oldErr }()
	dir := t.TempDir()
	var files [2]*os.File
	for i := range files {
		file, e := os.Create(filepath.Join(dir, fmt.Sprint(i)))
		if e != nil {
			t.Fatal(e)
		}
		defer file.Close()
		files[i] = file
	}
	os.Stdout, os.Stderr = files[0], files[1]
	err = f()
	var texts [2]string
	for i := range files {
		b, e := os.ReadFile(files[i].Name())
		if e != nil {
			t.Fatal(e)
		}
		texts[i] = string(b)
	}
	return texts[0], texts[1], err
}

func TestRulesCheck_fndlag(t *testing.T) {
	// It first sends one real ping, to see if the system allows any. Keep that here.
	first := publicServices[0]
	publicServices[0] = netip.MustParseAddr("127.0.0.1")
	t.Cleanup(func() { publicServices[0] = first })
	if err := canPing(); err != nil {
		t.Skip("this system allows no pings")
	}
	home := network{router: fndlagRulesRouter}
	for _, c := range []struct {
		name    string
		steps   fndlagRulesSteps
		hasSite bool
		want    string
	}{
		{"all well", fndlagRulesSteps{net: home, routerOK: true, provider: 3, services: 3, names: true, siteAnswers: true}, true,
			`Router         answers in 3.1 ms
Provider       answers, 3 steps away
Internet       3 of 3 services answer
Name lookups   work
Your site      answers
`},
		{"nothing answers", fndlagRulesSteps{net: home}, true,
			`Router         doesn't answer
Provider       can't be checked: nothing recognizable answers
Internet       doesn't answer
Name lookups   don't work
Your site      doesn't answer
`},
		// One service is enough for the internet to work.
		{"VPN, no router, one service, no site", fndlagRulesSteps{net: network{vpn: true}, provider: 3, services: 1, names: true}, false,
			`Router         can't be found
Provider       hidden, because internet traffic goes through a VPN
Internet       1 of 3 services answer
Name lookups   work
`},
		{"no network", fndlagRulesSteps{net: network{offline: true}}, true, "This computer has no network at all.\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			got, _, err := fndlagRulesPrints(t, func() error { return check(&c.steps, c.hasSite) })
			if err != nil || got != c.want {
				t.Errorf("error %v, got\n%s\nwant\n%s", err, got, c.want)
			}
			if len(c.steps.weak) > 0 {
				t.Errorf("no second try for %v", c.steps.weak)
			}
		})
	}
}

func TestRulesRefusesOptions_fndlag(t *testing.T) {
	dir := "-dir=" + t.TempDir()
	const nothing = "Nothing recorded in this period. Start watching with: finder run\n\nThis home isn't paired with a site.\nVersion that made this report: development build.\n"
	for _, c := range []struct{ arg, want string }{
		{"-site=speedtest.example.com", `"speedtest.example.com" isn't a web address`},
		{"-site=ftp://example.com/", `"ftp://example.com/" isn't a web address`},
		{"-site=https:///healthz", `"https:///healthz" isn't a web address`},
		{"-site=http://exa mple.com", `"http://exa mple.com" isn't a web address`},
		{"-site=http://example.com", ""},
		{"-site=HTTPS://example.com:8443/healthz", ""},
		{"-days=0", "-days must be at least 1"},
		{"-days=-1", "-days must be at least 1"},
		{"-days=1", ""},
		{"extra", `unexpected argument "extra"`},
	} {
		out, _, err := fndlagRulesPrints(t, func() error { return start([]string{"report", dir, c.arg}) })
		got, printed := "", nothing
		if err != nil {
			got, printed = err.Error(), ""
		}
		if got != c.want || out != printed {
			t.Errorf("%s: error %q, want %q; printed %q", c.arg, got, c.want, out)
		}
	}
	// Options come after the command.
	_, _, err := fndlagRulesPrints(t, func() error { return start([]string{dir, "report"}) })
	if want := "the command is missing before the options"; err == nil || !strings.HasPrefix(err.Error(), want) {
		t.Errorf("option first: error %v, want %q", err, want)
	}
}

func TestRulesHelp_fndlag(t *testing.T) {
	dir := "-dir=" + t.TempDir()
	for _, c := range []struct {
		name, want string
		args       []string
	}{
		{"no command", "", nil},
		{"unknown command", `unknown command "lagg"`, []string{"lagg", dir}},
	} {
		t.Run(c.name, func(t *testing.T) {
			out, _, err := fndlagRulesPrints(t, func() error { return start(c.args) })
			if got := fmt.Sprint(err); err == nil && c.want != "" || err != nil && got != c.want {
				t.Errorf("error %v, want %q", err, c.want)
			}
			for _, want := range []string{"\n  finder check ", "\n  finder lag ", "\n  finder run ", "\n  finder report ", "\n  finder export ", "\n  finder install ", "\n  finder uninstall ", "\n  -days ", "\n  -dir ", "\n  -o ", "\n  -site "} {
				if strings.Count(out, want) != 1 {
					t.Errorf("%q is in the help %d times, want once:\n%s", want, strings.Count(out, want), out)
				}
			}
		})
	}
}

// fndlagRulesSaved is a folder with one hour each of some ages. The nth was watched for
// 2^n hours, so that a sum tells which are in it.
func fndlagRulesSaved(t *testing.T, ages ...time.Duration) (dir string, hours []hour) {
	t.Helper()
	dir = t.TempDir()
	var log bytes.Buffer
	log.WriteString(`{"id":"MINE"}` + "\n")
	now := time.Now()
	for i, age := range ages {
		h := hour{At: at(now.Add(-age)), Watched: 3_600_000 << i, Rounds: 1800, Router: 1800, Provider: 1800}
		hours = append(hours, h)
		b, err := json.Marshal(entry{Hour: &h})
		if err != nil {
			t.Fatal(err)
		}
		log.Write(append(b, '\n'))
	}
	if err := os.WriteFile(filepath.Join(dir, logName), log.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir, hours
}

func TestRulesReportDays_fndlag(t *testing.T) {
	const day = 24 * time.Hour
	// An hour counts while any of it is in the period.
	dir, _ := fndlagRulesSaved(t, day+50*time.Minute, day+70*time.Minute, 30*day+50*time.Minute, 30*day+70*time.Minute, 89*day)
	for _, c := range []struct{ arg, want string }{
		{"-days=1", "Watched for 1 h since "},
		{"", "Watched for 7 h since "}, // 30 days, if not told otherwise
		{"-days=90", "Watched for 31 h since "},
	} {
		args := []string{"report", "-dir=" + dir}
		if c.arg != "" {
			args = append(args, c.arg)
		}
		out, _, err := fndlagRulesPrints(t, func() error { return start(args) })
		if err != nil || !strings.HasPrefix(out, c.want) {
			t.Errorf("%q: error %v, printed %q, want it to begin with %q", c.arg, err, out, c.want)
		}
	}
}

func TestRulesReportManyDays_fndlag(t *testing.T) {
	dir, _ := fndlagRulesSaved(t, 2*time.Hour)
	out, _, err := fndlagRulesPrints(t, func() error { return start([]string{"report", "-dir=" + dir, "-days=999999"}) })
	if want := "Watched for 1 h since "; err != nil || !strings.HasPrefix(out, want) {
		t.Errorf("error %v, printed %q, want it to begin with %q", err, out, want)
	}
}

func TestRulesExport_fndlag(t *testing.T) {
	dir, hours := fndlagRulesSaved(t, 80*24*time.Hour, 2*time.Hour)
	matches := func(t *testing.T, b []byte) {
		t.Helper()
		var r results
		if err := json.Unmarshal(b, &r); err != nil {
			t.Fatalf("%v: %s", err, b)
		}
		if r.App != "speedtest-finder" || r.Version != 1 || r.ID != "MINE" || math.Abs(float64(at(time.Now())-r.Made)) > 60_000 {
			t.Errorf("wrong heading: %s", b)
		}
		if !reflect.DeepEqual(r.Hours, hours) { // all that is kept, not only 30 days
			t.Errorf("hours %+v, want %+v", r.Hours, hours)
		}
	}
	t.Run("to the usual file, replacing an older one", func(t *testing.T) {
		t.Chdir(t.TempDir())
		if err := os.WriteFile("finder-results.json", bytes.Repeat([]byte("old "), 1000), 0o644); err != nil {
			t.Fatal(err)
		}
		out, _, err := fndlagRulesPrints(t, func() error { return start([]string{"export", "-dir=" + dir}) })
		if want := "Wrote finder-results.json\n"; err != nil || out != want {
			t.Errorf("error %v, printed %q, want %q", err, out, want)
		}
		b, err := os.ReadFile("finder-results.json")
		if err != nil {
			t.Fatal(err)
		}
		matches(t, b)
	})
	// This is sent straight into a file, so nothing else may be in it.
	t.Run("printed", func(t *testing.T) {
		t.Chdir(t.TempDir())
		out, _, err := fndlagRulesPrints(t, func() error { return start([]string{"export", "-dir=" + dir, "-o", "-"}) })
		if err != nil || strings.Count(out, "\n") != 1 || !strings.HasSuffix(out, "}\n") {
			t.Errorf("error %v, printed %q, want one line", err, out)
		}
		matches(t, []byte(out))
		if _, err := os.Stat("-"); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("a file named - : %v", err)
		}
	})
	t.Run("nothing yet", func(t *testing.T) {
		file := filepath.Join(t.TempDir(), "new.json")
		out, _, err := fndlagRulesPrints(t, func() error { return start([]string{"export", "-dir=" + t.TempDir(), "-o=" + file}) })
		if err == nil || err.Error() != "nothing recorded yet" || out != "" {
			t.Errorf("error %v, printed %q, want only %q", err, out, "nothing recorded yet")
		}
		if _, err := os.Stat(file); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("it wrote a file: %v", err)
		}
	})
}
