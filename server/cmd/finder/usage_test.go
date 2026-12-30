package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/netip"
	"os"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// fakeCounter counts what a home uses, on a made-up clock.
type fakeCounter struct {
	mu       sync.Mutex
	rate     func(t time.Duration) (down, up float64) // Mbps, in each second
	begun    time.Time
	counted  time.Duration
	down, up float64 // bytes
	bits32   bool
	broken   func(t time.Duration) error
	slow     time.Duration
	reads    int
}

func (c *fakeCounter) add(down, up float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.down, c.up = c.down+down, c.up+up
}

func (c *fakeCounter) read(context.Context) (uint64, uint64, bool, error) {
	time.Sleep(c.slow)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.reads++
	now := time.Since(c.begun)
	if c.broken != nil {
		if err := c.broken(now); err != nil {
			return 0, 0, false, err
		}
	}
	for ; c.counted < now; c.counted += time.Second {
		d, u := c.rate(c.counted)
		c.down, c.up = c.down+d*125_000, c.up+u*125_000
	}
	down, up := uint64(c.down), uint64(c.up)
	if c.bits32 {
		down, up = uint64(uint32(down)), uint64(uint32(up))
	}
	return down, up, false, nil
}

func tested(now time.Time, down, up float64) speedTest {
	return speedTest{At: at(now), Down: down, Up: up, Ping: 10, Data: 1e6, Home: "quiet", Counter: "ok"}
}

func TestCompareReadings(t *testing.T) {
	const gb4 = 1 << 32
	now := time.Now()
	r := func(seconds float64, down, up uint64) reading {
		return reading{at: now.Add(time.Duration(seconds * float64(time.Second))), down: down, up: up}
	}
	for name, c := range map[string]struct {
		line  float64 // 0 without a test
		rs    []reading
		bytes float64 // of the last interval; -1 if it isn't known
	}{
		"steady":                       {100, []reading{r(0, 1000, 1000), r(10, 2000, 1500)}, 1000},
		"32 bits start over at 1 Gbps": {1000, []reading{r(0, gb4-250e6, 5), r(10, 1000e6, 9)}, 1250e6},
		"and without a test":           {0, []reading{r(0, gb4-250e6, 5), r(10, 1000e6, 9)}, 1250e6},
		"exactly at its end":           {1000, []reading{r(0, gb4-1, 5), r(10, 0, 9)}, 1},
		"restarted, one shows it":      {100, []reading{r(0, 3e9, 5e6), r(10, 5000, 6e6)}, -1},
		"restarted without a test":     {0, []reading{r(0, 1e9, 5e6), r(10, 5000, 6e6)}, -1},
		"both start over":              {0, []reading{r(0, gb4-10, gb4-10), r(10, 10, 10)}, -1},
		"64 bits never start over":     {1000, []reading{r(0, gb4+5, 5), r(10, 5, 9)}, -1},
		"stands still":                 {100, []reading{r(0, 1000, 1000), r(10, 1000, 1000)}, -1},
		"one way stands still":         {100, []reading{r(0, 1000, 1000), r(10, 2000, 1000)}, -1},
		"catches up":                   {100, []reading{r(0, 1000, 1000), r(10, 1000, 1000), r(20, 9e6, 9e6)}, -1},
		"works again":                  {100, []reading{r(0, 1, 1), r(10, 1, 1), r(20, 9, 9), r(30, 19, 29)}, 10},
		"beyond the line":              {100, []reading{r(0, 0, 0), r(10, 200e6, 5)}, -1},
		"just within":                  {100, []reading{r(0, 0, 0), r(10, 180e6, 5)}, 180e6},
		"a gap":                        {100, []reading{r(0, 0, 0), r(20, 5, 5)}, -1},
		"the clock was set back":       {100, []reading{r(0, 0, 0), r(-3600, 5, 5)}, -1},
		"asked twice at once":          {100, []reading{r(0, 0, 0), r(0, 5, 5)}, -1},
	} {
		b := &beside{}
		m := &meter{b: b}
		if c.line > 0 {
			b.past.add(tested(now, c.line, c.line))
		}
		for i := range c.rs {
			c.rs[i].wide = c.rs[i].down > math.MaxUint32 // as poll does
			m.news()
			m.take(c.rs[i])
		}
		got := -1.0
		if n := m.news(); len(n) == 1 {
			got = n[0].down
		}
		if got != c.bytes {
			t.Errorf("%s: %v, want %v", name, got, c.bytes)
		}
	}
}

// A share of the line needs a line, and a counter that noticed our last test.
func TestShareOfTheLine(t *testing.T) {
	now := time.Now()
	old, missed, unsure := tested(now.Add(-31*24*time.Hour), 100, 10), tested(now, 100, 10), tested(now, 100, 10)
	missed.Counter, unsure.Counter = "missed", ""
	for name, c := range map[string]struct {
		tests []speedTest
		want  float64
	}{
		"none":                {nil, -1},
		"too old":             {[]speedTest{old}, -1},
		"known":               {[]speedTest{tested(now, 100, 10)}, 0.5},
		"the best counts":     {[]speedTest{tested(now, 200, 10), tested(now, 100, 20)}, 0.25},
		"missed":              {[]speedTest{tested(now, 100, 10), missed}, -1},
		"noticed again":       {[]speedTest{missed, tested(now, 100, 10)}, 0.5},
		"nobody looked since": {[]speedTest{tested(now, 100, 10), unsure}, 0.5},
		"nobody ever looked":  {[]speedTest{unsure}, -1},
	} {
		m := &meter{b: &beside{}}
		m.b.past.add(c.tests...)
		m.take(reading{at: now})
		m.take(reading{at: now.Add(10 * time.Second), down: 12.5e6, up: 6.25e6}) // 10 and 5 Mbps
		n := m.news()
		if len(n) != 1 || math.Abs(n[0].share-c.want) > 1e-9 {
			t.Errorf("%s: %+v, want %v", name, n, c.want)
		}
	}
}

// alongside watches a made-up home with a router that counts.
func alongside(t *testing.T, f *fakeNet, c *fakeCounter, length time.Duration, past ...speedTest) (n notes) {
	synctest.Test(t, func(t *testing.T) {
		f.start = time.Now()
		b := &beside{}
		for i := range past {
			past[i].At = at(f.start)
		}
		b.past.add(past...)
		var jobs []func(context.Context)
		if c != nil {
			c.begun = f.start
			b.meter = &meter{b: b, say: n.say, find: func(context.Context, netip.Addr) (trafficCounter, error) { return c, nil }}
			jobs = append(jobs, b.meter.run)
		}
		ctx, cancel := context.WithTimeout(t.Context(), length)
		defer cancel()
		watchBeside(ctx, f, &n, openAlerts(t.TempDir(), n.say), true, b, jobs...)
		time.Sleep(2 * slowWait)
	})
	return n
}

// lagging makes pings slow in the first 6 minutes of each hour.
func lagging(f *fakeNet) (slow [4]float64) {
	if time.Since(f.start)%time.Hour < 6*time.Minute {
		slow[1] = 100
	}
	return slow
}

func TestWasItUs(t *testing.T) {
	// The made-up clock begins at a full hour. The home is busy in the slow time of the
	// first hour, quiet in the second and fifth, in between in the third, and the
	// router doesn't answer in the fourth.
	rate := func(t time.Duration) (float64, float64) {
		switch {
		case t < 6*time.Minute:
			return 90, 1
		case t > 2*time.Hour && t < 2*time.Hour+6*time.Minute:
			return 20, 1
		}
		return 1, 0.1
	}
	c := &fakeCounter{rate: rate, bits32: true, broken: func(t time.Duration) error {
		if t > 3*time.Hour && t < 3*time.Hour+20*time.Minute {
			return errors.New("no answer")
		}
		return nil
	}}
	n := alongside(t, &fakeNet{slow: lagging}, c, 5*time.Hour-time.Second, tested(time.Now(), 100, 20))
	if len(n.outages) != 0 || len(n.hours) != 5 {
		t.Fatalf("%d outages, %d hours", len(n.outages), len(n.hours))
	}
	for i, want := range []struct{ known, down, busy, slow, slowBusy, slowQuiet float64 }{
		{3580, 4342, 350, 180, 180, 0}, {3600, 450, 0, 180, 0, 180}, {3600, 900 + 405, 0, 180, 0, 0}, {2400, 300, 0, 0, 0, 0},
	} {
		u := n.hours[i].Use
		if math.Abs(u[useKnown]-want.known) > 40 || math.Abs(u[useDown]-want.down) > 50 || math.Abs(u[useBusy]-want.busy) > 15 ||
			math.Abs(u[useSlow]-want.slow) > 25 || math.Abs(u[useSlowBusy]-want.slowBusy) > 25 || math.Abs(u[useSlowQuiet]-want.slowQuiet) > 25 || u[useJudged] != u[useKnown] {
			t.Errorf("hour %d: %v, want about %v", i, u, want)
		}
		if known := time.Duration(u[useKnown]) * time.Second; known > n.hours[i].Watched.dur()+pollEvery {
			t.Errorf("hour %d: known for %s of %s", i, known, n.hours[i].Watched.dur())
		}
		if b, _ := json.Marshal(u); len(b) > 60 {
			t.Errorf("not compact: %s", b)
		}
	}
	var out strings.Builder
	report(&out, results{Hours: n.hours}, 30, n.hours[4].At.time().Add(time.Hour))
	for _, want := range []string{
		"In 1 of 4 slow hours your home was using most of the line.\n",
		"In 2 of 4 slow hours the line was slow while your home was quiet.\n",
		"For 1 more, it isn't known what your home was using.\n",
		"Your router counted 6.",
	} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("no %q in\n%s", want, &out)
		}
	}
}

// Without a counter, or without knowing the line, nothing may sound like a quiet home.
func TestUnknownIsNeverQuiet(t *testing.T) {
	idle := func(time.Duration) (float64, float64) { return 0.01, 0.01 }
	still := func(time.Duration) (float64, float64) { return 0, 0 }
	halfHour := func(t time.Duration) (float64, float64) { // counts for 40 of 60 minutes only
		if t%time.Hour > 40*time.Minute {
			return 0, 0
		}
		return 1, 1
	}
	missed := tested(time.Now(), 100, 20)
	missed.Counter = "missed"
	good := tested(time.Now(), 100, 20)
	for name, c := range map[string]struct {
		counter *fakeCounter
		past    []speedTest
		use     bool
	}{
		"no counter":           {nil, []speedTest{good}, false},
		"never tested":         {&fakeCounter{rate: idle}, nil, true},
		"missed our test":      {&fakeCounter{rate: idle}, []speedTest{missed}, true},
		"stands still":         {&fakeCounter{rate: still}, []speedTest{good}, false},
		"known for 40 minutes": {&fakeCounter{rate: halfHour}, []speedTest{good}, true},
		"too slow to answer":   {&fakeCounter{rate: idle, slow: 4 * time.Second}, []speedTest{good}, false},
	} {
		t.Run(name, func(t *testing.T) {
			n := alongside(t, &fakeNet{slow: lagging}, c.counter, 3*time.Hour-time.Second, c.past...)
			for _, h := range n.hours {
				if (h.Use != use{}) != c.use {
					t.Errorf("use %v", h.Use)
				}
				if b, _ := json.Marshal(h); strings.Contains(string(b), `"use"`) != c.use {
					t.Errorf("%s", b)
				}
			}
			var out strings.Builder
			report(&out, results{Hours: n.hours}, 30, n.hours[len(n.hours)-1].At.time().Add(time.Hour))
			if strings.Contains(out.String(), "quiet") || strings.Contains(out.String(), "your home was") || !strings.Contains(out.String(), "often come from big downloads") {
				t.Errorf("says\n%s", &out)
			}
		})
	}
}

// A slow router takes nothing from the checks, and one that is gone is looked for again.
func TestASlowOrLostCounter(t *testing.T) {
	c := &fakeCounter{rate: func(time.Duration) (float64, float64) { return 5, 5 }, slow: 2900 * time.Millisecond}
	with := alongside(t, &fakeNet{}, c, 30*time.Minute)
	without := alongside(t, &fakeNet{}, nil, 30*time.Minute)
	if a, b := with.hours[0].Rounds, without.hours[0].Rounds; a < b-2 || a > b+2 {
		t.Errorf("%d rounds instead of %d", a, b)
	}
	if u := with.hours[0].Use; u[useKnown] < 1500 || math.Abs(u[useDown]-u[useKnown]*5/8) > 20 {
		t.Errorf("use %v", u)
	}
	synctest.Test(t, func(t *testing.T) {
		looked := 0
		b := &beside{}
		m := &meter{b: b, say: func(string, ...any) {}, find: func(context.Context, netip.Addr) (trafficCounter, error) {
			looked++
			return nil, errNoCounter
		}}
		ctx, cancel := context.WithTimeout(t.Context(), 24*time.Hour)
		defer cancel()
		b.online.set(time.Now(), true, netip.Addr{})
		go m.run(ctx)
		time.Sleep(time.Hour)
		if looked != 0 {
			t.Errorf("looked %d times without a router", looked)
		}
		b.online.set(time.Now(), true, netip.MustParseAddr("192.168.1.1"))
		<-ctx.Done()
		if looked < 20 || looked > 30 {
			t.Errorf("looked %d times in a day", looked)
		}
	})
}

// Hours that were watched in parts add up, and odd files don't break the report.
func TestUseInTheLog(t *testing.T) {
	dir := t.TempDir()
	s, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	now := time.Now()
	h := hour{At: at(now.Truncate(time.Hour)), Watched: 1e6, Rounds: 500, Use: use{990.1, 10.5, 1, 990.1, 20, 3, 2, 1}}
	s.hour(h)
	s.now(h)
	r, err := load(dir, now)
	if want := (use{1980.2, 21, 2, 1980.2, 40, 6, 4, 2}); err != nil || len(r.Hours) != 1 || r.Hours[0].Use != want {
		t.Errorf("%v, %v", err, r.Hours)
	}
	for _, line := range []string{`[1,2]`, `[1,2,3,4,5,6,7,8,9,10]`, `[-1e300,1,1,1,1,1,1,1]`, `[1e308,1e308,1e308,1e308,0,0,0,0]`} {
		var h hour
		if err := json.Unmarshal([]byte(`{"at":1,"rounds":400,"steps":[[400,0,50],[400,0,50],[400,0,50]],"use":`+line+`}`), &h); err != nil {
			t.Fatal(err)
		}
		h.At = at(now)
		var out strings.Builder
		report(&out, results{Hours: []hour{h, h}}, 1, now)
		if strings.Contains(out.String(), "quiet") {
			t.Errorf("%s: %s", line, &out)
		}
	}
}

func TestReadPort(t *testing.T) {
	for text, want := range map[string]int{"1000\n": 1000, "-1\n": 0, "": 0, "4294967295": 0, "fast": 0, "100": 100} {
		if got := readPort(text); got != want {
			t.Errorf("%q: %d", text, got)
		}
	}
	for port, warns := range map[int]bool{0: false, 100: true, 1000: false} {
		if got := (speedTest{Down: 94, Up: 20, Port: port}).portText() != ""; got != warns {
			t.Errorf("port %d: %v", port, got)
		}
	}
}

// What the router says is only asked for "check", and never sounds like advice to turn
// UPnP on.
type askedSteps struct {
	*fndlagRulesSteps
	counted bool
}

func (a askedSteps) counts(netip.Addr) bool { return a.counted }

func TestCheckSaysIfTheRouterCounts(t *testing.T) {
	first := publicServices[0]
	publicServices[0] = netip.MustParseAddr("127.0.0.1") // it first sends one real ping
	t.Cleanup(func() { publicServices[0] = first })
	if canPing() != nil {
		t.Skip("this system allows no pings")
	}
	for counted, want := range map[bool]string{true: "Traffic        the router counts it", false: "Traffic        the router offers no count, so what your home uses stays unknown"} {
		steps := &fndlagRulesSteps{net: network{router: netip.MustParseAddr("192.168.1.1")}, services: 3, names: true}
		out, _, err := fndlagRulesPrints(t, func() error { return check(askedSteps{steps, counted}, false) })
		if err != nil || !strings.Contains(out, "\n"+want) || strings.Contains(out, "UPnP") {
			t.Errorf("%v\n%s", err, out)
		}
	}
}

// The options must reach the installed finder on every system.
func TestInstalledWithTests(t *testing.T) {
	more := []string{"-tests=4", "-monthly-gb=0.5", "-no-router"}
	q := [][]string{append([]string{"/x", "https://x.example"}, more...)}
	if u := fndinstallRulesAsk(t, "linux", "unit(q[0], q[1], q[2:]...)", q); !strings.Contains(string(u[0]), `x.example" -tests=4 -monthly-gb=0.5 -no-router`+"\n") {
		t.Errorf("%s", u[0])
	}
	if p := fndinstallRulesAsk(t, "darwin", `plist(q[0], "me", "/d", q[1], q[2:]...)`, q); !strings.Contains(string(p[0]), "<string>-tests=4</string>\n\t\t<string>-monthly-gb=0.5</string>\n\t\t<string>-no-router</string>\n\t</array>") {
		t.Errorf("%s", p[0])
	}
	b, err := os.ReadFile("install_windows.go")
	if err != nil {
		t.Skip("needs the source")
	}
	if n := strings.Count(string(b), "args = append(args, more...)"); n != 2 { // the entry at login, and what that starts
		t.Errorf("passed on %d times on Windows", n)
	}
}
