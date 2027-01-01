//go:build darwin || linux

package main

import (
	"net/netip"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

func TestFullPacketsThatVanish(t *testing.T) {
	type answer struct{ ok, told bool }
	gone, fine, tooLong := answer{}, answer{ok: true}, answer{told: true}
	always := func(a answer) func(int) answer { return func(int) answer { return a } }
	first := func(a, then answer) func(int) answer {
		return func(n int) answer {
			if n == 0 {
				return a
			}
			return then
		}
	}
	for name, c := range map[string]struct {
		size        int
		short, long [3]func(try int) answer
		want        int
	}{
		"all get through":         {1500, [3]func(int) answer{always(fine), always(fine), always(fine)}, [3]func(int) answer{always(fine), always(fine), always(fine)}, 0},
		"all vanish":              {1500, [3]func(int) answer{always(fine), always(fine), always(fine)}, [3]func(int) answer{always(gone), always(gone), always(gone)}, 3},
		"a router says too long":  {1500, [3]func(int) answer{always(fine), always(fine), always(fine)}, [3]func(int) answer{always(tooLong), always(tooLong), always(tooLong)}, 0},
		"it says so only once":    {1500, [3]func(int) answer{always(fine), always(fine), always(fine)}, [3]func(int) answer{first(tooLong, gone), first(tooLong, gone), first(tooLong, gone)}, 0},
		"one got through each":    {1500, [3]func(int) answer{always(fine), always(fine), always(fine)}, [3]func(int) answer{first(fine, gone), first(fine, gone), first(fine, gone)}, 0},
		"one service ignores it":  {1500, [3]func(int) answer{always(fine), always(fine), always(fine)}, [3]func(int) answer{always(fine), always(gone), always(fine)}, 1},
		"two are silent anyway":   {1500, [3]func(int) answer{always(gone), always(gone), always(fine)}, [3]func(int) answer{always(gone), always(gone), always(gone)}, 1},
		"nothing works":           {1500, [3]func(int) answer{always(gone), always(gone), always(gone)}, [3]func(int) answer{always(gone), always(gone), always(gone)}, 0},
		"a connection of 576":     {576, [3]func(int) answer{always(fine), always(fine), always(fine)}, [3]func(int) answer{always(gone), always(gone), always(gone)}, 0},
		"one short ping got lost": {1492, [3]func(int) answer{first(gone, fine), always(fine), always(gone)}, [3]func(int) answer{always(gone), always(gone), always(gone)}, 2},
	} {
		synctest.Test(t, func(t *testing.T) {
			var mu sync.Mutex
			tries := map[[2]int]int{}
			begun := time.Now()
			got := vanished(c.size, func(to netip.Addr, whole int) (ok, told bool) {
				i := 0
				for publicServices[i] != to {
					i++
				}
				kind, answers := 0, c.short
				if whole > 0 {
					if kind, answers = 1, c.long; whole != c.size {
						t.Errorf("%s: a ping of %d", name, whole)
					}
				}
				mu.Lock()
				n := tries[[2]int{i, kind}]
				tries[[2]int{i, kind}]++
				mu.Unlock()
				a := answers[i](n)
				if a == gone {
					time.Sleep(fullWait)
				}
				return a.ok, a.told
			})
			if got != c.want {
				t.Errorf("%s: %d vanish, want %d", name, got, c.want)
			}
			if took := time.Since(begun); took > 3*time.Second {
				t.Errorf("%s: took %v", name, took)
			}
		})
	}
}

func TestLongPingsOnThisComputer(t *testing.T) {
	self := netip.MustParseAddr("127.0.0.1")
	if _, err := ping(self, 64, time.Second); err == errForbidden {
		t.Skip(err)
	}
	if r, told, err := exchange(self, 64, fullPacket, time.Second); err != nil || told || r.from != self {
		t.Errorf("%+v, %v, %v", r, told, err)
	}
	// Only a packet that may be split can be longer than a connection takes.
	i := interfaceOf(self)
	if i == nil || i.MTU > 65_000 {
		t.Skip("its own connection takes any length")
	}
	if _, told, err := exchange(self, 64, i.MTU+2, time.Second); err == nil || !told {
		t.Errorf("longer than its connection takes: %v, %v", told, err)
	}
}

type fullSteps struct {
	*fndlagRulesSteps
	lost int
}

func (f fullSteps) fullPackets() (lost, size int) { return f.lost, 1500 }

func TestCheckHintsAtLostPackets(t *testing.T) {
	first := publicServices[0]
	publicServices[0] = netip.MustParseAddr("127.0.0.1") // it first sends one real ping
	t.Cleanup(func() { publicServices[0] = first })
	if canPing() != nil {
		t.Skip("this system allows no pings")
	}
	for _, c := range []struct {
		lost, services int
		six, want      bool
	}{{0, 3, false, false}, {1, 3, false, false}, {2, 3, false, true}, {3, 3, false, true}, {3, 0, false, false}, {3, 3, true, false}} {
		steps := &fndlagRulesSteps{net: network{six: c.six}, services: c.services, names: true}
		out, _, err := fndlagRulesPrints(t, func() error { return check(fullSteps{steps, c.lost}, false) })
		if got := contains(out, "\nLarge packets  may get lost: ", "may also mean nothing"); err != nil || got != c.want {
			t.Errorf("%+v: %v\n%s", c, err, out)
		}
	}
}
