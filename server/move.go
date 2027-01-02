package main

import (
	"io"
	"maps"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Moving history to another device. The sending page waits here until the
// receiving one asks, then the data goes straight from one to the other. The
// browsers encrypt it with a code that never reaches us: a room's name is made
// from that code, but only one way. Nothing is kept or logged.

const (
	moveLife     = 10 * time.Minute
	moveHold     = 20 * time.Second // per request to wait; the page then asks again
	moveGrace    = 10 * time.Second // between two of those requests, or to reconnect
	moveTime     = 2 * time.Minute  // to pass the data on
	maxMove      = 4 << 20          // bytes
	maxMoves     = 50               // waiting or moving at once, for the whole server
	maxMovesEach = 3                // and per client
	maxWaits     = 4                // requests in one room: the page has one, and may have lost some
	maxRooms     = 1000             // with the abandoned ones, until they are swept
	movesPerHour = 30               // per client: new rooms, and attempts to receive
)

type room struct {
	client  string
	made    time.Time
	seen    time.Time // when the sender last stopped waiting
	waiting int
	came    chan struct{} // closed when the receiver comes, which only one can
	data    chan delivery // from the sender, once
	taken   bool
	sending bool
}

// delivery is the sender's data, and where to say whether it all got through.
type delivery struct {
	body   io.Reader
	size   int64
	passed chan bool
}

func (m *room) live(now time.Time) bool {
	return m.taken || now.Sub(m.made) < moveLife && (m.waiting > 0 || now.Sub(m.seen) < moveGrace)
}

type movers struct {
	mu      sync.Mutex
	rooms   map[string]*room
	buckets map[string]bucket
	wide    map[string]bucket // by IPv6 /48
}

func newMovers() *movers {
	return &movers{rooms: map[string]*room{}, buckets: map[string]bucket{}, wide: map[string]bucket{}}
}

// allow counts an attempt, or returns how many seconds to wait.
func (v *movers) allow(client string, now time.Time) int {
	return int(math.Ceil(takeBoth(v.buckets, v.wide, client, movesPerHour, now).Seconds()))
}

func (v *movers) sweep(now time.Time) {
	v.mu.Lock()
	defer v.mu.Unlock()
	maps.DeleteFunc(v.rooms, func(_ string, m *room) bool { return !m.taken && now.Sub(m.made) >= moveLife })
	forget(v.buckets, movesPerHour, now)
	forget(v.wide, widePerHour*movesPerHour, now)
}

// goodRoom says if it is 32 small hex digits.
func goodRoom(name string) bool {
	return len(name) == 32 && !strings.ContainsFunc(name, func(c rune) bool { return (c < '0' || c > '9') && (c < 'a' || c > 'f') })
}

// roomName returns the room in the URL, or answers the request itself.
func roomName(w http.ResponseWriter, r *http.Request) string {
	if name := r.PathValue("room"); goodRoom(name) {
		return name
	}
	http.Error(w, "not a room", http.StatusBadRequest)
	return ""
}

func tooMany(w http.ResponseWriter, status, wait int) {
	w.Header().Set("Retry-After", strconv.Itoa(wait))
	http.Error(w, "too many at once", status)
}

// count returns how many rooms are live, and if this client or its IPv6 /48 has its share of them
// already. One room can be left out. v.mu must be held.
func (v *movers) count(client string, but *room, now time.Time) (all int, full bool) {
	mine, near, wide := 0, 0, wideOf(client)
	for _, o := range v.rooms {
		if o != but && o.live(now) {
			all++
			if o.client == client {
				mine++
			}
			if wide != "" && wideOf(o.client) == wide {
				near++
			}
		}
	}
	return all, mine >= maxMovesEach || near >= wideTimes*maxMovesEach
}

// enter opens or returns the sender's room, or says why not.
func (v *movers) enter(name, client string, now time.Time) (m *room, status, wait int) {
	v.mu.Lock()
	defer v.mu.Unlock()
	m = v.rooms[name]
	if m != nil && !m.taken && now.Sub(m.made) >= moveLife {
		return nil, http.StatusGone, 0
	}
	// Those who wait take a connection each, and nothing below holds for a room that is there.
	if m != nil && m.waiting >= maxWaits {
		return nil, http.StatusServiceUnavailable, 0
	}
	// An abandoned room gave up its place, and needs a free one to go on.
	if m == nil || !m.live(now) {
		all, full := v.count(client, nil, now)
		if all >= maxMoves || m == nil && len(v.rooms) >= maxRooms {
			return nil, http.StatusServiceUnavailable, 60
		}
		if full {
			return nil, http.StatusTooManyRequests, 60
		}
	} else if client != m.client {
		// It counts for its new address from now on, which must have a place for it too.
		if _, full := v.count(client, m, now); full {
			return nil, http.StatusTooManyRequests, 60
		}
	}
	if m == nil {
		if wait := v.allow(client, now); wait > 0 {
			return nil, http.StatusTooManyRequests, wait
		}
		m = &room{client: client, made: now, came: make(chan struct{}), data: make(chan delivery)}
		v.rooms[name] = m
	}
	m.client = client // it may have moved to another network
	m.waiting++
	return m, 0, 0
}

// moveWait answers 200 once the receiver is there, or 204 to ask again.
func (a *api) moveWait(w http.ResponseWriter, r *http.Request) {
	name := roomName(w, r)
	if name == "" {
		return
	}
	m, status, wait := a.moves.enter(name, clientKey(r, a.trusts(r)), time.Now())
	switch {
	case status == http.StatusGone:
		http.Error(w, "this code is too old", status)
		return
	case m == nil && wait == 0: // without a time to wait, the page soon asks again by itself
		http.Error(w, "too many at once", status)
		return
	case m == nil:
		tooMany(w, status, wait)
		return
	}
	defer func() {
		a.moves.mu.Lock()
		defer a.moves.mu.Unlock()
		m.waiting--
		m.seen = time.Now()
	}()
	hold := time.NewTimer(moveHold)
	defer hold.Stop()
	select {
	case <-m.came:
		w.WriteHeader(http.StatusOK)
	case <-hold.C:
		w.WriteHeader(http.StatusNoContent)
	case <-a.stopping: // the page asks again, by when we should be back
		w.WriteHeader(http.StatusNoContent)
	case <-r.Context().Done():
	}
}

// moveSend takes the data, and answers when all of it has been passed on.
func (a *api) moveSend(w http.ResponseWriter, r *http.Request) {
	name := roomName(w, r)
	if name == "" {
		return
	}
	if r.ContentLength < 1 || r.ContentLength > maxMove {
		http.Error(w, "too big, or of unknown size", http.StatusRequestEntityTooLarge)
		return
	}
	a.moves.mu.Lock()
	m := a.moves.rooms[name]
	ok := m != nil && m.taken && !m.sending
	if ok {
		m.sending = true
	}
	a.moves.mu.Unlock()
	if !ok {
		http.Error(w, "nobody is waiting for this", http.StatusConflict)
		return
	}
	setDeadline(w, time.Now().Add(moveTime))
	d := delivery{r.Body, r.ContentLength, make(chan bool, 1)}
	select {
	case m.data <- d:
	case <-time.After(moveHold):
		http.Error(w, "the other device left", http.StatusConflict)
		return
	}
	// The receiver's request reads our body, so this one has to stay until it's done.
	if !<-d.passed {
		http.Error(w, "the other device left", http.StatusConflict)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// moveReceive uses up the code, then gets what the sender sends.
func (a *api) moveReceive(w http.ResponseWriter, r *http.Request) {
	name := roomName(w, r)
	if name == "" {
		return
	}
	v, now := a.moves, time.Now()
	v.mu.Lock()
	if wait := v.allow(clientKey(r, a.trusts(r)), now); wait > 0 {
		v.mu.Unlock()
		tooMany(w, http.StatusTooManyRequests, wait)
		return
	}
	m := v.rooms[name]
	if m == nil || m.taken || !m.live(now) {
		v.mu.Unlock()
		// The same answer whether it was wrong, used, too old or abandoned.
		http.Error(w, "nothing is waiting under this code", http.StatusNotFound)
		return
	}
	m.taken = true
	close(m.came)
	v.mu.Unlock()
	defer func() {
		v.mu.Lock()
		defer v.mu.Unlock()
		delete(v.rooms, name)
	}()

	setDeadline(w, now.Add(moveHold+moveTime))
	hold := time.NewTimer(moveHold)
	defer hold.Stop()
	select {
	case d := <-m.data:
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.FormatInt(d.size, 10))
		ok := false
		defer func() { d.passed <- ok }() // whatever happens, the sender mustn't wait forever
		n, err := io.Copy(w, d.body)
		if err == nil {
			err = http.NewResponseController(w).Flush()
		}
		ok = err == nil && n == d.size
	case <-hold.C:
		http.Error(w, "the other device didn't answer", http.StatusGatewayTimeout)
	case <-r.Context().Done():
	}
}
