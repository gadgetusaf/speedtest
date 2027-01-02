package main

import (
	"context"
	"fmt"
	"math"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	pollEvery  = 10 * time.Second // a 32-bit counter starts over after 34 seconds at 1 Gbps
	pollGap    = 15 * time.Second // between two readings; a longer one could hide that
	pollSlow   = 3 * time.Second  // a reading that takes longer can't be placed in time
	pollFails  = 6                // in a row before the counter is looked for again
	searchNext = 10 * time.Minute // after no counter was found, then an hour
	searchRare = time.Hour
	lineDays   = 30 * 24 * time.Hour // how old a test may be that says what is usual

	busyShare  = 0.5
	quietShare = 0.05
	// More than this many times the line's best speed is a mistake of the counter.
	mostShare = 1.5
	// Without any test, a counter that starts over is believed up to this speed. Above it,
	// the router more likely restarted.
	wrapMost = 1250 // Mbps
	drained  = 3 * time.Second
)

// use is what the home did with its line in an hour, as eight numbers. It is left out if
// the router's counter told nothing. web/finder.ts reads it too.
//
//	0  seconds in which the counter is known. Everything below is only about those. The
//	   finder's own speed tests aren't in here, and neither is any time in which the
//	   counter stood still, started over or jumped.
//	1  MB (millions of bytes) that the home received
//	2  MB that it sent
//	3  seconds of 0 in which the line's speed was known too: the best of the finder's tests
//	   in 30 days, if the counter noticed the last of them. 4 to 7 are only about those, so
//	   if this is 0, they aren't known.
//	4  seconds with more than half of that speed in use, down or up
//	5  rounds whose ping to the internet was slow: 60 ms or more above usual, as in `steps`
//	6  those of 5 with more than half of the speed in use, down or up ("busy")
//	7  those of 5 with at most 5% in use, down and up ("quiet")
//
// 6 and 7 leave out what is in between. Each is an average over about 10 seconds. To know
// an hour, 0 or 3 must be at least 80% of the time that was watched (`watched`).
type use [8]float64

const (
	useKnown = iota
	useDown
	useUp
	useJudged
	useBusy
	useSlow
	useSlowBusy
	useSlowQuiet
)

func (u use) add(v use) use {
	for i := range u {
		u[i] = math.Round((u[i]+v[i])*10) / 10
	}
	return u
}

// beside is what the watcher, the router's counter and the speed tests tell each other.
// The methods of all of these also work without one.
type beside struct {
	online online
	ours   ours
	past   history
	meter  *meter // nil if the router shouldn't be asked
	// back is when the internet came back after a long outage, until the tester has seen it.
	back atomic.Int64
	// turn is held by whatever tests the speed, as two tests at once would slow each other.
	// It also guards the tester's plan.
	turn sync.Mutex
}

// online is how the watcher sees the connection.
type online struct {
	mu     sync.Mutex
	last   time.Time // when it looked
	since  time.Time // zero while something is wrong
	router netip.Addr
	vpn    time.Time // when traffic last went through one
}

func (o *online) set(now time.Time, ok bool, router netip.Addr) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.last, o.router = now, router; !ok {
		o.since = time.Time{}
	} else if o.since.IsZero() || o.since.After(now) {
		o.since = now
	}
}

// calm says if everything has worked for that long, until just now.
func (o *online) calm(now time.Time, long time.Duration) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return now.Sub(o.last).Abs() < pollGap && !o.since.IsZero() && now.Sub(o.since) >= long
}

// through notes if traffic goes through a VPN.
func (o *online) through(vpn bool, now time.Time) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if vpn {
		o.vpn = now
	} else if o.vpn.After(now) { // the clock was set back
		o.vpn = time.Time{}
	}
}

// tunneled says if it did at any time since then, or just before.
func (o *online) tunneled(since time.Time) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.vpn.After(since.Add(-pollGap))
}

func (o *online) home() netip.Addr {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.router
}

// ours is the finder's own speed test, whose traffic and lag aren't the home's. A test between
// a phone and this computer counts too: it can fill the Wi-Fi that this computer uses.
type ours struct {
	mu       sync.Mutex
	from, to time.Time
	stop     func() // of the one that runs
}

func (o *ours) begin(now time.Time, stop func()) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.from, o.to, o.stop = now, time.Time{}, stop
}

func (o *ours) end(now time.Time) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.to, o.stop = now, nil
}

// during says if a test ran at any time between the two, or just before.
func (o *ours) during(from, to time.Time) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return !o.from.IsZero() && !to.Before(o.from) && (o.stop != nil || from.Before(o.to.Add(drained)))
}

// halt ends a test that runs.
func (o *ours) halt() {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.stop != nil {
		o.stop()
	}
}

// history is the speed tests so far.
type history struct {
	mu    sync.Mutex
	tests []speedTest
}

func (h *history) add(t ...speedTest) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.tests = append(h.tests, t...)
	h.tests = h.tests[max(0, len(h.tests)-5000):]
}

func (h *history) recent(now time.Time) []speedTest {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.DeleteFunc(slices.Clone(h.tests), func(t speedTest) bool { return t.At < at(now.Add(-lineDays)) })
}

// line is the best speed of the last 30 days, 0 if unknown. `counted` says if the router's
// counter noticed the last test that it could have.
func (h *history) line(now time.Time) (down, up float64, counted bool) {
	for _, t := range h.recent(now) {
		down, up = max(down, t.Down), max(up, t.Up)
		if t.Counter != "" {
			counted = t.Counter == "ok"
		}
	}
	return down, up, counted
}

// reading is what the counter said at a moment.
type reading struct {
	at       time.Time
	down, up uint64
	wide     bool
}

// interval is the time between two readings, with what the home moved in it.
type interval struct {
	from, to time.Time
	down, up float64 // bytes
	// share is how much of the line's speed was in use, whichever way was busier; -1 if the
	// line's speed isn't known.
	share float64
}

// grew is how far a counter went. One of 32 bits may have started over.
func grew(a, b uint64, wide bool) (n uint64, over, ok bool) {
	switch {
	case b >= a:
		return b - a, false, true
	case wide || a > math.MaxUint32:
		return 0, false, false
	}
	return b + 1<<32 - a, true, true
}

// between compares two readings, if they can be compared at all.
func between(a, b reading) (down, up uint64, over, ok bool) {
	// Both clocks: Go's own stands still while some computers sleep, and the other may be set.
	own, wall := b.at.Sub(a.at), b.at.Round(0).Sub(a.at.Round(0))
	if wall <= 0 || wall > pollGap || (own-wall).Abs() > time.Second {
		return 0, 0, false, false
	}
	wide := a.wide || b.wide
	down, over1, ok1 := grew(a.down, b.down, wide)
	up, over2, ok2 := grew(a.up, b.up, wide)
	// Both starting over at once is a router that restarted.
	return down, up, over1 || over2, ok1 && ok2 && !(over1 && over2)
}

// meter asks the router's counter, beside everything else: a slow router never holds up
// the checks.
type meter struct {
	b    *beside
	find func(ctx context.Context, router netip.Addr) (trafficCounter, error)
	say  func(format string, args ...any)

	// Only its own goroutine uses these.
	router  netip.Addr
	counter trafficCounter
	next    time.Time // when to look for a counter again
	misses  int       // searches that found nothing
	fails   int
	told    bool
	still   bool // the counter stood still, so the next step may hold what was missed

	mu    sync.Mutex
	raw   []reading  // the last few minutes
	last  []interval // the last few
	fresh []interval // for the watcher
}

func (m *meter) run(ctx context.Context) {
	tick := time.NewTicker(pollEvery)
	defer tick.Stop()
	for ctx.Err() == nil {
		m.poll(ctx)
		select {
		case <-ctx.Done():
		case <-tick.C:
		}
	}
}

func (m *meter) poll(ctx context.Context) {
	router := m.b.online.home()
	if router != m.router {
		m.router, m.counter, m.next, m.misses = router, nil, time.Time{}, 0
		m.reset()
	}
	if !router.IsValid() {
		return
	}
	if m.counter == nil {
		now := time.Now()
		if now.Before(m.next) {
			return
		}
		c, err := m.find(ctx, router)
		if err != nil {
			m.next = now.Add(searchNext)
			if m.misses++; m.misses > 3 {
				m.next = now.Add(searchRare)
			}
			return
		}
		m.counter, m.fails, m.misses = c, 0, 0
		if !m.told {
			m.told = true
			m.say("Your router counts its traffic, which shows when your home is using the line.")
		}
	}
	before := time.Now()
	down, up, wide, err := m.counter.read(ctx)
	took := time.Since(before)
	if err != nil || took > pollSlow {
		if m.fails++; m.fails >= pollFails {
			m.counter, m.next = nil, time.Time{}
		}
		return
	}
	m.fails = 0
	m.take(reading{before.Add(took / 2), down, up, wide || down > math.MaxUint32 || up > math.MaxUint32})
}

func (m *meter) reset() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.raw, m.last, m.still = nil, nil, false
}

// take adds a reading, and what it says about the time since the last one.
func (m *meter) take(r reading) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.raw = append(m.raw, r); len(m.raw) == 1 {
		return
	}
	m.raw = m.raw[max(0, len(m.raw)-20):]
	a := m.raw[len(m.raw)-2]
	down, up, over, ok := between(a, r)
	if !ok {
		m.still = false
		return
	}
	// The finder's own pings pass the router all the time, so a counter that works always
	// moves. One that doesn't may also catch up later, all at once.
	was := m.still
	m.still = down == 0 || up == 0
	if was || m.still {
		return
	}
	i := interval{from: a.at.Round(0), to: r.at.Round(0), down: float64(down), up: float64(up), share: -1}
	if m.b.ours.during(i.from, i.to) {
		return // our own test isn't the home's use
	}
	seconds := i.to.Sub(i.from).Seconds()
	speed := func(bytes float64) float64 { return bytes * 8 / seconds / 1e6 }
	lineDown, lineUp, counted := m.b.past.line(i.to)
	if lineDown > 0 && lineUp > 0 {
		if speed(i.down) > mostShare*lineDown || speed(i.up) > mostShare*lineUp {
			// Or this computer's own port or Wi-Fi is slower than the line, and so are its tests. The
			// amount isn't believed, but a test shouldn't begin now.
			if counted {
				i.share = 1
				m.recall(i)
			}
			return
		}
		// A counter that didn't notice our own test misses others' traffic too, as in routers
		// where most of it takes a shorter way.
		if counted {
			i.share = max(speed(i.down)/lineDown, speed(i.up)/lineUp)
		}
	} else if over && max(speed(i.down), speed(i.up)) > wrapMost {
		return
	}
	m.recall(i)
	m.fresh = append(m.fresh, i)
	m.fresh = m.fresh[max(0, len(m.fresh)-1000):]
}

// recall keeps an interval for inUse. The caller holds mu.
func (m *meter) recall(i interval) {
	m.last = append(m.last, i)
	m.last = m.last[max(0, len(m.last)-10):]
}

// news returns what is new for the watcher.
func (m *meter) news() []interval {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	n := m.fresh
	m.fresh = nil
	return n
}

// inUse is the share of the line in use lately, if that is known.
func (m *meter) inUse(now time.Time) (share float64, ok bool) {
	if m == nil {
		return 0, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, i := range m.last {
		if age := now.Sub(i.to); age >= 0 && age < 3*pollEvery && i.share >= 0 {
			share = max(share, i.share)
			n++
		}
	}
	return share, n >= 2
}

// knew says if the share was known for some time lately. Then a reading may just have been missed.
func (m *meter) knew(now time.Time) bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.ContainsFunc(m.last, func(i interval) bool {
		age := now.Sub(i.to)
		return age >= 0 && age < missWait && i.share >= 0
	})
}

// across is everything the router counted from before one moment until after another.
func (m *meter) across(from, to time.Time) (down, up float64, ok bool) {
	if m == nil {
		return 0, 0, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	first := -1
	for i, r := range m.raw {
		if !r.at.After(from) {
			first = i
		}
	}
	for i := first + 1; first >= 0 && i < len(m.raw); i++ {
		d, u, _, ok := between(m.raw[i-1], m.raw[i])
		if !ok {
			return 0, 0, false
		}
		down, up = down+float64(d), up+float64(u)
		if !m.raw[i].at.Before(to) {
			return down, up, true
		}
	}
	return 0, 0, false
}

// readPort reads what Linux says about a network port. It is -1 or an error if unknown.
func readPort(text string) int {
	n, err := strconv.Atoi(strings.TrimSpace(text))
	if err != nil || n < 0 || n > 1_000_000 {
		return 0
	}
	return n
}

// mark is a ping to the internet, whose slowness is judged at the end of the hour.
type mark struct {
	way   int
	rtt   float64
	at    time.Time
	share float64 // of the line in use then; -1 if unknown
	done  bool
}

// used adds what the router counted to the hour.
func (w *watcher) used() {
	if w.beside == nil {
		return
	}
	news := w.beside.meter.news()
	if len(news) > 0 {
		w.taken = news
	}
	for _, i := range news {
		seconds := i.to.Sub(i.from).Seconds()
		w.use[useKnown] += seconds
		w.use[useDown] += i.down / 1e6
		w.use[useUp] += i.up / 1e6
		if i.share >= 0 {
			w.use[useJudged] += seconds
			if i.share > busyShare {
				w.use[useBusy] += seconds
			}
		}
		for n := range w.times.marks {
			if m := &w.times.marks[n]; !m.done && !m.at.Before(i.from) && m.at.Before(i.to) {
				m.share, m.done = i.share, true
			}
		}
	}
}

// mark notes a ping. What the router counted meanwhile may be in the hour already, as a slow round
// can take seconds.
func (w *watcher) mark(m mark) {
	for _, i := range w.taken {
		if !m.at.Before(i.from) && m.at.Before(i.to) {
			m.share, m.done = i.share, true
		}
	}
	w.times.marks = append(w.times.marks, m)
}

// slowUse counts the slow pings of the hour by what the home was doing.
func (m *timings) slowUse() (u use) {
	odd := append(m.odd(direct, throughVPN), m.odd(throughVPN, ways)...)
	var usual [ways]float64
	for i := range usual {
		usual[i] = m.usual(i)
	}
	for _, x := range m.marks {
		if x.share < 0 || odd[x.way-direct] || x.rtt < usual[x.way]+slowBy {
			continue
		}
		u[useSlow]++
		if x.share > busyShare {
			u[useSlowBusy]++
		} else if x.share <= quietShare {
			u[useSlowQuiet]++
		}
	}
	return u
}

// slowHours is what the home was doing in the hours in which pings were slow, other than
// those with the trouble between this computer and the router.
type slowHours struct {
	busy, quiet    int
	known, unknown int
	onLine         bool // every quiet one was placed between the router and the provider's network
}

func slowUse(hours, all []hour) (s slowHours) {
	judge := judges(measured(all), lag)
	s.onLine = true
	for _, h := range hours {
		p := h.Steps.where(lag, judge)
		if p == fine || p == inHome {
			continue
		}
		slow := h.Use[useSlow]
		if h.Use[useJudged]*1000 < 0.8*float64(h.Watched) || slow == 0 || slow < 0.8*float64(h.Steps[2][lag]) {
			s.unknown++
			continue
		}
		s.known++
		// Two thirds, as for placing them.
		if h.Use[useSlowBusy]*3 >= slow*2 {
			s.busy++
		} else if h.Use[useSlowQuiet]*3 >= slow*2 {
			s.quiet++
			s.onLine = s.onLine && (p == onTheLine || p == afterHome)
		}
	}
	return s
}

// useText says what the home used, and if that explains the slow hours.
func useText(hours, all []hour) (out []string) {
	var sum use
	var watched ms
	for _, h := range hours {
		sum, watched = sum.add(h.Use), watched+h.Watched
	}
	if sum[useKnown] == 0 {
		return nil
	}
	share := min(100, math.Floor(100*sum[useKnown]/max(1, watched.dur().Seconds())))
	out = append(out, fmt.Sprintf("Your router counted %s received and %s sent, in %.0f%% of the time watched and without the finder's own speed tests.", dataText(sum[useDown]), dataText(sum[useUp]), share))
	s := slowUse(hours, all)
	if s.known == 0 {
		return out
	}
	of := fmt.Sprintf("%d slow hours", s.known)
	if s.known == 1 {
		of = "1 slow hour"
	}
	if s.busy > 0 {
		out = append(out, fmt.Sprintf("In %d of %s your home was using most of the line.", s.busy, of))
	}
	if s.quiet > 0 {
		what := "the connection"
		if s.onLine {
			what = "the line"
		}
		out = append(out, fmt.Sprintf("In %d of %s %s was slow while your home was quiet.", s.quiet, of, what))
	}
	if s.unknown > 0 {
		out = append(out, fmt.Sprintf("For %d more, it isn't known what your home was using.", s.unknown))
	}
	return out
}

// dataText writes MB as people do.
func dataText(mb float64) string {
	switch {
	case mb >= 1e6:
		return fmt.Sprintf("%.1f TB", mb/1e6)
	case mb >= 1e4:
		return fmt.Sprintf("%.0f GB", mb/1e3)
	case mb >= 1e3:
		return fmt.Sprintf("%.1f GB", mb/1e3)
	}
	return fmt.Sprintf("%.0f MB", mb)
}
