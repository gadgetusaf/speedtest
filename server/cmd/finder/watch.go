package main

import (
	"cmp"
	"context"
	"math/bits"
	"net/netip"
	"slices"
	"sync"
	"sync/atomic"
	"time"
)

const (
	every      = 2 * time.Second
	everyDown  = time.Second // during an outage, to time its end
	asleep     = 10 * time.Second
	slowDisk   = time.Second
	waking     = time.Minute      // time to get online after starting or sleep
	sixAlone   = 15 * time.Second // time for IPv4 to come too, before it watches only IPv6
	slowChecks = 20 * time.Second
	rediscover = 10 * time.Minute
	dozing     = 5 * time.Second  // the network may go this long before the computer sleeps
	restart    = 5 * time.Minute  // for a router to get the line back up after it answers again
	restarted  = 5 * time.Second  // this long without a router makes it a restart
	slowStart  = 30 * time.Second // after the finder's start it takes longer, as a computer needs a while to get on the network too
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
	noFour   fault = "ipv4"    // IPv4 stopped, IPv6 worked
	noSix    fault = "ipv6"    // IPv4 worked, IPv6 didn't
)

// check is what notices a fault: the pings, the lookups, the visits to the site or the checks of IPv6.
func (f fault) check() fault {
	if f == lookups || f == siteDown || f == noSix {
		return f
	}
	return ""
}

type outage struct {
	Start ms    `json:"start"`
	End   ms    `json:"end"`
	Fault fault `json:"fault"`
	// Offline means this computer had no network at all.
	Offline bool `json:"offline,omitempty"`
	VPN     bool `json:"vpn,omitempty"`
	// Elsewhere is for failed name lookups: "yes" or "no" if a public service still answered.
	Elsewhere string `json:"elsewhere,omitempty"`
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
	// OnlySix counts rounds on a connection with only IPv6, and Six checks of IPv6 beside IPv4.
	OnlySix int `json:"onlySix,omitempty"`
	Six     int `json:"six,omitempty"`
	// Typical ping in ms; 0 if there is none.
	RouterPing   float64 `json:"routerPing"`
	InternetPing float64 `json:"internetPing"`
	ProviderPing float64 `json:"providerPing,omitempty"`
	// Steps counts first pings while the internet worked, to find lag and loss.
	Steps tally `json:"steps,omitzero"`
	// Names compares the usual name service with the public ones.
	Names nameHour `json:"names,omitzero"`
	// Use is what the home did with the line, if the router counts it.
	Use use `json:"use,omitzero"`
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

// soFar also takes a step's word while it is new. That is enough to say it could be
// checked, but not to blame it.
func (h *habit) soFar() bool {
	return h.reliable() || h.n > 0 && h.n < 10 && bits.OnesCount64(h.past) == h.n
}

// silent means none of the last ten tries was answered. Even a bad connection gets
// one through, so this is a step that ignores pings, or was never tried.
func (h *habit) silent() bool { return h.past&(1<<10-1) == 0 }

// open is an outage that is still going on.
type open struct {
	start    time.Time
	last     time.Time // last failure
	tried    time.Time // when its last ping left
	votes    map[fault]int
	took     map[fault]time.Duration // how long it was each, as some checks take longer than others
	offline  int                     // checks in which this computer had no network
	online   time.Time               // the first check since then in which it had one
	sixSince time.Time               // since then IPv6 works, and IPv4 isn't there yet
	router   netip.Addr              // as it began
	vpn      bool
	// If the checks blamed the home first, and when one no longer did.
	homeFirst bool
	gone      time.Time // the last ping at home without an answer before that
	past      time.Time
	came      time.Time // as in watcher
	// If a public name service still answered, once that is known.
	elsewhere chan bool
	helped    string
}

func (o *open) vote(f fault, now time.Time) {
	o.votes[f]++
	if o.took == nil {
		o.took = map[fault]time.Duration{}
	}
	o.took[f] += max(0, now.Sub(later(o.start, o.last)))
	o.last = now
	if !o.past.IsZero() {
		return
	}
	if f == atHome {
		o.homeFirst, o.gone = true, later(now, o.tried)
	} else {
		o.past = now
	}
}

// restarting means the router was gone, came back, and then needed a while to get
// online. That isn't the provider's doing.
func (o *open) restarting() bool {
	if !o.came.IsZero() && o.last.Sub(o.came) < restart {
		return true
	}
	return o.homeFirst && !o.past.IsZero() && o.gone.Sub(o.start) >= restarted && o.last.Sub(o.past) < restart
}

// lost is when the last ping without an answer left, before the one at `back` that got one.
// A look during an outage takes seconds, and pings each second.
func (o *open) lost(start, back time.Time) time.Time {
	switch {
	case back.Sub(start) > pingWait/2: // one before it, in the same look, wasn't answered
		return later(start, back.Add(-pingWait))
	case o.tried.After(o.last) && o.tried.Before(start): // not if the clock was set back since
		return o.tried
	}
	return o.last
}

func (o *open) close(end time.Time) outage {
	// Single checks can catch a step halfway through failing, so the fault that took longest decides.
	// The checks beside the pings only have votes.
	order := []fault{atHome, onLine, beyond, pastHome, unclear, noFour, lookups, siteDown, noSix}
	worst := slices.MaxFunc(order, func(a, b fault) int { return cmp.Or(cmp.Compare(o.took[a], o.took[b]), o.votes[a]-o.votes[b]) })
	if o.restarting() {
		worst = atHome
	}
	return outage{Start: at(o.start), End: max(at(o.start), at(end)), Fault: worst, Offline: o.offline > 0 && worst == atHome, VPN: o.vpn, Elsewhere: o.heard()}
}

// journal is told what the watcher finds.
type journal interface {
	outage(outage)
	hour(hour)
	// now is called about once a minute, so that little is lost in a power cut.
	now(hour, ...*outage)
	say(format string, args ...any)
}

type watcher struct {
	p       prober
	j       journal
	hasSite bool

	woke time.Time // when it started or woke, until it is online
	// After a power cut the router may start later than this computer. So `began` is when the finder
	// started, until the router or the internet answers, and `came` is when the router did if that took
	// long, until the internet works.
	began   time.Time
	came    time.Time
	lastRun time.Time
	lastOK  time.Time
	turn    int // whose turn of the public services it is
	// Some networks block pings to one of them.
	publics [len(publicServices)]habit

	routerAddr  netip.Addr
	router      habit
	shown       bool // when the internet last worked, a VPN was on and the router could be seen beside it
	providerAt  int  // steps away; 0 if unknown
	provider    habit
	discovered  time.Time
	discovering chan int
	nearing     chan [2][len(publicServices)]bool // what the same search found about `near`
	near        [len(publicServices)]bool         // something at home answers for these, even without a line
	doubt       int                               // searches that may still fail before the step known from an earlier network is dropped
	down        *open
	long        *longPings // from a first ping without an answer until one is answered soon
	slow        [3]*slowCheck
	cur         hour
	times       timings
	names       naming
	saved       time.Time
	writing     time.Duration // how long saving took since the last round began
	cut         bool          // the outage being closed ends where it was last seen, and may go on
	four        bool          // IPv4 worked since it started or woke, so its end is an outage
	six         bool          // it watches over IPv6, as there is nothing else
	hasSix      atomic.Bool   // the last check of IPv6 beside IPv4 found an address for it
	beside      *beside       // the speed tests and the router's counter; nil without
	use         use           // in this hour so far
	taken       []interval    // what the last news from the router's counter was
}

// slowCheck is a lookup, a visit to the owner's site or a check of IPv6. These may take seconds,
// so they run beside the pings.
type slowCheck struct {
	fault  fault
	run    func() found
	next   time.Time
	asked  time.Time
	answer chan found
	good   time.Time // the last time it worked
	failed time.Time // about when it broke, if it has
	down   *open
}

// found is what a slow check found.
type found int

const (
	fails found = iota
	works
	cantTell // something else is broken that it needs
)

func worksIf(ok bool) found {
	if ok {
		return works
	}
	return fails
}

func newWatcher(p prober, j journal, hasSite bool) *watcher {
	w := &watcher{p: p, j: j, hasSite: hasSite}
	w.slow[0] = &slowCheck{fault: lookups, run: func() found { return worksIf(p.lookup()) }}
	if hasSite {
		w.slow[1] = &slowCheck{fault: siteDown, run: func() found {
			ok, known := visitSite(p)
			if !known {
				return cantTell
			}
			return worksIf(ok)
		}}
	}
	if x, ok := p.(sixer); ok {
		w.slow[2] = &slowCheck{fault: noSix, run: func() found {
			has, ok := x.six(false)
			if has && !ok {
				has, ok = x.six(true)
			}
			w.hasSix.Store(has)
			return worksIf(ok || !has) // without it, programs use IPv4 and nothing is broken
		}}
	}
	return w
}

// clock leaves out Go's own clock, which stands still while some computers sleep.
func clock() time.Time { return time.Now().Round(0) }

func (w *watcher) run(ctx context.Context) {
	w.woke = clock()
	w.lastRun, w.began = w.woke, w.woke
	for ctx.Err() == nil {
		start := clock()
		w.round(ctx, start)
		if w.beside != nil {
			w.beside.online.set(clock(), w.well(), w.routerAddr)
		}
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
	w.cut = true
	defer func() { w.cut = false }()
	w.endLong()
	w.endOutage(t)
	w.endSlow(t)
	w.endHour()
}

type seen struct {
	net              network
	asked            int // the public service that was pinged first
	router, provider bool
	public           bool
	six              bool // IPv4 is gone or silent, and IPv6 works
	routerRTT, rtt   time.Duration
	back             time.Time // about when the public service got the ping that it answered
	providerRTT      time.Duration
}

// whose picks the public service to ping. Those that ignore pings only get one
// now and then, to notice if that changes.
func (w *watcher) whose() int {
	const n = len(publicServices)
	first := -1
	for i := range n {
		at := (w.turn + i) % n
		if w.near[at] {
			continue
		}
		if first < 0 {
			first = at
		}
		if h := &w.publics[at]; h.n < 10 || !h.silent() || w.turn/n%20 == 0 {
			return at
		}
	}
	return first
}

// look checks every step at once.
func (w *watcher) look(second bool) seen {
	s := seen{net: w.p.network()}
	if s.net.offline {
		return s
	}
	lostFour := s.net.six && w.four
	if lostFour {
		s.net.router = w.routerAddr
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	var six bool
	if x, ok := w.p.(sixer); ok && second && !s.net.six {
		wg.Go(func() { _, six = x.six(true) })
	}
	wg.Go(func() { s.routerRTT, s.router = w.p.router(s.net.router, second) })
	if w.providerAt > 0 && !s.net.vpn {
		wg.Go(func() { s.providerRTT, s.provider = w.p.step(w.providerAt) })
	}
	s.asked = w.whose()
	try := []int{s.asked}
	if second {
		try = []int{0, 1, 2}
	}
	for _, i := range try {
		if w.near[i] {
			continue
		}
		wg.Go(func() {
			if rtt, ok := w.p.public(i, second); ok {
				mu.Lock()
				defer mu.Unlock()
				if !s.public || rtt < s.rtt {
					s.public, s.rtt = true, rtt
				}
				if back := clock().Add(-rtt); s.back.IsZero() || back.Before(s.back) {
					s.back = back
				}
			}
		})
	}
	wg.Wait()
	if lostFour { // what answered did so over IPv6
		s.public, six = false, s.public
	}
	s.six = six && !s.public
	return s
}

// write saves something, and notes how long that took. This clock stands still while the computer
// sleeps, on most systems.
func (w *watcher) write(save func()) {
	took := stopwatch()
	save()
	w.writing += took()
}

func (w *watcher) round(ctx context.Context, start time.Time) {
	begun := clock() // about start, but only what passes from here on matters
	gap := start.Sub(w.lastRun)
	slept := gap
	if w.writing > slowDisk { // which isn't sleep
		slept -= w.writing
	}
	w.writing = 0
	if slept > asleep || gap < -asleep { // asleep, or the clock was changed
		if gap > 0 {
			w.forgetDozing()
		}
		w.stop(w.lastRun)
		w.woke = start
		w.began, w.came = time.Time{}, time.Time{} // now Wi-Fi may just need a while
		w.saved = time.Time{}
		w.moved()
		w.endLong()
		w.four = false
		w.times = timings{} // it may be on another network now
		w.names = naming{turn: w.names.turn}
		gap = 0
	}
	w.lastRun = start
	w.turn++

	s := w.look(w.down != nil)
	if w.beside != nil {
		w.beside.online.through(s.net.vpn, clock())
	}
	if w.down != nil && s.public && clock().Sub(start) > asleep {
		return // it slept while it looked. The next round sees the gap, which was no outage
	}
	one, first, asked := s, s.public, s.asked
	if !first && w.down == nil {
		slept := func() bool { return clock().Sub(start) > asleep }
		if p, ok := w.p.(longer); ok && w.long == nil {
			w.long = startLong(ctx, p)
		}
		// One lost ping is no outage. Give it a second, then ask everyone.
		select {
		case <-ctx.Done():
			return
		case <-time.After(min(pingWait, start.Add(pingWait).Sub(clock()))):
		}
		if slept() {
			return // the next round sees the gap
		}
		if s = w.look(true); slept() {
			return
		}
	}
	if w.awaitFour(start, &s) {
		w.count(start, max(0, gap), s, false)
		return
	}
	full := w.onlyFull(&s)
	if first {
		w.endLong()
	}
	other := s.public && s.net.six != w.six
	if other || s.net.router.IsValid() && s.net.router != w.routerAddr {
		w.endHour()
		w.times = timings{}
		w.names = naming{turn: w.names.turn}
		if w.routerAddr, w.router = s.net.router, (habit{}); other {
			w.publics = [len(publicServices)]habit{} // each may ignore pings over one and not the other
			w.endSlow(start)
		}
		w.providerAt, w.discovered, w.discovering, w.doubt = 0, time.Time{}, nil, 0
		w.nearing, w.near = nil, [len(publicServices)]bool{}
	}

	switch {
	case s.public:
		w.began, w.came = time.Time{}, time.Time{}
	case s.router && !w.began.IsZero():
		if start.Sub(w.began) >= slowStart {
			w.came = start
		}
		w.began = time.Time{}
	}
	if !w.woke.IsZero() {
		if !s.public && start.Sub(w.woke) < waking {
			return // still getting online
		}
		if s.net.six && start.Sub(w.woke) < sixAlone {
			return // IPv4 often comes a moment later
		}
		if s.net.six {
			w.j.say("%s", onlySix)
		}
		if w.lastOK = start; !s.public {
			w.lastOK = w.woke.Add(waking)
		}
		w.woke, gap = time.Time{}, 0
		if w.beside != nil {
			w.beside.meter.news() // nothing was watched meanwhile
		}
	}
	if s.public {
		w.four, w.six = !s.net.six, s.net.six
		w.shown = s.net.vpn && s.net.router.IsValid()
	}
	// An answer that took over a second came late, and wasn't lost: something fills the line.
	// Lookups and the site don't get through in time then either, so they aren't judged.
	late := !first && w.down == nil && s.public && s.rtt >= pingWait
	if late {
		one.public, one.rtt, one.asked = true, s.rtt, asked
		// A step that usually answers was asked at the same moment, and waited in the same queue. Lost
		// instead of slow, it would look as if the queue was after it.
		if !one.router && w.router.reliable() {
			one.router, one.routerRTT = true, pingWait
		}
		if !one.provider && w.provider.reliable() {
			one.provider, one.providerRTT = true, pingWait
		}
	}
	// Our own speed test fills the line, so pings get slow or lost, and routers and lookups
	// answer late. That is neither trouble nor a habit, so these rounds don't count for any.
	ours := w.down == nil && w.beside != nil && w.beside.ours.during(start, clock())
	if s.public && w.down == nil && !ours && !full {
		w.publics[asked].add(first)
	}
	w.count(start, max(0, gap), s, !ours && !late && !first && s.public && !w.publics[asked].silent())
	if s.public && w.down == nil && !ours {
		w.time(one)
		if w.beside != nil && w.beside.meter != nil && one.public {
			w.mark(mark{way: w.times.way(one), rtt: millis(one.rtt), at: start, share: -1})
		}
	}
	if ours && !s.public {
		// Even this may be the test's doing. Without it, the next rounds tell.
		w.beside.ours.halt()
		return
	}

	if !s.public {
		if w.down == nil {
			w.down = &open{start: middle(w.lastOK, start), router: w.routerAddr, votes: map[fault]int{}}
			w.endSlow(w.down.start)
			w.names.forget()
			w.saved = time.Time{}
			if w.long != nil {
				w.long.down = start
			}
		}
		w.down.tried = start.Add(clock().Sub(begun) - pingWait) // a look takes seconds in an outage, and pings each second
		w.down.came, w.down.sixSince = w.came, time.Time{}
		f := w.blame(s)
		if w.down.vote(f, start); len(w.down.votes) == 1 && w.down.votes[f] == 1 {
			if f == noFour {
				w.j.say("%s", explain(f, false))
			} else {
				w.j.say("The internet stopped answering. %s", explain(f, s.net.vpn))
			}
		}
		if s.net.offline {
			w.down.offline++
			w.four = false // it may come back on another network, without IPv4
		}
		w.down.vpn = w.down.vpn || s.net.vpn
	} else {
		if w.down != nil {
			back := later(start, start.Add(s.back.Sub(begun)))
			end := middle(w.down.lost(start, back), back)
			if w.six && !w.down.sixSince.IsZero() {
				end = w.down.sixSince
			}
			w.recovered(end)
		}
		w.lastOK = start
		if first && !ours { // both were asked at the same moment
			w.router.add(s.router)
			if w.providerAt > 0 && !s.net.vpn {
				w.provider.add(s.provider)
			}
		}
		if ours || late {
			w.pauseSlow(start)
			w.names.forget()
		} else {
			w.discover(start, s.net)
			w.checkSlow(start)
			w.compareNames(start, s.net.vpn)
		}
	}
	if start.Sub(w.saved) >= time.Minute {
		w.saved = start
		var going []*outage
		if w.down != nil {
			o := w.down.close(start)
			going = append(going, &o)
		}
		for _, c := range w.slow {
			if c != nil && c.down != nil {
				o := c.down.close(c.down.last)
				going = append(going, &o)
			}
		}
		w.write(func() { w.j.now(w.summary(), going...) })
	}
}

// awaitFour says if this round only shows that IPv6 is back, after this computer had no network.
// IPv4 often comes some seconds later. Taken for a connection without it, all that was learned
// would be dropped, and again when it comes.
func (w *watcher) awaitFour(start time.Time, s *seen) bool {
	o := w.down
	if o == nil || o.offline == 0 {
		return false
	}
	if s.net.offline {
		o.online = time.Time{}
		return false
	}
	if o.online.IsZero() {
		o.online = start
	}
	if !s.net.six || w.six || start.Sub(o.online) >= sixAlone {
		return false
	}
	if !s.public {
		s.net.router = w.routerAddr // or the one it has over IPv6 would count as another
		return false
	}
	if o.sixSince.IsZero() {
		o.sixSince = start
	}
	o.tried = start // for IPv4 the outage goes on
	return true
}

func middle(a, b time.Time) time.Time { return a.Add(b.Sub(a) / 2) }

// blame decides which step broke, using only steps that normally answer.
func (w *watcher) blame(s seen) fault {
	providerKnown := w.providerAt > 0 && !s.net.vpn && w.provider.reliable()
	switch {
	case s.six:
		return noFour
	case s.net.offline, s.net.six && w.four: // the router gives out IPv4 addresses
		return atHome
	case providerKnown && s.provider:
		return beyond // whatever the router says, traffic gets past it
	case s.router && providerKnown:
		return onLine
	case s.router:
		return pastHome
	case w.router.reliable() && (s.net.router.IsValid() || !s.net.vpn || w.shown): // a VPN can hide the router, but not one that was seen beside it
		return atHome
	default:
		return unclear
	}
}

// forgetDozing drops an outage that is only the computer leaving the network, a moment
// before it went to sleep.
func (w *watcher) forgetDozing() {
	if w.down == nil || len(w.down.votes) != 1 || w.down.offline == 0 || w.down.offline != w.down.votes[atHome] || w.lastRun.Sub(w.down.start) >= dozing {
		return
	}
	w.down = nil
	w.cut = true // nothing shows yet that the internet works
	defer func() { w.cut = false }()
	w.write(func() { w.j.now(w.summary()) }) // it may have been saved already
}

// recovered ends an outage because the internet is back.
func (w *watcher) recovered(end time.Time) {
	if w.down.offline > 0 {
		w.moved()
	}
	// On another network, such as a phone's, a speed test would say nothing about the line that broke.
	elsewhere := w.down.router.IsValid() && w.routerAddr.IsValid() && w.down.router != w.routerAddr
	if o := w.down.close(end); w.beside != nil && !elsewhere && !o.Offline && o.Fault != noFour && (o.End-o.Start).dur() >= longOutage {
		w.beside.back.Store(int64(o.End))
	}
	w.endOutage(end)
	w.discovered = time.Time{} // the way out may have changed
}

func (w *watcher) endOutage(t time.Time) {
	if w.down == nil {
		return
	}
	o := w.down.close(t)
	w.down = nil
	w.saved = time.Time{}
	w.write(func() { w.j.outage(o) })
}

// moved is for when this computer may be on another network now. Many routers have the same
// address, so that doesn't tell. The step where the provider was can be a second router
// there, which answers while the line is down.
func (w *watcher) moved() {
	w.discovered, w.discovering, w.nearing = time.Time{}, nil, nil
	if w.providerAt > 0 {
		w.doubt = 2 // a single search can fail by a lost ping
	}
}

// discover looks for the provider now and then, as routes change.
func (w *watcher) discover(now time.Time, n network) {
	if w.discovering != nil {
		select {
		case at := <-w.discovering:
			w.discovering = nil
			w.nearHome()
			switch {
			case at > 0:
				if w.doubt = 0; at != w.providerAt {
					w.providerAt, w.provider = at, habit{}
				}
			case w.doubt > 1:
				w.doubt--
				w.discovered = time.Time{}
			case w.doubt == 1:
				w.doubt, w.providerAt, w.provider = 0, 0, habit{}
			}
			// Otherwise, not found this once doesn't mean it moved.
		default:
		}
		return
	}
	if n.vpn || now.Sub(w.discovered) < rediscover {
		return
	}
	w.discovered = now
	c := make(chan int, 1)
	w.discovering, w.nearing = c, nil
	x, ok := w.p.(nearer)
	if !ok {
		go func() { c <- w.p.findProvider(n.router) }()
		return
	}
	about := make(chan [2][len(publicServices)]bool, 1)
	w.nearing = about
	go func() {
		near, far := x.near() // first, as the search for the provider goes by it
		about <- [2][len(publicServices)]bool{near, far}
		c <- w.p.findProvider(n.router)
	}()
}

// nearHome takes over which public services something at home answers for. Without news about one,
// what was known stays.
func (w *watcher) nearHome() {
	if w.nearing == nil {
		return
	}
	got := <-w.nearing // it came before the provider
	w.nearing = nil
	was := w.near
	for i := range w.near {
		w.near[i] = got[0][i] || w.near[i] && !got[1][i]
	}
	if !slices.Contains(w.near[:], false) { // one must be left
		w.near = got[0]
	}
	for i, near := range w.near {
		if near && !was[i] {
			w.j.say("Something in your home answers for %s (%s) itself, so the finder goes by the other public services.", publicServices[i], publicNames[i])
		}
	}
}

// checkSlow handles lookups and the site, which only mean something while the
// internet itself works.
func (w *watcher) checkSlow(now time.Time) {
	for _, c := range w.slow {
		if c == nil {
			continue
		}
		if c.fault == noSix && w.six {
			continue // that is what everything else uses
		}
		if c.answer != nil {
			select {
			case got := <-c.answer:
				c.answer = nil
				c.next = now.Add(slowChecks)
				if c.fault == noSix && w.hasSix.Load() {
					w.cur.Six++
				}
				if got == cantTell {
					last := now
					if c.down != nil {
						last, w.saved = c.down.last, time.Time{}
					}
					w.forget(c, last) // one failure before says nothing any more either
					c.next = now.Add(slowChecks)
					break
				}
				if got == works {
					if c.down != nil {
						w.write(func() { w.j.outage(c.down.close(middle(c.down.last, c.asked))) })
						w.saved = time.Time{}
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
					w.saved = time.Time{}
					if c.fault == lookups {
						w.askElsewhere(c.down)
					}
					w.j.say("%s", explain(c.fault, false))
				}
				if c.down != nil {
					c.down.last = c.asked
					if c.fault == noSix { // it can last for months, so there is no hurry
						c.next = now.Add(slowChecks)
					}
				}
			default:
			}
		}
		if c.answer == nil && !now.Before(c.next) {
			c.asked = now
			answer := make(chan found, 1)
			c.answer = answer
			run := c.run // c may be reset meanwhile
			go func() { answer <- run() }()
		}
	}
}

// endSlow forgets slow checks under way, whose failures now mean something else.
func (w *watcher) endSlow(t time.Time) {
	for _, c := range w.slow {
		if c != nil {
			w.forget(c, t)
		}
	}
}

// forget starts a slow check afresh. An outage that it saw ends here, and may go on.
func (w *watcher) forget(c *slowCheck, t time.Time) {
	was := w.cut
	w.cut = true
	defer func() { w.cut = was }()
	if c.down != nil {
		w.write(func() { w.j.outage(c.down.close(t)) })
	}
	*c = slowCheck{fault: c.fault, run: c.run}
}

// pauseSlow drops slow checks under way, if they had no trouble before.
func (w *watcher) pauseSlow(now time.Time) {
	for _, c := range w.slow {
		if c != nil && c.down == nil {
			c.answer, c.failed, c.next = nil, time.Time{}, now
		}
	}
}

// well says if nothing is wrong that the watcher can see. IPv6 alone doesn't count: it can be
// broken for months, and speed tests work without it.
func (w *watcher) well() bool {
	return w.down == nil && w.woke.IsZero() && !slices.ContainsFunc(w.slow[:], func(c *slowCheck) bool { return c != nil && c.fault != noSix && !c.failed.IsZero() })
}

func (w *watcher) count(now time.Time, gap time.Duration, s seen, lost bool) {
	w.used()
	if h := at(now.Truncate(time.Hour)); h != w.cur.At {
		w.endHour()
		w.cur.At = h
	}
	c := &w.cur
	c.Watched += ms(gap.Milliseconds())
	c.Rounds++
	if lost {
		c.Lost++
	}
	if s.net.vpn {
		c.VPN++
	}
	if w.six {
		c.OnlySix++
	}
	if w.router.soFar() {
		c.Router++
	}
	if w.providerAt > 0 && !s.net.vpn && w.provider.soFar() {
		c.Provider++
	}
}

// time notes the first ping to each step, once it is clear that there is no outage.
func (w *watcher) time(s seen) {
	if s.net.router.IsValid() {
		w.times.add(0, millis(s.routerRTT), s.router)
	}
	if w.providerAt > 0 && !s.net.vpn {
		w.times.add(1, millis(s.providerRTT), s.provider)
	}
	w.times.add(w.times.way(s), millis(s.rtt), s.public)
}

// way is the public service's place in timings.
func (*timings) way(s seen) int {
	if s.net.vpn {
		return throughVPN + s.asked
	}
	return direct + s.asked
}

func millis(d time.Duration) float64 {
	return float64(d.Round(10*time.Microsecond).Microseconds()) / 1000
}

func (w *watcher) summary() hour {
	h := w.cur
	h.RouterPing, h.InternetPing = median(w.times.pings[0]), median(w.times.public())
	h.ProviderPing, h.Steps = median(w.times.pings[1]), w.times.tally()
	h.Names = w.names.summary()
	if w.use[useKnown] > 0 {
		h.Use = w.use.add(w.times.slowUse())
	}
	return h
}

func (w *watcher) endHour() {
	w.used()
	if w.cur.Rounds > 0 {
		w.write(func() { w.j.hour(w.summary()) })
	}
	w.cur, w.use = hour{}, use{}
	w.times.next()
	w.names.endHour()
}

func median(v []float64) float64 {
	if len(v) == 0 {
		return 0
	}
	v = slices.Sorted(slices.Values(v))
	return v[len(v)/2]
}
