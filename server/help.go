package main

import (
	"bufio"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"io"
	"maps"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Helping someone from afar. Two pages meet in a room, and small encrypted frames
// go from one to the other. The browsers make the key and the room's name from a
// code that never reaches us, so we can't read them. Nothing is kept or logged.
//
// Binary frames are passed on as they are. Text frames are between a page and this
// server, so neither page can make up what the server says to the other:
//
//	page:   "helper <secret> <room>" or "helped <secret> <room>" first, "tick" as an answer, "bye"
//	server: "wait" (nobody else yet), "here <n>" (both are there, for the nth time),
//	        "gone" (the other's connection was lost), "tick"
//
// The room is in there and not in the address, as a proxy that logs addresses could
// otherwise tell who helped whom.
//
// The secret is 64 hex digits that a page makes up for itself. It holds the page's
// place in the room, so that it can come back but nobody else can take over.

const (
	helpLife     = time.Hour
	helpTick     = 10 * time.Second
	helpIdle     = 25 * time.Second // a page answers each tick; without that, it is gone
	helpHello    = 10 * time.Second // to say who it is
	helpWrite    = 10 * time.Second // for one frame
	helpGrace    = 30 * time.Second // an empty room then gives up its place, but can get one again
	maxHelpFrame = 16 << 10
	// Frames waiting for a slow reader. All that the other side may send at once fits, or a busy
	// server would drop someone who did nothing wrong.
	maxHelpQueue = helpBurst + 4
	maxHelps     = 50
	maxHelpsEach = 5    // rooms per client
	maxHelpRooms = 1000 // with those that are over or empty, until their hour ends; older ones don't count
	helpsPerHour = 30   // new rooms per client
	helpConns    = 200
	helpConnsTo  = 10 // per client, which may be both sides and their lost connections

	// What one page may send. The page itself stays under 2 small frames a second.
	helpBurst, helpPerSec           = 20, 5
	helpBurstBytes, helpBytesPerSec = 64 << 10, 8 << 10
	// Each return makes the other page start anew, so nobody may do it all the time. A page
	// that keeps losing its connection waits up to 10 seconds between tries.
	helpReturns, helpReturnsPerSec = 8, 0.1
)

// Why the server ends a connection, as the WebSocket's close code.
const (
	helpNothing  = 4001 // no room of this name
	helpUsed     = 4002 // someone else has this place, or the room is over
	helpExpired  = 4003 // its hour is over
	helpBusy     = 4004 // too many rooms
	helpReplaced = 4005 // the same page connected again
	helpLeft     = 4006 // the other person ended it
	helpBroke    = 4007 // this page broke the rules
	helpLost     = 4008 // it went silent, or came back too often; it may try again
	helpRestart  = closeRestart
	helpGone     = 1000 // it said goodbye itself; the page relies on this meaning nothing else
)

const (
	helperSide = iota
	helpedSide
)

type helpRoom struct {
	client string // who opened it; empty once it's over
	made   time.Time
	seen   time.Time // when a page last left it
	over   bool
	met    uint16 // how often both were there
	seats  [2]seat
}

type seat struct {
	taken bool
	owner [32]byte // the hash of the page's secret
	line  *helpLine
	back  *allowance // for coming back
}

func (m *helpRoom) live(now time.Time) bool {
	return !m.over && now.Sub(m.made) < helpLife && (m.seats[0].line != nil || m.seats[1].line != nil || now.Sub(m.seen) < helpGrace)
}

type helpers struct {
	mu        sync.Mutex
	rooms     map[string]*helpRoom
	buckets   map[string]bucket
	conns     int
	connsBy   map[string]int    // by client
	connsNear map[string]int    // by IPv6 /48
	wide      map[string]bucket // by IPv6 /48
}

func newHelpers() *helpers {
	return &helpers{rooms: map[string]*helpRoom{}, buckets: map[string]bucket{}, connsBy: map[string]int{}, connsNear: map[string]int{}, wide: map[string]bucket{}}
}

func (v *helpers) sweep(now time.Time) {
	v.mu.Lock()
	defer v.mu.Unlock()
	// A page that was offline when the hour ended has to learn that it is over. Its own hour began
	// when it agreed, which was within this one. Nobody's address is needed for that.
	maps.DeleteFunc(v.rooms, func(_ string, m *helpRoom) bool {
		if now.Sub(m.made) >= helpLife {
			m.client = ""
		}
		return now.Sub(m.made) >= 2*helpLife
	})
	forget(v.buckets, helpsPerHour, now)
	forget(v.wide, widePerHour*helpsPerHour, now)
}

// open counts a connection, or refuses it.
func (v *helpers) open(client string) (release func(), ok bool) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.conns >= helpConns || !hold(v.connsBy, v.connsNear, client, helpConnsTo) {
		return nil, false
	}
	v.conns++
	return func() {
		v.mu.Lock()
		defer v.mu.Unlock()
		v.conns--
		letGo(v.connsBy, v.connsNear, client)
	}, true
}

// join seats a page in a room, or returns why it can't have the place.
func (v *helpers) join(name, client string, side int, secret string, l *helpLine, now time.Time) (*helpRoom, int) {
	owner := sha256.Sum256([]byte(secret))
	v.mu.Lock()
	defer v.mu.Unlock()
	m := v.rooms[name]
	if m != nil && now.Sub(m.made) >= helpLife {
		return nil, helpExpired
	}
	if m == nil && side == helpedSide {
		return nil, helpNothing
	}
	mine := m != nil && m.seats[side].taken && subtle.ConstantTimeCompare(m.seats[side].owner[:], owner[:]) == 1
	if m != nil && m.over && mine {
		return nil, helpLeft
	}
	if m != nil && !mine && (m.over || m.seats[side].taken) {
		return nil, helpUsed
	}
	// A room that changes hands counts for its new address, which must have a place for it too.
	if mine && side == helperSide && client != m.client && m.live(now) {
		if _, full := v.count(client, m, now); full {
			return nil, helpBusy
		}
	}
	if mine && !m.seats[side].back.spend(0, now) {
		m.seats[side].back.frames = 0 // or tries that were refused would keep it out for good
		return nil, helpLost          // the page tries again a little later
	}
	if m == nil || !m.live(now) {
		if !v.place(client, m == nil, now) {
			return nil, helpBusy
		}
	}
	if m == nil {
		m = &helpRoom{client: client, made: now}
		v.rooms[name] = m
	}
	s, other := &m.seats[side], m.seats[1-side].line
	if s.line != nil {
		s.line.end(helpReplaced)
	}
	if !s.taken {
		s.back = &allowance{frames: helpReturns, at: now, most: helpReturns, perSec: helpReturnsPerSec}
	}
	s.taken, s.owner, s.line = true, owner, l
	if side == helperSide {
		m.client = client // it may have moved to another network
	}
	if other == nil {
		l.say("wait")
		return m, 0
	}
	m.met++
	here := "here " + strconv.Itoa(int(m.met))
	l.say(here)
	other.say(here)
	return m, 0
}

// ends says when a room's hour is over.
func (v *helpers) ends(m *helpRoom) time.Time {
	v.mu.Lock()
	defer v.mu.Unlock()
	return m.made.Add(helpLife)
}

// count returns how many rooms are live, and if this client or its IPv6 /48 has its share of them
// already. One room can be left out. v.mu must be held.
func (v *helpers) count(client string, but *helpRoom, now time.Time) (all int, full bool) {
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
	return all, mine >= maxHelpsEach || near >= wideTimes*maxHelpsEach
}

// place says if there is one more for a room of this client. v.mu must be held.
func (v *helpers) place(client string, fresh bool, now time.Time) bool {
	all, full := v.count(client, nil, now)
	kept := 0
	for _, o := range v.rooms {
		if now.Sub(o.made) < helpLife {
			kept++
		}
	}
	if all >= maxHelps || full || fresh && kept >= maxHelpRooms {
		return false
	}
	return !fresh || takeBoth(v.buckets, v.wide, client, helpsPerHour, now) == 0
}

// leave frees the line but not the place, unless the page said goodbye: that is for good.
func (v *helpers) leave(m *helpRoom, side int, l *helpLine, bye bool, now time.Time) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if m.seats[side].line != l {
		return // replaced, and no longer its business
	}
	m.seats[side].line = nil
	m.seen = now
	other := m.seats[1-side].line
	if bye {
		m.over, m.client = true, "" // forget the address at once
		if other != nil {
			other.end(helpLeft)
		}
	} else if other != nil {
		other.say("gone")
	}
}

// pass hands a frame to the other page. Without one it is lost, and both start anew
// when they meet again.
func (v *helpers) pass(m *helpRoom, side int, l *helpLine, data []byte) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if other := m.seats[1-side].line; other != nil && m.seats[side].line == l {
		other.put(opBinary, data)
	}
}

// helpLine is one page's connection. Only its writer writes to it.
type helpLine struct {
	conn net.Conn
	out  chan []byte
	over chan struct{} // closed when it ends
	once sync.Once
	why  int // read only after over is closed
	// Until it has a place, pings don't earn it more time. Only for its reader.
	seated  bool
	goodbye bool // the browser's was read, so nothing more comes. Only for its reader, too.
}

func newHelpLine(conn net.Conn) *helpLine {
	return &helpLine{conn: conn, out: make(chan []byte, maxHelpQueue), over: make(chan struct{})}
}

func (l *helpLine) end(why int) {
	l.once.Do(func() { l.why = why; close(l.over) })
}

func (l *helpLine) ended() bool {
	select {
	case <-l.over:
		return true
	default:
		return false
	}
}

func (l *helpLine) say(text string) { l.put(opText, []byte(text)) }

// put never waits. Whoever reads too slowly has to connect again.
func (l *helpLine) put(op byte, data []byte) {
	select {
	case l.out <- append(frameHeader(op, len(data)), data...):
	default:
		l.end(helpLost)
	}
}

func (l *helpLine) write(stopping <-chan struct{}) {
	tick := time.NewTicker(helpTick)
	defer tick.Stop()
	for {
		var frame []byte
		select {
		case <-l.over:
			l.conn.SetWriteDeadline(time.Now().Add(time.Second))
			l.conn.Write(closeFrame(l.why))
			// Closing at once could destroy that frame on its way. The browser answers it.
			l.conn.SetReadDeadline(time.Now().Add(time.Second))
			return
		case <-stopping:
			l.end(helpRestart)
			continue
		case <-tick.C:
			frame = append(frameHeader(opText, 4), "tick"...)
		case frame = <-l.out:
		}
		l.conn.SetWriteDeadline(time.Now().Add(helpWrite))
		if _, err := l.conn.Write(frame); err != nil {
			l.end(helpLost)
		}
	}
}

// allowance limits what a page sends: every frame counts, also empty ones and pings.
type allowance struct {
	frames, bytes float64
	at            time.Time
	most, perSec  float64 // frames
}

func newAllowance(now time.Time) *allowance {
	return &allowance{helpBurst, helpBurstBytes, now, helpBurst, helpPerSec}
}

func (a *allowance) spend(bytes int, now time.Time) bool {
	s := now.Sub(a.at).Seconds()
	a.frames = math.Min(a.most, a.frames+s*a.perSec) - 1
	a.bytes = math.Min(helpBurstBytes, a.bytes+s*helpBytesPerSec) - float64(bytes)
	a.at = now
	return a.frames >= 0 && a.bytes >= 0
}

// next reads one whole message. Its op is opClose if the page said goodbye the
// WebSocket way, and 0 if the connection or the rules broke.
func (l *helpLine) next(in *bufio.Reader, a *allowance) (op byte, data []byte) {
	for {
		h, ok := readHead(in)
		if !ok {
			return 0, nil
		}
		// This may be the answer to our own goodbye. What it holds is read too, or it would pass
		// for the start of another frame.
		if h.op == opClose || l.ended() {
			if h.size <= maxHelpFrame {
				in.Discard(int(h.size))
			}
			if h.op == opClose {
				l.goodbye = true
				return opClose, nil
			}
			return 0, nil
		}
		control := h.op >= opClose
		if h.size > uint64(maxHelpFrame-len(data)) || control && (h.size > 125 || !h.last) || !a.spend(int(h.size), time.Now()) {
			l.end(helpBroke)
			return 0, nil
		}
		part := make([]byte, h.size)
		if _, err := io.ReadFull(in, part); err != nil {
			return 0, nil
		}
		h.unmask(part)
		if l.seated {
			l.conn.SetReadDeadline(time.Now().Add(helpIdle))
		}
		if l.ended() { // it set a shorter one, which that may have undone
			l.conn.SetReadDeadline(time.Now().Add(time.Second))
			return 0, nil
		}
		switch {
		case h.op == opPing:
			l.put(opPong, part)
			continue
		case h.op == opPong:
			continue
		case (h.op == 0) != (op != 0), h.op != 0 && h.op != opText && h.op != opBinary:
			l.end(helpBroke)
			return 0, nil
		case h.op != 0:
			op = h.op
		}
		data = append(data, part...)
		if h.last {
			return op, data
		}
	}
}

// readHello returns what "helper 0123… 4567…" says; ok is false if it is anything else.
func readHello(op byte, data []byte) (side int, secret, room string, ok bool) {
	who, rest, _ := strings.Cut(string(data), " ")
	secret, room, _ = strings.Cut(rest, " ")
	side = helperSide
	if who == "helped" {
		side = helpedSide
	} else if who != "helper" {
		return 0, "", "", false
	}
	if raw, err := hex.DecodeString(secret); op != opText || err != nil || len(raw) != 32 || !goodRoom(room) {
		return 0, "", "", false
	}
	return side, secret, room, true
}

func (a *api) help(w http.ResponseWriter, r *http.Request) {
	if !wantsSocket(w, r) {
		return
	}
	if !fromOwnPage(r) {
		http.Error(w, "only for this site's own page", http.StatusForbidden)
		return
	}
	client := clientKey(r, a.trusts(r))
	release, ok := a.helps.open(client)
	if !ok {
		tooMany(w, http.StatusTooManyRequests, 60)
		return
	}
	defer release()
	conn, in := upgrade(w, r)
	if conn == nil {
		return
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(helpHello))
	l := newHelpLine(conn)
	written := make(chan struct{})
	go func() { l.write(a.stopping); close(written) }()
	from, _ := clientAddress(r, a.trusts(r))
	go func() {
		if why := a.cutOff(from, l.over); why != 0 {
			l.end(why)
		}
	}()
	defer func() {
		l.end(helpLost)
		<-written
		if l.goodbye {
			return
		}
		// Until the browser has answered, for a second at most.
		rest := bufio.NewReader(io.LimitReader(in, 2*maxHelpFrame))
		for {
			h, ok := readHead(rest)
			if !ok || h.op == opClose || h.size > maxHelpFrame {
				return
			}
			rest.Discard(int(h.size))
		}
	}()

	allowed := newAllowance(time.Now())
	side, secret, name, ok := readHello(l.next(in, allowed))
	if !ok {
		l.end(helpBroke)
		return
	}
	m, why := a.helps.join(name, client, side, secret, l, time.Now())
	if m == nil {
		l.end(why)
		return
	}
	l.seated = true
	conn.SetReadDeadline(time.Now().Add(helpIdle))
	hour := time.AfterFunc(time.Until(a.helps.ends(m)), func() { l.end(helpExpired) })
	defer hour.Stop()
	bye := false
	defer func() { a.helps.leave(m, side, l, bye, time.Now()) }()
	for {
		op, data := l.next(in, allowed)
		switch {
		case op == opBinary:
			a.helps.pass(m, side, l, data)
		case op == opText && string(data) == "tick":
		case op == opText && string(data) == "bye":
			bye = true
			l.end(helpGone)
			return
		case op == opText:
			l.end(helpBroke)
			return
		default: // closed or broken; the page may come back
			return
		}
	}
}
