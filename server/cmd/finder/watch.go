package main

import (
	"context"
	"math/bits"
	"net/netip"
	"slices"
	"sync"
	"time"
)

const (
	every      = 2 * time.Second
	everyDown  = time.Second // during an outage, to time its end
	asleep     = 10 * time.Second
	waking     = time.Minute // time to get online after starting or sleep
	slowChecks = 20 * time.Second
	rediscover = 10 * time.Minute
)

// fault is where an outage happened.
type fault string

const (
	atHome   fault = "home"    // the router didn't answer
	onLine   fault = "line"    // the router did, the provider didn't
	pastHome fault = "outside" // the router did, and the provider can't be checked
	beyond   fault = "beyond"  // the provider did, the internet didn't
	unclear  fault = "unclear" // the router can't be checked either
	lookups  fault = "dns"     // the internet worked, name lookups didn't
	siteDown fault = "site"    // the internet worked, the owner's site didn't
)

type outage struct {
	Start ms    `json:"start"`
	End   ms    `json:"end"`
	Fault fault `json:"fault"`
	// Offline means this computer had no network at all.
	Offline bool `json:"offline,omitempty"`
	VPN     bool `json:"vpn,omitempty"`
}

// hour sums up the checks in one hour.
type hour struct {
	At      ms  `json:"at"`
	Watched ms  `json:"watched"`
	Rounds  int `json:"rounds"`
	// Lost counts pings to the internet that failed while a second try worked.
	Lost int `json:"lost"`
	// Rounds in which these steps could be checked.
	Router   int `json:"router"`
	Provider int `json:"provider"`
	VPN      int `json:"vpn"`
	// Typical ping in ms; 0 if there is none.
	RouterPing   float64 `json:"routerPing"`
	InternetPing float64 `json:"internetPing"`
}

// ms is a time since 1970, or a length, in milliseconds, as the page uses.
type ms int64

func at(t time.Time) ms         { return ms(t.UnixMilli()) }
func (m ms) time() time.Time    { return time.UnixMilli(int64(m)) }
func (m ms) dur() time.Duration { return time.Duration(m) * time.Millisecond }

// habit remembers whether a step usually answers. One that doesn't can't be
// blamed when it is silent.
type habit struct {
	past uint64
	n    int
}

func (h *habit) add(ok bool) {
	h.past <<= 1
	if ok {
		h.past |= 1
	}
	h.n = min(h.n+1, 64)
}
func (h *habit) reliable() bool {
	return h.n >= 10 && bits.OnesCount64(h.past)*10 >= h.n*9
}

// open is an outage that is still going on.
type open struct {
	start   time.Time
	last    time.Time // last failure
	votes   map[fault]int
	offline bool
	vpn     bool
}

func (o *open) close(end time.Time) outage {
	// Single checks can catch a step halfway through failing, so most of them decide.
	order := []fault{atHome, onLine, beyond, pastHome, unclear, lookups, siteDown}
	worst := slices.MaxFunc(order, func(a, b fault) int { return o.votes[a] - o.votes[b] })
	return outage{Start: at(o.start), End: max(at(o.start), at(end)), Fault: worst, Offline: o.offline && worst == atHome, VPN: o.vpn}
}

// journal is told what the watcher finds.
type journal interface {
	outage(outage)
	hour(hour)
	// now is called about once a minute, so that little is lost in a power cut.
	now(hour, *outage)
	say(format string, args ...any)
}

type watcher struct {
	p       prober
	j       journal
	hasSite bool

	woke    time.Time // when it started or woke, until it is online
	lastRun time.Time
	lastOK  time.Time
	turn    int // whose turn of the public services it is

	routerAddr  netip.Addr
	router      habit
	providerAt  int // steps away; 0 if unknown
	provider    habit
	discovered  time.Time
	discovering chan int
	down        *open
	slow        [2]*slowCheck
	cur         hour
	routerPings []float64
	publicPings []float64
	saved       time.Time
}

// slowCheck is a lookup or a visit to the owner's site. These may take seconds,
// so they run beside the pings.
type slowCheck struct {
	fault  fault
	run    func() bool
	next   time.Time
	asked  time.Time
	answer chan bool
	good   time.Time // the last time it worked
	failed time.Time // about when it broke, if it has
	down   *open
}

func newWatcher(p prober, j journal, hasSite bool) *watcher {
	w := &watcher{p: p, j: j, hasSite: hasSite}
	w.slow[0] = &slowCheck{fault: lookups, run: p.lookup}
	if hasSite {
		w.slow[1] = &slowCheck{fault: siteDown, run: p.site}
	}
	return w
}

// clock leaves out Go's own clock, which stands still while some computers sleep.
func clock() time.Time { return time.Now().Round(0) }

func (w *watcher) run(ctx context.Context) {
	w.woke = clock()
	w.lastRun = w.woke
	for ctx.Err() == nil {
		start := clock()
		w.round(ctx, start)
		wait := every
		if w.down != nil || !w.woke.IsZero() {
			wait = everyDown
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait - min(wait, max(0, clock().Sub(start)))):
		}
	}
	w.stop(w.lastRun)
}

// stop ends whatever is going on where it was last seen.
func (w *watcher) stop(t time.Time) {
	w.endOutage(t)
	w.endSlow(t)
	w.endHour()
}

type seen struct {
	net              network
	router, provider bool
	public           bool
	routerRTT, rtt   time.Duration
}

// look checks every step at once.
func (w *watcher) look(second bool) seen {
	s := seen{net: w.p.network()}
	if s.net.offline {
		return s
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	wg.Go(func() { s.routerRTT, s.router = w.p.router(s.net.router, second) })
	if w.providerAt > 0 && !s.net.vpn {
		wg.Go(func() { s.provider = w.p.step(w.providerAt) })
	}
	try := []int{w.turn % len(publicServices)}
	if second {
		try = []int{0, 1, 2}
	}
	for _, i := range try {
		wg.Go(func() {
			if rtt, ok := w.p.public(i, second); ok {
				mu.Lock()
				defer mu.Unlock()
				if !s.public || rtt < s.rtt {
					s.public, s.rtt = true, rtt
				}
			}
		})
	}
	wg.Wait()
	return s
}

func (w *watcher) round(ctx context.Context, start time.Time) {
	gap := start.Sub(w.lastRun)
	if gap > asleep || gap < -asleep { // asleep, or the clock was changed
		w.stop(w.lastRun)
		w.woke = start
		w.discovered = time.Time{}
		gap = 0
	}
	w.lastRun = start
	w.turn++

	s := w.look(w.down != nil)
	first := s.public
	if !first && w.down == nil {
		// One lost ping is no outage. Give it a second, then ask everyone.
		select {
		case <-ctx.Done():
			return
		case <-time.After(start.Add(pingWait).Sub(clock())):
		}
		if clock().Sub(start) > asleep {
			return // it slept meanwhile; the next round sees the gap
		}
		s = w.look(true)
	}
	if s.net.router.IsValid() && s.net.router != w.routerAddr {
		w.routerAddr, w.router = s.net.router, habit{}
		w.providerAt, w.discovered = 0, time.Time{}
	}

	if !w.woke.IsZero() {
		if !s.public && start.Sub(w.woke) < waking {
			return // still getting online
		}
		if w.lastOK = start; !s.public {
			w.lastOK = w.woke.Add(waking)
		}
		w.woke, gap = time.Time{}, 0
	}
	w.count(start, max(0, gap), s, first)

	if !s.public {
		if w.down == nil {
			w.down = &open{start: middle(w.lastOK, start), votes: map[fault]int{}}
			w.endSlow(w.down.start)
			w.saved = time.Time{}
		}
		w.down.last = start
		f := w.blame(s)
		if w.down.votes[f]++; len(w.down.votes) == 1 && w.down.votes[f] == 1 {
			w.j.say("The internet stopped answering. %s", explain(f, s.net.vpn))
		}
		w.down.offline = w.down.offline || s.net.offline
		w.down.vpn = w.down.vpn || s.net.vpn
	} else {
		if w.down != nil {
			w.endOutage(middle(w.down.last, start))
			w.discovered = time.Time{} // the way out may have changed
		}
		w.lastOK = start
		if first { // both were asked at the same moment
			w.router.add(s.router)
			if w.providerAt > 0 && !s.net.vpn {
				w.provider.add(s.provider)
			}
		}
		w.discover(start, s.net)
		w.checkSlow(start)
	}
	if start.Sub(w.saved) >= time.Minute {
		w.saved = start
		var o *outage
		if w.down != nil {
			x := w.down.close(start)
			o = &x
		}
		w.j.now(w.summary(), o)
	}
}

func middle(a, b time.Time) time.Time { return a.Add(b.Sub(a) / 2) }

// blame decides which step broke, using only steps that normally answer.
func (w *watcher) blame(s seen) fault {
	providerKnown := w.providerAt > 0 && !s.net.vpn && w.provider.reliable()
	switch {
	case s.net.offline:
		return atHome
	case providerKnown && s.provider:
		return beyond // whatever the router says, traffic gets past it
	case s.router && providerKnown:
		return onLine
	case s.router:
		return pastHome
	case w.router.reliable():
		return atHome
	default:
		return unclear
	}
}

func (w *watcher) endOutage(t time.Time) {
	if w.down == nil {
		return
	}
	o := w.down.close(t)
	w.down = nil
	w.saved = time.Time{}
	w.j.outage(o)
}

// discover looks for the provider now and then, as routes change.
func (w *watcher) discover(now time.Time, n network) {
	if w.discovering != nil {
		select {
		case at := <-w.discovering:
			w.discovering = nil
			// Not found this once doesn't mean it moved.
			if at > 0 && at != w.providerAt {
				w.providerAt, w.provider = at, habit{}
			}
		default:
		}
		return
	}
	if n.vpn || now.Sub(w.discovered) < rediscover {
		return
	}
	w.discovered = now
	c := make(chan int, 1)
	w.discovering = c
	go func() { c <- w.p.findProvider(n.router) }()
}

// checkSlow handles lookups and the site, which only mean something while the
// internet itself works.
func (w *watcher) checkSlow(now time.Time) {
	for _, c := range w.slow {
		if c == nil {
			continue
		}
		if c.answer != nil {
			select {
			case ok := <-c.answer:
				c.answer = nil
				c.next = now.Add(slowChecks)
				if ok {
					if c.down != nil {
						w.j.outage(c.down.close(middle(c.down.last, c.asked)))
					}
					c.down, c.failed, c.good = nil, time.Time{}, c.asked
					break
				}
				c.next = now // try again at once
				if c.failed.IsZero() {
					if c.failed = c.asked; !c.good.IsZero() {
						c.failed = middle(c.good, c.asked)
					}
				} else if c.down == nil {
					c.down = &open{start: c.failed, votes: map[fault]int{c.fault: 1}}
					w.j.say("%s", explain(c.fault, false))
				}
				if c.down != nil {
					c.down.last = c.asked
				}
			default:
			}
		}
		if c.answer == nil && !now.Before(c.next) {
			c.asked = now
			answer := make(chan bool, 1)
			c.answer = answer
			run := c.run // c may be reset meanwhile
			go func() { answer <- run() }()
		}
	}
}

// endSlow forgets slow checks under way, whose failures now mean something else.
func (w *watcher) endSlow(t time.Time) {
	for _, c := range w.slow {
		if c == nil {
			continue
		}
		if c.down != nil {
			w.j.outage(c.down.close(t))
		}
		*c = slowCheck{fault: c.fault, run: c.run}
	}
}

func (w *watcher) count(now time.Time, gap time.Duration, s seen, first bool) {
	if h := at(now.Truncate(time.Hour)); h != w.cur.At {
		w.endHour()
		w.cur.At = h
	}
	c := &w.cur
	c.Watched += ms(gap.Milliseconds())
	c.Rounds++
	if s.public && !first {
		c.Lost++
	}
	if s.net.vpn {
		c.VPN++
	}
	if w.router.reliable() {
		c.Router++
	}
	if w.providerAt > 0 && !s.net.vpn && w.provider.reliable() {
		c.Provider++
	}
	if first {
		w.publicPings = append(w.publicPings, millis(s.rtt))
		if s.router {
			w.routerPings = append(w.routerPings, millis(s.routerRTT))
		}
	}
}

func millis(d time.Duration) float64 {
	return float64(d.Round(10*time.Microsecond).Microseconds()) / 1000
}

func (w *watcher) summary() hour {
	h := w.cur
	h.RouterPing, h.InternetPing = median(w.routerPings), median(w.publicPings)
	return h
}

func (w *watcher) endHour() {
	if w.cur.Rounds > 0 {
		w.j.hour(w.summary())
	}
	w.cur, w.routerPings, w.publicPings = hour{}, nil, nil
}

func median(v []float64) float64 {
	if len(v) == 0 {
		return 0
	}
	v = slices.Sorted(slices.Values(v))
	return v[len(v)/2]
}
