package main

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"maps"
	"math"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	testLife     = 90 * time.Second // a test takes about 30 s, longer on slow links
	idleAfter    = 5 * time.Second  // with no requests for this long, a test frees its place
	quietAfter   = 25 * time.Second // with open transfers but nothing moving, it was probably cut off; one that runs asks something every 20 s or so
	maxTransfers = 11               // per test; a browser opens 5, and again if they break before we notice
	maxPerClient = 3                // tests at once; more would only slow each other down
	// An IPv6 /48 holds 65,536 visitors as clientKey counts them, and may be one person's. It
	// may also be many people's, so it gets more than one visitor.
	maxPerWide  = 2 * maxPerClient
	wideTimes   = 2  // the same for what else is limited at once: monitors, rooms, connections, links
	widePerHour = 4  // times PerHour, and for the others times what one visitor may do in an hour
	longTest    = 35 // seconds in which data moves; a comparison with a single download needs 32. Only the test of one minute goes past it
)

// Limits are checked when a test starts. One under way may finish, but see endLong. Zero means
// no limit.
type Limits struct {
	MaxTests   int   // at the same time, for the whole server
	PerHour    int   // per client; zero also lifts maxPerClient
	DailyBytes int64 // sent and received, per UTC day
	// The same for each client, so that one can't use all of DailyBytes. An IPv6 /48 counts as one.
	VisitorBytes int64
}

type refusal struct {
	Reason     string `json:"reason"`
	RetryAfter int    `json:"retryAfter"` // seconds
}

var refusalReasons = []string{"busy", "client_busy", "hourly", "daily", "client_daily"}

// reasons are the ones this server can give.
func (g *registry) reasons() []string {
	if g.blocks == nil {
		return refusalReasons
	}
	return append(slices.Clone(refusalReasons), "blocked")
}

// speedTest is one visitor's test, from start to finish.
type speedTest struct {
	client string
	wide   string  // the IPv6 /48 it came from, if any
	who    visitor // for the log
	start  time.Time
	over   context.Context // done once the visitor ends the test
	end    context.CancelFunc
	// Always counted before the server's totals, so that a test alone never
	// seems to have company.
	sent, received atomic.Int64
	sockets        atomic.Bool
	moved          atomic.Int64                 // when data last moved: nanoseconds since start
	second         atomic.Int64                 // the last one in which data moved, from 1
	seconds        atomic.Int64                 // how many there were
	used           atomic.Pointer[atomic.Int64] // what its client or /48 moved today; nil without that limit
	// The server's totals when it began.
	sentBefore, receivedBefore int64
	// Guarded by registry.mu.
	stretch   stretch
	seen      time.Time
	transfers int
	logged    bool
}

// bucket holds the tests a client may still start. It refills steadily.
type bucket struct {
	tokens float64
	at     time.Time
}

type registry struct {
	limits Limits

	sent, received     atomic.Int64
	extra              atomic.Int64 // see countExtra
	started, completed atomic.Int64

	long      bool // the test of one minute is offered
	moves     *movers
	helps     *helpers
	log       *testLog   // nil if the owner didn't ask for one
	blocks    *blocks    // nil if there is no block list
	before    totalsFile // what was counted before this start
	clock     clockCheck // how the clock looked at this start
	ownerPage string     // the first page behind the password, if there is one
	ownerOpen bool       // that page asks for no password

	stopping chan struct{} // closed when the server is about to stop
	recheck  time.Duration // how often a connection that stays open looks at the block list

	down, up pace
	pacing   bool // watchPace is running; guarded by mu

	mu       sync.Mutex
	tests    map[string]*speedTest
	buckets  map[string]bucket
	wide     map[string]bucket        // by IPv6 /48
	used     map[string]*atomic.Int64 // bytes that a client or /48 moved today, if that is limited
	refused  map[string]int64         // by reason
	day      string
	dayStart int64    // total bytes when the day began
	other    dayCount // the day before a start with another one; see totalsFile
	// Tests started before today, and open drop monitors.
	dayStarted   int64
	monitors     int
	monitorsBy   map[string]int // by client
	monitorsNear map[string]int // by IPv6 /48
}

func newRegistry(l Limits) *registry {
	return &registry{limits: l, moves: newMovers(), helps: newHelpers(), stopping: make(chan struct{}), recheck: time.Minute, tests: map[string]*speedTest{}, buckets: map[string]bucket{}, wide: map[string]bucket{}, used: map[string]*atomic.Int64{}, refused: map[string]int64{}, monitorsBy: map[string]int{}, monitorsNear: map[string]int{}}
}

func (g *registry) begin(client string, now time.Time) (string, *refusal) {
	return g.beginFor(visitor{key: client}, now)
}

func (g *registry) beginFor(who visitor, now time.Time) (string, *refusal) {
	client, wide := who.key, wideOf(who.key)
	g.mu.Lock()
	defer g.mu.Unlock()
	refuse := func(reason string, wait time.Duration) (string, *refusal) {
		g.refused[reason]++
		g.log.addRefused(who, reason, now)
		return "", &refusal{reason, max(1, int(math.Ceil(wait.Seconds())))}
	}

	midnight := now.UTC().Truncate(24 * time.Hour).Add(24 * time.Hour).Sub(now)
	if today := g.today(now); g.limits.DailyBytes > 0 && today >= g.limits.DailyBytes {
		return refuse("daily", midnight)
	}
	network := cmp.Or(wide, client)
	used := g.used[network]
	if used != nil && used.Load() >= g.limits.VisitorBytes {
		return refuse("client_daily", midnight)
	}
	if reason := g.full(client, wide, now); reason != "" {
		return refuse(reason, 30*time.Second)
	}
	if g.limits.PerHour > 0 {
		if wait := takeBoth(g.buckets, g.wide, client, g.limits.PerHour, now); wait > 0 {
			return refuse("hourly", wait)
		}
	}

	if used == nil && g.limits.VisitorBytes > 0 {
		used = new(atomic.Int64)
		g.used[network] = used
	}
	raw := make([]byte, 16)
	rand.Read(raw)
	id := hex.EncodeToString(raw)
	over, end := context.WithCancel(context.Background())
	g.tests[id] = &speedTest{client: client, wide: wide, who: who, start: now, over: over, end: end, seen: now, sentBefore: g.sent.Load(), receivedBefore: g.received.Load()}
	g.tests[id].used.Store(used)
	g.started.Add(1)
	g.watchPace()
	return id, nil
}

// othersShare is the part of the server's test traffic above which other tests
// may have slowed this one. Our own judgment: about what tests differ by anyway.
const othersShare = 0.1

// pace is how close all tests together came to the most that the server can move one way.
type pace struct {
	most float64                   // bytes per second; 0 if the owner didn't say
	full atomic.Pointer[time.Time] // when they last came near it
}

const (
	// From this part of the most on, tests may slow each other. Our own judgment: some of the
	// most is always lost when many share it, and a second's average hides short peaks.
	nearFull  = 0.5
	paceEvery = 250 * time.Millisecond
)

// since says if there was too little room for everyone at some time since then. If nobody
// knows how much there is, there may have been.
func (p *pace) since(start time.Time) bool {
	if p.most <= 0 {
		return true
	}
	full := p.full.Load()
	return full != nil && !full.Before(start)
}

// moved is what all tests had moved at some time.
type moved struct {
	at             time.Time
	sent, received int64
}

// measure compares the totals with those of a second ago. It returns what the next call needs.
func (g *registry) measure(past []moved, now time.Time) []moved {
	m := moved{now, g.sent.Load(), g.received.Load()}
	past = append(past, m)
	for len(past) > 1 && now.Sub(past[1].at) >= time.Second {
		past = past[1:]
	}
	if s := now.Sub(past[0].at).Seconds(); s >= 1 {
		if g.down.most > 0 && float64(m.sent-past[0].sent)/s >= nearFull*g.down.most {
			g.down.full.Store(&now)
		}
		if g.up.most > 0 && float64(m.received-past[0].received)/s >= nearFull*g.up.most {
			g.up.full.Store(&now)
		}
	}
	return past
}

// watchPace measures while there are tests. The transfers themselves do nothing for it, as
// that could slow them. g.mu must be held.
func (g *registry) watchPace() {
	if g.pacing || g.down.most <= 0 && g.up.most <= 0 {
		return
	}
	g.pacing = true
	past := g.measure(nil, time.Now())
	go func() {
		tick := time.NewTicker(paceEvery)
		defer tick.Stop()
		for {
			select {
			case <-g.stopping:
				return
			case <-tick.C:
			}
			past = g.measure(past, time.Now())
			g.mu.Lock()
			if len(g.tests) == 0 {
				g.pacing = false
				g.mu.Unlock()
				return
			}
			g.mu.Unlock()
		}
	}()
}

// crowded says if other tests moved much data during this one, either way, and there may not
// have been room for all of it.
func (g *registry) crowded(t *speedTest) bool {
	many := func(p *pace, total, before int64, own *atomic.Int64) bool {
		all := total - before // read before our own, see speedTest
		return float64(all-own.Load()) >= othersShare*float64(all) && all > own.Load() && p.since(t.start)
	}
	return many(&g.down, g.sent.Load(), t.sentBefore, &t.sent) || many(&g.up, g.received.Load(), t.receivedBefore, &t.received)
}

// stretchLength is long enough to tell others' tests from a hiccup, and short enough that one
// of them can't hide in a long test.
const stretchLength = 5 * time.Second

// stretch is a part of a test, to look for others in. Each pair is what was sent and received.
type stretch struct {
	from          time.Time
	total, others [2]int64 // when it began
	most          [2]int64 // what others moved so far, which can only grow
	found         bool     // in this stretch or an earlier one
}

// noticeOthers says if other tests moved much data in any stretch of this one, and there may not
// have been room for all of it. Over a whole minute, crowded could miss a short test at its end.
func (g *registry) noticeOthers(t *speedTest, now time.Time) bool {
	if !g.long {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	s := &t.stretch
	total := [2]int64{g.sent.Load() - t.sentBefore, g.received.Load() - t.receivedBefore} // before our own, see speedTest
	own := [2]int64{t.sent.Load(), t.received.Load()}
	for i, own := range own {
		s.most[i] = max(s.most[i], total[i]-own)
	}
	if own == [2]int64{} { // whoever was done before our data began slowed nothing
		s.from, s.total, s.others = now, total, s.most
		return false
	}
	length := now.Sub(s.from)
	if length < time.Second {
		return s.found
	}
	for i, p := range [2]*pace{&g.down, &g.up} {
		all, others := total[i]-s.total[i], s.most[i]-s.others[i]
		if others > 0 && float64(others) >= othersShare*float64(all) && p.since(t.start) {
			s.found = true
		}
	}
	if length >= stretchLength {
		s.from, s.total, s.others = now, total, s.most
	}
	return s.found
}

// refill returns the client's bucket as it stands now.
func refill(buckets map[string]bucket, client string, perHour int, now time.Time) bucket {
	full := float64(perHour)
	b, ok := buckets[client]
	if !ok {
		return bucket{full, now}
	}
	return bucket{min(full, b.tokens+full*now.Sub(b.at).Hours()), now}
}

// take returns the client's bucket with one test less, or how long to wait for one.
func take(buckets map[string]bucket, client string, perHour int, now time.Time) (bucket, time.Duration) {
	b := refill(buckets, client, perHour, now)
	if b.tokens < 1-1e-6 { // rounding mustn't refuse someone who waited as told
		return b, time.Duration((1 - b.tokens) / float64(perHour) * float64(time.Hour))
	}
	b.tokens--
	return b, 0
}

// takeBoth is take for a client and its IPv6 /48, if it has one. A refusal costs neither.
func takeBoth(buckets, wide map[string]bucket, client string, perHour int, now time.Time) time.Duration {
	b, wait := take(buckets, client, perHour, now)
	network := wideOf(client)
	var all bucket
	if network != "" {
		var longer time.Duration
		all, longer = take(wide, network, widePerHour*perHour, now)
		wait = max(wait, longer)
	}
	if wait > 0 {
		return wait
	}
	buckets[client] = b
	if network != "" {
		wide[network] = all
	}
	return 0
}

// forget drops those whose allowance is full again.
func forget(buckets map[string]bucket, perHour int, now time.Time) {
	maps.DeleteFunc(buckets, func(c string, _ bucket) bool { return refill(buckets, c, perHour, now).tokens >= float64(perHour) })
}

// hold counts one more for a client and its IPv6 /48, or refuses if either has enough.
func hold(held, near map[string]int, client string, each int) bool {
	wide := wideOf(client)
	if held[client] >= each || wide != "" && near[wide] >= wideTimes*each {
		return false
	}
	held[client]++
	if wide != "" {
		near[wide]++
	}
	return true
}

// letGo undoes hold, and forgets the address with its last one.
func letGo(held, near map[string]int, client string) {
	if held[client]--; held[client] == 0 {
		delete(held, client)
	}
	if wide := wideOf(client); wide != "" {
		if near[wide]--; near[wide] == 0 {
			delete(near, wide)
		}
	}
}

func (t *speedTest) holdsPlace(now time.Time) bool {
	return now.Sub(t.start) < testLife && (t.transfers > 0 || now.Sub(t.seen) < idleAfter)
}

// quiet says if the visitor seems to be gone. A lost connection isn't closed, so
// its transfers would otherwise hold a place until testLife is over.
func (t *speedTest) quiet(now time.Time) bool {
	return now.Sub(t.seen) >= quietAfter && now.Sub(t.start)-time.Duration(t.moved.Load()) >= quietAfter
}

// endQuiet ends those tests, or one that came back would run on without a place.
func (g *registry) endQuiet(now time.Time) {
	maps.DeleteFunc(g.tests, func(_ string, t *speedTest) bool {
		gone := t.transfers > 0 && t.quiet(now)
		if gone {
			t.end()
			g.note(t, endLost, nil, now)
		}
		return gone
	})
}

// countSent and countReceived note data that moved.
func (g *registry) countSent(t *speedTest, n int64) {
	t.sent.Add(n)
	g.sent.Add(n)
	g.moving(t, n)
}

func (g *registry) countReceived(t *speedTest, n int64) {
	t.received.Add(n)
	g.received.Add(n)
	g.moving(t, n)
}

// countExtra notes what came around the data, such as the heads of WebSocket frames. With tiny
// frames that is most of it. Only the limits look at it: the page takes its speed from the data,
// and in the totals it would look like another test.
func (g *registry) countExtra(t *speedTest, n int64) {
	g.extra.Add(n)
	if used := t.used.Load(); used != nil {
		used.Add(n)
	}
}

func (g *registry) moving(t *speedTest, n int64) {
	if n <= 0 {
		return
	}
	at := time.Since(t.start)
	t.moved.Store(int64(at))
	if used := t.used.Load(); used != nil {
		used.Add(n)
	}
	// Several transfers get here at once, but each second counts for one of them.
	last, second := t.second.Load(), int64(at/time.Second)+1
	if second > last && t.second.CompareAndSwap(last, second) && t.seconds.Add(1) > longTest {
		g.endLong(t, time.Now())
	}
}

// endLong ends a test that goes on for longer than any of ours, once a data limit is used up.
// Otherwise a few tests that run until testLife could go far past it.
func (g *registry) endLong(t *speedTest, now time.Time) {
	g.mu.Lock()
	defer g.mu.Unlock()
	today := g.today(now)
	all := g.limits.DailyBytes > 0 && today >= g.limits.DailyBytes
	used, network := t.used.Load(), cmp.Or(t.wide, t.client)
	if used != nil && g.used[network] != used { // a new day began, or another test of theirs began it
		if used = g.used[network]; used == nil {
			used = new(atomic.Int64)
			g.used[network] = used
		}
		t.used.Store(used)
	}
	if !all && (used == nil || used.Load() < g.limits.VisitorBytes) {
		return
	}
	maps.DeleteFunc(g.tests, func(_ string, other *speedTest) bool { return other == t })
	t.end()
	g.note(t, endLimit, nil, now)
}

// full says why there is no place for another of this client's tests, if so.
func (g *registry) full(client, wide string, now time.Time) (reason string) {
	g.endQuiet(now)
	all, mine := g.active(client, now)
	near := 0
	for _, t := range g.tests {
		if wide != "" && t.wide == wide && t.holdsPlace(now) {
			near++
		}
	}
	switch {
	case g.limits.MaxTests > 0 && all >= g.limits.MaxTests:
		return "busy"
	case g.limits.PerHour > 0 && (mine >= maxPerClient || near >= maxPerWide):
		return "client_busy"
	}
	return ""
}

// active counts running tests: all of them, and this client's.
func (g *registry) active(client string, now time.Time) (all, mine int) {
	for _, t := range g.tests {
		if t.holdsPlace(now) {
			all++
			if t.client == client {
				mine++
			}
		}
	}
	return
}

// today returns the bytes moved since midnight UTC.
func (g *registry) today(now time.Time) int64 {
	total := g.sent.Load() + g.received.Load() + g.extra.Load()
	day, next := now.UTC().Format(time.DateOnly), now.UTC().AddDate(0, 0, 1).Format(time.DateOnly)
	if g.other.Day != "" {
		if day == g.other.Day {
			// The clock was wrong at the start and was set right, so all since then was on this day.
			g.goOn(g.other)
			g.other = dayCount{}
		} else if g.clock.ran(now) >= clockSettles { // as for deleting: by now, the clock is believed
			g.other = dayCount{}
		}
	}
	// A time from just before midnight may come late, and mustn't start the day over.
	if day != g.day && next != g.day {
		if g.day != "" { // the first day began with the server
			g.dayStart = total
			g.dayStarted = g.started.Load()
		}
		clear(g.used)
		g.day = day
	}
	return total - g.dayStart
}

// find returns a running test, or nil if it is unknown or over.
func (g *registry) find(id string, now time.Time) *speedTest {
	g.mu.Lock()
	defer g.mu.Unlock()
	t := g.tests[id]
	if t == nil || now.Sub(t.start) >= testLife {
		return nil
	}
	// A test that went quiet gave up its place, and needs a free one to go on.
	// Otherwise tests could be saved up and then run all at once.
	if !t.holdsPlace(now) && g.full(t.client, t.wide, now) != "" {
		return nil
	}
	t.seen = now
	return t
}

// transfer reserves one of the test's transfers; call release when it ends.
func (g *registry) transfer(t *speedTest) (release func(), ok bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if t.transfers >= maxTransfers {
		return nil, false
	}
	t.transfers++
	return func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		t.transfers--
		t.seen = time.Now()
	}, true
}

// finish ends a test and its transfers, which would otherwise run on without a place.
func (g *registry) finish(id string) { g.finishAs(id, "", nil) }

// finishAs also says how it ended, if the page did, and what it measured. It returns the
// number of its record in the log, if it got one, and false if there is no such test any more.
func (g *registry) finishAs(id, how string, found *result) (number string, ok bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	t := g.tests[id]
	if t == nil {
		return "", false
	}
	delete(g.tests, id)
	t.end()
	if how == "" {
		how = endStopped
		if t.received.Load() > 0 {
			g.completed.Add(1)
			how = endNoResult
			if found != nil {
				how = endFinished
			}
		}
	}
	if how == endCompared || how == endLongTest { // they have no result, but they did run to the end
		g.completed.Add(1)
	}
	return g.note(t, how, found, time.Now()), true
}

// note logs a test that is over, once, and returns the record's number. g.mu must be held.
func (g *registry) note(t *speedTest, how string, found *result, now time.Time) string {
	if g.log == nil || t.logged {
		return ""
	}
	t.logged = true
	if how == endLost { // nobody knows when they left, only when they last did something
		now = t.start.Add(max(t.seen.Sub(t.start), time.Duration(t.moved.Load())))
	}
	return g.log.add(record{
		Kind: kindTest, Start: t.start, Seconds: now.Sub(t.start).Seconds(), Address: t.who.address, Agent: t.who.agent, who: scramble(t.who.key),
		End: how, Sent: t.sent.Load(), Received: t.received.Load(), Sockets: t.sockets.Load(), Crowded: g.crowded(t) || how == endLongTest && t.stretch.found, Result: found,
	})
}

// stop ends every test, and lets waiting pages go. Without it, a restart would
// wait for transfers that can't lead to a result any more.
func (g *registry) stop() {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, t := range g.tests {
		t.end()
		g.note(t, endRestart, nil, time.Now())
	}
	close(g.stopping)
}

// sweep forgets finished tests, clients whose allowance is full again, and after midnight UTC
// what each client moved.
// The privacy policy relies on this: it is how addresses leave the memory. Those in
// the test log, if there is one, are deleted by its expire.
func (g *registry) sweep(now time.Time) {
	g.moves.sweep(now)
	g.helps.sweep(now)
	g.mu.Lock()
	defer g.mu.Unlock()
	g.today(now) // starts a new day on time
	g.endQuiet(now)
	maps.DeleteFunc(g.tests, func(_ string, t *speedTest) bool {
		over := now.Sub(t.start) >= testLife
		if over {
			g.note(t, endLost, nil, now)
		}
		return over
	})
	forget(g.buckets, g.limits.PerHour, now)
	forget(g.wide, widePerHour*g.limits.PerHour, now)
}

// clientKey identifies who is asking: an IPv4 address, or an IPv6 /64, since
// one home normally has a whole /64 to itself.
func clientKey(r *http.Request, trustProxy bool) string {
	ip, text := clientAddress(r, trustProxy)
	if !ip.IsValid() {
		return text
	}
	if ip.Is6() {
		p, _ := ip.Prefix(64)
		return p.String()
	}
	return ip.String()
}

// wideOf is the /48 of an IPv6 clientKey. It is empty for the others, and for addresses inside
// a network, as a proxy's can stand for every visitor.
func wideOf(client string) string {
	p, err := netip.ParsePrefix(client)
	if err != nil || !p.Addr().IsGlobalUnicast() || p.Addr().IsPrivate() {
		return ""
	}
	p, _ = p.Addr().Prefix(48)
	return p.String()
}

// visitor is who sent a request. Without a log, only the key is kept.
func (a *api) visitor(r *http.Request) visitor {
	v := visitor{key: clientKey(r, a.trusts(r))}
	if a.log != nil {
		ip, _ := clientAddress(r, a.trusts(r))
		v.address, v.agent = addressForm(ip, a.log.form), tidyAgent(r.UserAgent())
	}
	return v
}

// trusts says if a request came from our own proxy, whose word on the visitor's address counts.
// Without a list, whoever connects is taken for it.
func (a *api) trusts(r *http.Request) bool {
	if !a.trustProxy || len(a.proxies) == 0 {
		return a.trustProxy
	}
	from, _ := clientAddress(r, false)
	return trusted(a.proxies, from)
}

func trusted(list []netip.Prefix, ip netip.Addr) bool {
	return slices.ContainsFunc(list, func(p netip.Prefix) bool { return p.Contains(ip) })
}

// readProxies reads addresses and ranges with commas or spaces between them.
func readProxies(text string) (list []netip.Prefix, err error) {
	for _, s := range strings.FieldsFunc(text, func(r rune) bool { return r == ',' || r == ' ' }) {
		p := readNetwork(s)
		if !p.IsValid() {
			return nil, fmt.Errorf("%q is no address or range, such as 172.20.0.5 or 172.20.0.0/16", s)
		}
		list = append(list, p)
	}
	return list, nil
}

// readShare is the data that each visitor may use in a day. If that isn't said, it is a quarter
// of what everyone may.
func readShare(gb string, daily int64) (int64, error) {
	if gb == "" {
		return (daily + 3) / 4, nil
	}
	n, err := strconv.ParseFloat(gb, 64)
	if err != nil || !(n >= 0 && n < 9e9) {
		return 0, fmt.Errorf("%q is no amount of data in GB", gb)
	}
	return int64(math.Ceil(n * 1e9)), nil
}

// clientAddress also returns the text it read, for when that is no address.
func clientAddress(r *http.Request, trustProxy bool) (netip.Addr, string) {
	host := r.RemoteAddr
	// Only the last entry was written by our own proxy; the rest can be forged.
	if v := r.Header.Values("X-Forwarded-For"); trustProxy && len(v) > 0 {
		list := strings.Split(v[len(v)-1], ",")
		host = strings.TrimSpace(list[len(list)-1])
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	ip, err := netip.ParseAddr(strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")) // some proxies leave the brackets
	if err != nil {
		return netip.Addr{}, host
	}
	return ip.Unmap().WithZone(""), host
}
