package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"maps"
	"math"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	testLife     = 90 * time.Second // a test takes about 25 s, longer on slow links
	idleAfter    = 5 * time.Second  // with no requests for this long, a test frees its place
	quietAfter   = 25 * time.Second // with open transfers but nothing moving, it was probably cut off; one that runs asks something every 20 s or so
	maxTransfers = 11               // per test; a browser opens 5, and again if they break before we notice
	maxPerClient = 3                // tests at once; more would only slow each other down
)

// Limits are checked when a test starts, never during one. Zero means no limit.
type Limits struct {
	MaxTests   int   // at the same time, for the whole server
	PerHour    int   // per client; zero also lifts maxPerClient
	DailyBytes int64 // sent and received, per UTC day
}

type refusal struct {
	Reason     string `json:"reason"`
	RetryAfter int    `json:"retryAfter"` // seconds
}

var refusalReasons = []string{"busy", "client_busy", "hourly", "daily"}

// speedTest is one visitor's test, from start to finish.
type speedTest struct {
	client string
	start  time.Time
	over   context.Context // done once the visitor ends the test
	end    context.CancelFunc
	// Always counted before the server's totals, so that a test alone never
	// seems to have company.
	sent, received atomic.Int64
	moved          atomic.Int64 // when data last moved: nanoseconds since start
	// The server's totals when it began.
	sentBefore, receivedBefore int64
	// Guarded by registry.mu.
	seen      time.Time
	transfers int
}

// bucket holds the tests a client may still start. It refills steadily.
type bucket struct {
	tokens float64
	at     time.Time
}

type registry struct {
	limits Limits

	sent, received     atomic.Int64
	started, completed atomic.Int64

	moves *movers

	stopping chan struct{} // closed when the server is about to stop

	mu       sync.Mutex
	tests    map[string]*speedTest
	buckets  map[string]bucket
	refused  map[string]int64 // by reason
	day      string
	dayStart int64 // total bytes when the day began
	// Tests started before today, and open drop monitors.
	dayStarted int64
	monitors   int
	monitorsBy map[string]int // by client
}

func newRegistry(l Limits) *registry {
	return &registry{limits: l, moves: newMovers(), stopping: make(chan struct{}), tests: map[string]*speedTest{}, buckets: map[string]bucket{}, refused: map[string]int64{}, monitorsBy: map[string]int{}}
}

func (g *registry) begin(client string, now time.Time) (string, *refusal) {
	g.mu.Lock()
	defer g.mu.Unlock()
	refuse := func(reason string, wait time.Duration) (string, *refusal) {
		g.refused[reason]++
		return "", &refusal{reason, max(1, int(math.Ceil(wait.Seconds())))}
	}

	if today := g.today(now); g.limits.DailyBytes > 0 && today >= g.limits.DailyBytes {
		return refuse("daily", now.UTC().Truncate(24*time.Hour).Add(24*time.Hour).Sub(now))
	}
	if reason := g.full(client, now); reason != "" {
		return refuse(reason, 30*time.Second)
	}
	if g.limits.PerHour > 0 {
		b := refill(g.buckets, client, g.limits.PerHour, now)
		if b.tokens < 1-1e-6 { // rounding mustn't refuse someone who waited as told
			return refuse("hourly", time.Duration((1-b.tokens)/float64(g.limits.PerHour)*float64(time.Hour)))
		}
		b.tokens--
		g.buckets[client] = b
	}

	raw := make([]byte, 16)
	rand.Read(raw)
	id := hex.EncodeToString(raw)
	over, end := context.WithCancel(context.Background())
	g.tests[id] = &speedTest{client: client, start: now, over: over, end: end, seen: now, sentBefore: g.sent.Load(), receivedBefore: g.received.Load()}
	g.started.Add(1)
	return id, nil
}

// othersShare is the part of the server's test traffic above which other tests
// may have slowed this one. Our own judgment: about what tests differ by anyway.
const othersShare = 0.1

// crowded says if other tests moved much data during this one, either way.
func (g *registry) crowded(t *speedTest) bool {
	many := func(total, before int64, own *atomic.Int64) bool {
		all := total - before // read before our own, see speedTest
		return float64(all-own.Load()) >= othersShare*float64(all) && all > own.Load()
	}
	return many(g.sent.Load(), t.sentBefore, &t.sent) || many(g.received.Load(), t.receivedBefore, &t.received)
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
		}
		return gone
	})
}

// countSent and countReceived note data that moved.
func (g *registry) countSent(t *speedTest, n int64) {
	t.sent.Add(n)
	g.sent.Add(n)
	t.moving(n)
}

func (g *registry) countReceived(t *speedTest, n int64) {
	t.received.Add(n)
	g.received.Add(n)
	t.moving(n)
}

func (t *speedTest) moving(n int64) {
	if n > 0 {
		t.moved.Store(int64(time.Since(t.start)))
	}
}

// full says why there is no place for another of this client's tests, if so.
func (g *registry) full(client string, now time.Time) (reason string) {
	g.endQuiet(now)
	all, mine := g.active(client, now)
	switch {
	case g.limits.MaxTests > 0 && all >= g.limits.MaxTests:
		return "busy"
	case g.limits.PerHour > 0 && mine >= maxPerClient:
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
	total := g.sent.Load() + g.received.Load()
	day, next := now.UTC().Format(time.DateOnly), now.UTC().AddDate(0, 0, 1).Format(time.DateOnly)
	// A time from just before midnight may come late, and mustn't start the day over.
	if day != g.day && next != g.day {
		if g.day != "" { // the first day began with the server
			g.dayStart = total
			g.dayStarted = g.started.Load()
		}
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
	if !t.holdsPlace(now) && g.full(t.client, now) != "" {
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
func (g *registry) finish(id string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if t := g.tests[id]; t != nil {
		delete(g.tests, id)
		t.end()
		if t.received.Load() > 0 {
			g.completed.Add(1)
		}
	}
}

// stop ends every test, and lets waiting pages go. Without it, a restart would
// wait for transfers that can't lead to a result any more.
func (g *registry) stop() {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, t := range g.tests {
		t.end()
	}
	close(g.stopping)
}

// sweep forgets finished tests, and clients whose allowance is full again.
// The privacy policy relies on this: it is how addresses get deleted.
func (g *registry) sweep(now time.Time) {
	g.moves.sweep(now)
	g.mu.Lock()
	defer g.mu.Unlock()
	g.today(now) // starts a new day on time
	g.endQuiet(now)
	maps.DeleteFunc(g.tests, func(_ string, t *speedTest) bool { return now.Sub(t.start) >= testLife })
	maps.DeleteFunc(g.buckets, func(c string, _ bucket) bool {
		return refill(g.buckets, c, g.limits.PerHour, now).tokens >= float64(g.limits.PerHour)
	})
}

// clientKey identifies who is asking: an IPv4 address, or an IPv6 /64, since
// one home normally has a whole /64 to itself.
func clientKey(r *http.Request, trustProxy bool) string {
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
		return host
	}
	ip = ip.Unmap().WithZone("")
	if ip.Is6() {
		p, _ := ip.Prefix(64)
		return p.String()
	}
	return ip.String()
}
