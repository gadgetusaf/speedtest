package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"math/rand/v2"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

const fndlagHostileLost = time.Duration(-1)

// fndlagHostileNet answers the ping of each tick with a fixed time, so that a test
// decides about every single one.
type fndlagHostileNet struct {
	network0 network
	provider int
	rtt      [3][lagPings]time.Duration // router, provider, internet
	deaf     int                        // how many tries to find a public service fail
	slowly   bool                       // answers take as long as they say, and lost ones a second

	start    time.Time
	mu       sync.Mutex
	tried    []int // public services, until one answered
	searched int   // calls of findProvider
	asked    [3][]string
	finished int
}

// fndlagHostileCalm is a good connection: 3, 8 and 15 ms.
func fndlagHostileCalm() *fndlagHostileNet {
	f := &fndlagHostileNet{network0: network{router: netip.MustParseAddr("192.168.1.1")}, provider: 3}
	for i, usual := range []time.Duration{3, 8, 15} {
		f.set(i, 0, lagPings, usual*time.Millisecond)
	}
	return f
}

// set changes the pings of one step from one tick up to another.
func (f *fndlagHostileNet) set(step, from, to int, rtt time.Duration) {
	for i := from; i < to; i++ {
		f.rtt[step][i] = rtt
	}
}

func (f *fndlagHostileNet) answer(step int, about string) (time.Duration, bool) {
	rtt := f.rtt[step][min(lagPings-1, int(time.Since(f.start)/lagEvery))]
	f.mu.Lock()
	f.asked[step] = append(f.asked[step], about)
	f.mu.Unlock()
	if f.slowly {
		if rtt < 0 {
			time.Sleep(pingWait)
		}
		time.Sleep(rtt)
	}
	f.mu.Lock()
	f.finished++
	f.mu.Unlock()
	return max(0, rtt), rtt >= 0
}

func (f *fndlagHostileNet) network() network { return f.network0 }
func (f *fndlagHostileNet) router(a netip.Addr, second bool) (time.Duration, bool) {
	return f.answer(0, fmt.Sprint(a, second))
}
func (f *fndlagHostileNet) step(n int) (time.Duration, bool) { return f.answer(1, fmt.Sprint(n)) }
func (f *fndlagHostileNet) public(i int, second bool) (time.Duration, bool) {
	f.mu.Lock()
	if len(f.tried) <= f.deaf {
		defer f.mu.Unlock()
		f.tried = append(f.tried, i)
		return 0, len(f.tried) > f.deaf
	}
	f.mu.Unlock()
	return f.answer(2, fmt.Sprint(i, second))
}
func (f *fndlagHostileNet) findProvider(netip.Addr) int {
	f.searched++
	return f.provider
}
func (f *fndlagHostileNet) lookup() bool { return true }
func (f *fndlagHostileNet) site() bool   { return true }

// fndlagHostileShow runs showLag on a made-up clock. stop is when it gets
// interrupted, if it isn't 0.
func fndlagHostileShow(t *testing.T, f *fndlagHostileNet, stop time.Duration) (out string, err error) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		f.start = time.Now()
		ctx := t.Context()
		if stop != 0 {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, stop)
			defer cancel()
		}
		var b bytes.Buffer
		err = showLag(ctx, f, &b)
		out = b.String()
	})
	return out, err
}

// fndlagHostileResult is what follows the instructions, with single spaces.
func fndlagHostileResult(t *testing.T, f *fndlagHostileNet) string {
	t.Helper()
	out, err := fndlagHostileShow(t, f, 0)
	_, table, ok := strings.Cut(out, "Lost\n")
	if err != nil || !ok {
		t.Fatalf("error %v, and no table in:\n%s", err, out)
	}
	var lines []string
	for line := range strings.Lines(table) {
		if words := strings.Fields(line); len(words) > 0 {
			lines = append(lines, strings.Join(words, " "))
		}
	}
	return strings.Join(lines, "\n")
}

func TestHostileResults_fndlag(t *testing.T) {
	const (
		ms       = time.Millisecond
		router   = "Router 3.0 ms 3.0 ms 0.0%\n"
		provider = "Provider 8.0 ms 8.0 ms 0.0%\n"
		internet = "Internet 15.0 ms 15.0 ms 0.0%\n"
		noRouter = "Router can't be measured\n"
		noStep   = "Provider can't be measured\n"
		noNet    = "Internet can't be measured\n"
		little   = "Ping rose by 0 ms at most. That is little, if the speed test ran during these 50 seconds."
		tooMany  = "Too many pings to the internet got lost to say more."
		smart    = " Look for “Smart Queue” or “QoS” in your router's settings: it keeps big transfers from holding up everything else."
		home     = "Most of it builds up between this computer and the router. Use a cable, or move closer to the router."
		line     = "Most of it builds up on the line to your provider." + smart
		after    = "Most of it builds up after your router." + smart
		inside   = "Most of it builds up at home or on the line to your provider; your router can't be measured. With a cable to the router, it is most likely the line." + smart
		far      = "Most of it builds up in the provider's network or beyond, which nothing at home can change."
	)
	// busyLine adds 150 ms on the line, as long as it is busy.
	busyLine := func(f *fndlagHostileNet) {
		f.set(1, lagQuiet, lagPings, 158*ms)
		f.set(2, lagQuiet, lagPings, 165*ms)
	}
	for _, c := range []struct {
		name string
		harm func(f *fndlagHostileNet)
		want string
	}{
		{"answers in no time at all", func(f *fndlagHostileNet) {
			f.rtt = [3][lagPings]time.Duration{}
		}, "Router 0.0 ms 0.0 ms 0.0%\nProvider 0.0 ms 0.0 ms 0.0%\nInternet 0.0 ms 0.0 ms 0.0%\n" + little},
		{"just too little to matter", func(f *fndlagHostileNet) {
			f.set(2, lagQuiet, lagPings, 74*ms)
		}, router + provider + "Internet 15.0 ms 74.0 ms 0.0%\nPing rose by 59 ms at most. That is little, if the speed test ran during these 50 seconds."},
		{"just enough to matter", func(f *fndlagHostileNet) {
			f.set(2, lagQuiet, lagPings, 75*ms)
		}, router + provider + "Internet 15.0 ms 75.0 ms 0.0%\nPing rose by 60 ms. " + far},
		{"slower when quiet than when busy", func(f *fndlagHostileNet) {
			f.set(2, 0, lagQuiet, 300*ms)
		}, router + provider + "Internet 300.0 ms 15.0 ms 0.0%\n" + little},
		{"single pings that take almost forever", func(f *fndlagHostileNet) {
			for i := 0; i < lagPings; i += 3 {
				f.rtt[2][i] = 999 * ms
			}
		}, router + provider + internet + little},
		{"slow only in the last 4 seconds", func(f *fndlagHostileNet) {
			f.set(2, 280, 300, 200*ms)
		}, router + provider + "Internet 15.0 ms 200.0 ms 0.0%\nPing rose by 185 ms. " + far},
		{"slow only before the test", func(f *fndlagHostileNet) {
			f.set(2, 30, 50, 200*ms)
		}, router + provider + internet + little},
		{"most of the quiet pings lost", func(f *fndlagHostileNet) {
			f.set(2, 0, 26, fndlagHostileLost)
		}, router + provider + noNet + tooMany},
		{"half of the quiet pings lost", func(f *fndlagHostileNet) {
			f.set(2, 0, 25, fndlagHostileLost)
		}, router + provider + "Internet 15.0 ms 15.0 ms 8.3%\n" + little},
		{"internet gone as soon as it gets busy", func(f *fndlagHostileNet) {
			f.set(2, lagQuiet, lagPings, fndlagHostileLost)
		}, router + provider + noNet + tooMany},
		{"router silent as soon as it gets busy", func(f *fndlagHostileNet) {
			busyLine(f)
			f.set(0, lagQuiet, lagPings, fndlagHostileLost)
		}, noRouter + "Provider 8.0 ms 158.0 ms 0.0%\nInternet 15.0 ms 165.0 ms 0.0%\nPing rose by 150 ms. " + inside},
		{"provider answers 4 of 10 quiet pings", func(f *fndlagHostileNet) {
			busyLine(f)
			f.set(1, 0, 30, fndlagHostileLost)
		}, router + noStep + "Internet 15.0 ms 165.0 ms 0.0%\nPing rose by 150 ms. " + after},
		{"provider answers 2 of 8 busy pings", func(f *fndlagHostileNet) {
			busyLine(f)
			f.set(1, 50, 80, fndlagHostileLost)
		}, router + noStep + "Internet 15.0 ms 165.0 ms 0.0%\nPing rose by 150 ms. " + after},
		{"provider answers 3 of 8 busy pings", func(f *fndlagHostileNet) {
			busyLine(f)
			f.set(1, 50, 75, fndlagHostileLost) // 5 of 60
		}, router + "Provider 8.0 ms 158.0 ms 8.3%\nInternet 15.0 ms 165.0 ms 0.0%\nPing rose by 150 ms. " + line},
		{"router a little slower than the whole way", func(f *fndlagHostileNet) {
			f.set(0, lagQuiet, lagPings, 113*ms) // 80 * 1.25 + 10 more
			f.set(1, lagQuiet, lagPings, 88*ms)
			f.set(2, lagQuiet, lagPings, 95*ms)
		}, "Router 3.0 ms 113.0 ms 0.0%\nProvider 8.0 ms 88.0 ms 0.0%\nInternet 15.0 ms 95.0 ms 0.0%\nPing rose by 80 ms. " + home},
		{"provider much slower than the whole way", func(f *fndlagHostileNet) {
			f.set(1, lagQuiet, lagPings, 119*ms)
			f.set(2, lagQuiet, lagPings, 95*ms)
		}, router + "Provider 8.0 ms 119.0 ms 0.0%\nInternet 15.0 ms 95.0 ms 0.0%\nPing rose by 80 ms. " + after},
		{"each step loses its own share", func(f *fndlagHostileNet) {
			f.set(0, 100, 130, fndlagHostileLost) // 30 of 300
			f.set(1, 100, 115, fndlagHostileLost) // 3 of 60
			f.set(2, 100, 103, fndlagHostileLost) // 3 of 300
		}, "Router 3.0 ms 3.0 ms 10.0%\nProvider 8.0 ms 8.0 ms 5.0%\nInternet 15.0 ms 15.0 ms 1.0%\n" + little},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := fndlagHostileCalm()
			c.harm(f)
			if got := fndlagHostileResult(t, f); got != c.want {
				t.Errorf("got:\n%s\nwant:\n%s", got, c.want)
			}
		})
	}
}

// Few pings come back for a while. That must not hide the delay in all the others.
func TestHostileHeavyLossKeepsResult_fndlag(t *testing.T) {
	f := fndlagHostileCalm()
	f.set(2, lagQuiet, lagPings, 200*time.Millisecond)
	f.set(2, 70, 170, fndlagHostileLost)
	for i := 102; i <= 138; i += 3 {
		f.rtt[2][i] = 400 * time.Millisecond
	}
	got := fndlagHostileResult(t, f)
	// 200 ms if those few answers don't count, 400 ms if they do.
	if !strings.Contains(got, "Ping rose by 185 ms. ") && !strings.Contains(got, "Ping rose by 385 ms. ") {
		t.Errorf("213 of 300 pings were answered, most of them 185 ms late, but got:\n%s", got)
	}
}

func TestHostileNoWayOut_fndlag(t *testing.T) {
	f := fndlagHostileCalm()
	f.network0 = network{offline: true}
	out, err := fndlagHostileShow(t, f, 0)
	if err == nil || err.Error() != "this computer has no network at all" || out != "" {
		t.Errorf("error %v, printed %q", err, out)
	}
	if len(f.tried)+f.searched+f.finished > 0 {
		t.Errorf("still asked: services %v, provider %d times, %d pings", f.tried, f.searched, f.finished)
	}
}

func TestHostileSilentInternet_fndlag(t *testing.T) {
	f := fndlagHostileCalm()
	f.deaf = math.MaxInt
	out, err := fndlagHostileShow(t, f, 0)
	if err == nil || err.Error() != "the internet doesn't answer pings, so there is nothing to compare" || out != "" {
		t.Errorf("error %v, printed %q", err, out)
	}
	if want := []int{0, 1, 2, 0, 1, 2}; !slices.Equal(f.tried, want) {
		t.Errorf("tried services %v, want %v", f.tried, want)
	}
}

// Only the very last try is answered. All pings must then go to that service, as
// others are nearer or farther.
func TestHostileLastServiceAnswers_fndlag(t *testing.T) {
	f := fndlagHostileCalm()
	f.deaf = 5
	if out, err := fndlagHostileShow(t, f, 0); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if want := slices.Repeat([]string{"2 false"}, lagPings); !slices.Equal(f.asked[2], want) {
		t.Errorf("asked %d times: %q", len(f.asked[2]), slices.Compact(f.asked[2]))
	}
}

// Routers limit how many expired pings they answer, so the provider gets one a second.
func TestHostileAsksNoMoreThanAllowed_fndlag(t *testing.T) {
	f := fndlagHostileCalm()
	f.provider = farthest
	if out, err := fndlagHostileShow(t, f, 0); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	for i, want := range [][]string{slices.Repeat([]string{"192.168.1.1 false"}, 300), slices.Repeat([]string{"6"}, 60), slices.Repeat([]string{"0 false"}, 300)} {
		if !slices.Equal(f.asked[i], want) {
			t.Errorf("step %d was asked %d times for %q, want %d times for %q", i, len(f.asked[i]), slices.Compact(f.asked[i]), len(want), want[0])
		}
	}
}

// Without an address there is nobody to ask, and a VPN hides the provider.
func TestHostileStepsThatDontExist_fndlag(t *testing.T) {
	for _, c := range []struct {
		name string
		net  network
		at   int
		want [3]int // pings to each step
		find int
	}{
		{"no router found", network{}, 3, [3]int{0, 60, 300}, 1},
		{"provider at a negative step", network{router: netip.MustParseAddr("10.0.0.1")}, -1, [3]int{300, 0, 300}, 1},
		{"VPN", network{router: netip.MustParseAddr("10.0.0.1"), vpn: true}, 3, [3]int{300, 0, 300}, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := fndlagHostileCalm()
			f.network0, f.provider = c.net, c.at
			out := fndlagHostileResult(t, f)
			if got := [3]int{len(f.asked[0]), len(f.asked[1]), len(f.asked[2])}; got != c.want || f.searched != c.find {
				t.Errorf("pings %v, want %v; looked for the provider %d times, want %d", got, c.want, f.searched, c.find)
			}
			for i, name := range []string{"Router", "Provider", "Internet"} {
				if got := strings.Contains(out, name+" can't be measured"); got != (c.want[i] == 0) {
					t.Errorf("%s can't be measured: %v, after %d pings\n%s", name, got, c.want[i], out)
				}
			}
		})
	}
}

// Answers come back after later pings were sent, and the last ones after the minute.
func TestHostileLateAnswers_fndlag(t *testing.T) {
	f := fndlagHostileCalm()
	f.slowly = true
	f.set(2, lagQuiet, lagPings, 950*time.Millisecond)
	got := fndlagHostileResult(t, f)
	if !strings.Contains(got, "Internet 15.0 ms 950.0 ms 0.0%\nPing rose by 935 ms. ") {
		t.Errorf("got:\n%s", got)
	}
}

func TestHostileStopped_fndlag(t *testing.T) {
	for _, c := range []struct {
		name  string
		after time.Duration
		want  int // pings to the internet
		out   string
	}{
		{"before it began", -1, 1, "Measuring the quiet connection. Leave it alone for 10 seconds.\n"},
		{"halfway, with pings under way", 30*time.Second + 50*time.Millisecond, 151,
			"Measuring the quiet connection. Leave it alone for 10 seconds.\nNow start a speed test, on any device at home. This takes 50 seconds.\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := fndlagHostileCalm()
			f.slowly = true
			f.set(2, 0, lagPings, fndlagHostileLost)
			out, err := fndlagHostileShow(t, f, c.after)
			if err == nil || err.Error() != "stopped before the end" || out != c.out {
				t.Errorf("error %v, printed:\n%s", err, out)
			}
			if started := len(f.asked[0]) + len(f.asked[1]) + len(f.asked[2]); len(f.asked[2]) != c.want || f.finished != started {
				t.Errorf("%d pings to the internet, want %d; %d of all %d had finished", len(f.asked[2]), c.want, f.finished, started)
			}
		})
	}
}

var fndlagHostileRow = regexp.MustCompile(`^(Router|Provider|Internet) (?:can't be measured|(\d+\.\d) ms (\d+\.\d) ms (\d+\.\d)%)$`)

// Whatever the network does, the words must agree with the numbers above them.
func TestHostileWordsMatchNumbers_fndlag(t *testing.T) {
	for seed := range uint64(24) {
		r := rand.New(rand.NewPCG(seed, 1))
		f := fndlagHostileCalm()
		if r.IntN(5) == 0 {
			f.network0.router = netip.Addr{}
		}
		f.provider = r.IntN(4)
		for i := range f.rtt {
			for at := 0; at < lagPings; {
				length, lost, slow := 1+r.IntN(100), r.Float64()*r.Float64()*1.2, r.Float64()*400
				for ; length > 0 && at < lagPings; at, length = at+1, length-1 {
					f.rtt[i][at] = time.Duration(slow * (1 + r.Float64()) * float64(time.Millisecond))
					if r.Float64() < lost {
						f.rtt[i][at] = fndlagHostileLost
					}
				}
			}
		}
		out := fndlagHostileResult(t, f)
		lines := strings.Split(out, "\n")
		if len(lines) != 4 {
			t.Fatalf("seed %d: not 3 steps and a sentence:\n%s", seed, out)
		}
		var row []string
		for i, name := range []string{"Router", "Provider", "Internet"} {
			row = fndlagHostileRow.FindStringSubmatch(lines[i])
			if row == nil || row[1] != name {
				t.Fatalf("seed %d: bad line %q", seed, lines[i])
			}
			if gone, _ := strconv.ParseFloat(row[4], 64); gone > 100 {
				t.Errorf("seed %d: %q", seed, lines[i])
			}
		}
		if row[2] == "" {
			if want := "Too many pings to the internet got lost to say more."; lines[3] != want {
				t.Errorf("seed %d: internet not measured, but %q", seed, lines[3])
			}
			continue
		}
		quiet, _ := strconv.ParseFloat(row[2], 64)
		busy, _ := strconv.ParseFloat(row[3], 64)
		rose := max(0, busy-quiet)
		var said float64
		if _, err := fmt.Sscanf(lines[3], "Ping rose by %f ms", &said); err != nil || math.Abs(said-rose) > 0.65 {
			t.Errorf("seed %d: rose by %.1f, but %q", seed, rose, lines[3])
		}
		if little := strings.Contains(lines[3], "That is little"); math.Abs(rose-60) > 0.2 && little != (rose < 60) {
			t.Errorf("seed %d: rose by %.1f, but %q", seed, rose, lines[3])
		}
	}
}

// Delay in one place is blamed on that place, with jitter and lost pings everywhere.
func TestHostileNoiseDoesntMoveBlame_fndlag(t *testing.T) {
	for seed := range uint64(21) {
		r := rand.New(rand.NewPCG(seed, 2))
		where := int(seed % 3)
		delay, from := 100+r.Float64()*800, lagQuiet+r.IntN(200)
		f := fndlagHostileCalm()
		for i := range f.rtt {
			for at := range f.rtt[i] {
				rtt := []float64{3, 8, 15}[i] + r.Float64()*5
				if i >= where && at >= from && at < from+50 {
					rtt += delay
				}
				f.rtt[i][at] = time.Duration(rtt * float64(time.Millisecond))
				if r.Float64() < 0.08 {
					f.rtt[i][at] = fndlagHostileLost
				}
			}
		}
		out := fndlagHostileResult(t, f)
		if want := []string{"between this computer and the router", "on the line to your provider.", "in the provider's network or beyond"}[where]; !strings.Contains(out, "Most of it builds up "+want) {
			t.Errorf("seed %d: %.0f ms from ping %d, want %q in:\n%s", seed, delay, from, want, out)
		}
	}
}

// A step that wasn't measured must not be used as evidence.
func TestHostileNoBlameWithoutEvidence_fndlag(t *testing.T) {
	for seed := range uint64(21) {
		r := rand.New(rand.NewPCG(seed, 3))
		f := fndlagHostileCalm()
		hidden := int(seed % 3) // router, provider or both
		added := 0.0
		for i := range f.rtt {
			added += 60 + r.Float64()*200*float64(r.IntN(3))
			f.set(i, lagQuiet, lagPings, time.Duration(added*float64(time.Millisecond)))
			if i < 2 && (hidden == 2 || hidden == i) {
				f.set(i, 0, lagPings, fndlagHostileLost)
			}
		}
		out := fndlagHostileResult(t, f)
		never := [][]string{
			{"between this computer", "Most of it builds up on the line", "after your router"},
			{"Most of it builds up on the line", "provider's network or beyond", "at home or on the line"},
			{"Most of it"},
		}[hidden]
		for _, claim := range never {
			if strings.Contains(out, claim) {
				t.Errorf("seed %d: nobody can know %q:\n%s", seed, claim, out)
			}
		}
	}
}

// fndlagHostileStart runs a command that only reads files, and returns what it prints.
func fndlagHostileStart(t *testing.T, args ...string) (string, error) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "printed")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	stdout, stderr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = f, f
	defer func() { os.Stdout, os.Stderr = stdout, stderr }()
	err = start(args)
	f.Close()
	b, readErr := os.ReadFile(path)
	if readErr != nil {
		t.Fatal(readErr)
	}
	return string(b), err
}

// fndlagHostileLog writes a log that ends with one good outage and hour.
func fndlagHostileLog(t *testing.T, before string) (dir string, o outage, h hour) {
	t.Helper()
	dir = t.TempDir()
	h = hour{At: at(time.Now().Add(-2 * time.Hour)), Watched: 3_600_000, Rounds: 1800, Router: 1800, Provider: 1800, RouterPing: 3, InternetPing: 20}
	o = outage{Start: h.At + 1000, End: h.At + 66_000, Fault: onLine}
	a, _ := json.Marshal(entry{Outage: &o})
	b, _ := json.Marshal(entry{Hour: &h})
	log := fmt.Sprintf("%s\n%s\n%s\n", before, a, b)
	if err := os.WriteFile(filepath.Join(dir, logName), []byte(log), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir, o, h
}

func TestHostileArguments_fndlag(t *testing.T) {
	dir := t.TempDir()
	for _, c := range []struct {
		name string
		args []string
		want string
	}{
		{"no days", []string{"report", "-dir", dir, "-days=0"}, "-days must be at least 1"},
		{"escape codes", []string{"report", "-dir", dir, "\x1b[2J"}, `unexpected argument "\x1b[2J"`},
		{"address without https", []string{"report", "-dir", dir, "-site=example.com/healthz"}, `"example.com/healthz" isn't a web address`},
		{"address of another kind", []string{"report", "-dir", dir, "-site=ftp://example.com/"}, `"ftp://example.com/" isn't a web address`},
		{"address without a name", []string{"report", "-dir", dir, "-site=https:///healthz"}, `"https:///healthz" isn't a web address`},
		{"address with a second line", []string{"report", "-dir", dir, "-site=https://example.com/\nExecStart=/bin/sh"}, `"https://example.com/\nExecStart=/bin/sh" isn't a web address`},
	} {
		t.Run(c.name, func(t *testing.T) {
			if out, err := fndlagHostileStart(t, c.args...); err == nil || err.Error() != c.want {
				t.Errorf("%q: error %v, want %s; printed:\n%s", c.args, err, c.want, out)
			}
		})
	}
}

func TestHostileAddressOnlyAPort_fndlag(t *testing.T) {
	if out, err := fndlagHostileStart(t, "report", "-dir", t.TempDir(), "-site=https://:443/"); err == nil || err.Error() != `"https://:443/" isn't a web address` {
		t.Errorf("error %v, printed:\n%s", err, out)
	}
}

func TestHostileOddAddressesWork_fndlag(t *testing.T) {
	dir := t.TempDir()
	for _, site := range []string{"HTTPS://EXAMPLE.COM", "http://[::1]:8080/healthz", "https://bücher.example/ü?q=“x”", "http://192.168.1.5"} {
		out, err := fndlagHostileStart(t, "report", "-dir", dir, "-site", site)
		if want := "Nothing recorded in this period. Start watching with: finder run\n\nThis home isn't paired with a site.\nVersion that made this report: development build.\n"; err != nil || out != want {
			t.Errorf("%q: error %v, printed %q", site, err, out)
		}
	}
}

func TestHostileManyDays_fndlag(t *testing.T) {
	dir, _, _ := fndlagHostileLog(t, "")
	out, err := fndlagHostileStart(t, "report", "-dir", dir, "-days=200000")
	if err == nil && !strings.HasPrefix(out, "Watched for 1 h since ") {
		t.Errorf("neither an error nor the results:\n%s", out)
	}
}

func TestHostileLog_fndlag(t *testing.T) {
	for _, c := range []struct{ name, before string }{
		{"wrong types and half lines", `{"hour":{"at":1` + "\n" + `{"hour":{"at":"now","rounds":"9"}}` + "\n[]\n7\n" + `{"outage":[1,2]}` + "\n" + `{"hour":{"at":1e999,"rounds":1}}`},
		{"impossible values", fmt.Sprintf(`{"hour":null,"outage":null}
{"hour":{"at":%[1]d,"rounds":-5,"watched":-1}}
{"hour":{"at":%[1]d,"rounds":0}}
{"outage":{"start":%[1]d,"end":1,"fault":"home"}}
{"outage":{"start":-9,"end":%[1]d,"fault":"home"}}`, time.Now().UnixMilli())},
		{"zero bytes, bad UTF-8 and endless brackets", strings.Repeat("\x00", 4096) + "\n\xff\xfe\xc0\n" + strings.Repeat("[", 60_000)},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir, o, h := fndlagHostileLog(t, c.before)
			if err := os.WriteFile(filepath.Join(dir, nowName), []byte(`{"hour":{"at":`), 0o600); err != nil {
				t.Fatal(err)
			}
			out, err := fndlagHostileStart(t, "export", "-dir", dir, "-o=-")
			var r results
			if e := json.Unmarshal([]byte(out), &r); err != nil || e != nil {
				t.Fatalf("export: %v; reading it: %v\n%.300s", err, e, out)
			}
			if !reflect.DeepEqual(r.Outages, []outage{o}) || !reflect.DeepEqual(r.Hours, []hour{h}) {
				t.Errorf("got  %+v %+v\nwant %+v %+v", r.Outages, r.Hours, o, h)
			}
		})
	}
}

// After a power cut, a file can end in a block of zeros.
func TestHostileLongDamagedLine_fndlag(t *testing.T) {
	dir, _, _ := fndlagHostileLog(t, strings.Repeat("\x00", 70_000))
	out, err := fndlagHostileStart(t, "report", "-dir", dir)
	if err != nil || !strings.HasPrefix(out, "Watched for 1 h since ") {
		t.Errorf("error %v, printed:\n%s", err, out)
	}
	_, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatalf("watching can't start again: %v", err)
	}
	unlock()
}

// Results may come from a newer finder, or from someone who wants to mess up the terminal.
func TestHostileUnknownFault_fndlag(t *testing.T) {
	start := at(time.Now().Add(-time.Hour))
	dir, _, _ := fndlagHostileLog(t, fmt.Sprintf(`{"outage":{"start":%d,"end":%d,"fault":"\u001b[2Jgone"}}`, start, start+5000))
	out, err := fndlagHostileStart(t, "report", "-dir", dir)
	if err != nil || strings.Contains(out, "\x1b") || !regexp.MustCompile(`(?m)^Unclear +1   5 s$`).MatchString(out) {
		t.Errorf("error %v, printed:\n%q", err, out)
	}
}

func TestHostileUnreadableLog_fndlag(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, logName), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, command := range []string{"report", "export"} {
		out, err := fndlagHostileStart(t, command, "-dir", dir, "-o=-")
		if err == nil || !strings.Contains(err.Error(), logName) || out != "" {
			t.Errorf("%s: error %v, printed %q; want an error that names the file", command, err, out)
		}
	}
}

func TestHostileExport_fndlag(t *testing.T) {
	const old = `{"app":"speedtest-finder","old":true}`
	t.Run("nothing recorded keeps the old file", func(t *testing.T) {
		file := filepath.Join(t.TempDir(), "old.json")
		os.WriteFile(file, []byte(old), 0o600)
		dir := filepath.Join(t.TempDir(), "never made")
		_, err := fndlagHostileStart(t, "export", "-dir", dir, "-o", file)
		if err == nil || err.Error() != "nothing recorded yet" {
			t.Errorf("error %v", err)
		}
		if b, _ := os.ReadFile(file); string(b) != old {
			t.Errorf("the old file is now %q", b)
		}
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Errorf("reading created the folder: %v", err)
		}
	})
	t.Run("blocked storage keeps the old file", func(t *testing.T) {
		dir, _, _ := fndlagHostileLog(t, "")
		file := filepath.Join(t.TempDir(), "old.json")
		os.WriteFile(file, []byte(old), 0o600)
		os.Mkdir(file+".new", 0o700) // so that nothing can be written there
		out, err := fndlagHostileStart(t, "export", "-dir", dir, "-o", file)
		if err == nil || out != "" {
			t.Errorf("error %v, printed %q", err, out)
		}
		if b, _ := os.ReadFile(file); string(b) != old {
			t.Errorf("the old file is now %q", b)
		}
	})
	t.Run("replaces a longer file and leaves the log alone", func(t *testing.T) {
		dir, o, _ := fndlagHostileLog(t, `{"half`)
		before, _ := os.ReadFile(filepath.Join(dir, logName))
		file := filepath.Join(t.TempDir(), "naïve \U0001F4C8.json")
		os.WriteFile(file, bytes.Repeat([]byte("x"), 50_000), 0o600)
		out, err := fndlagHostileStart(t, "export", "-dir", dir, "-o", file)
		if err != nil || out != "Wrote "+file+"\n" {
			t.Errorf("error %v, printed %q", err, out)
		}
		b, _ := os.ReadFile(file)
		var r results
		if err := json.Unmarshal(b, &r); err != nil || !slices.Equal(r.Outages, []outage{o}) {
			t.Errorf("reading it: %v, %+v", err, r.Outages)
		}
		if after, _ := os.ReadFile(filepath.Join(dir, logName)); !bytes.Equal(before, after) {
			t.Errorf("the log was changed to:\n%s", after)
		}
	})
}
