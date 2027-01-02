package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

const (
	helpRoomName = "0123456789abcdef0123456789abcdef"
	helpSecretA  = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	helpSecretB  = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	helpSecretC  = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
)

var helpSocket = []string{"Connection", "Upgrade", "Upgrade", "websocket", "Sec-WebSocket-Version", "13", "Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="}

// helpPage is a browser's side, by hand.
type helpPage struct {
	t    *testing.T
	conn net.Conn
	r    *bufio.Reader
}

// helpFrame masks its data, as browsers do.
func helpFrame(first byte, data string) []byte {
	h := frameHeader(0, len(data))
	h[0] = first
	h[1] |= 0x80
	h = append(h, 9, 8, 7, 6)
	for i := range len(data) {
		h = append(h, data[i]^[]byte{9, 8, 7, 6}[i%4])
	}
	return h
}

func (c client) helpLine() helpPage {
	c.t.Helper()
	conn, r := c.dial("/api/help")
	return helpPage{c.t, conn, r}
}

func (c client) join(hello string) helpPage {
	c.t.Helper()
	p := c.helpLine()
	p.text(hello + " " + helpRoomName)
	return p
}

func (p helpPage) text(s string)   { p.conn.Write(helpFrame(0x80|opText, s)) }
func (p helpPage) binary(s string) { p.conn.Write(helpFrame(0x80|opBinary, s)) }

// read returns the next frame that isn't a tick: its text, "bin:…", or "close:<code>".
func (p helpPage) read() string {
	p.t.Helper()
	for {
		var h [2]byte
		if _, err := io.ReadFull(p.r, h[:]); err != nil {
			return "cut: " + err.Error()
		}
		size := int(h[1])
		if size == 126 {
			var b [2]byte
			io.ReadFull(p.r, b[:])
			size = int(binary.BigEndian.Uint16(b[:]))
		}
		data := make([]byte, size)
		io.ReadFull(p.r, data)
		switch h[0] {
		case 0x80 | opText:
			if string(data) != "tick" {
				return string(data)
			}
		case 0x80 | opBinary:
			return "bin:" + string(data)
		case 0x80 | opClose:
			return fmt.Sprintf("close:%d", binary.BigEndian.Uint16(data))
		default:
			return fmt.Sprintf("frame %x:%s", h[0], data)
		}
	}
}

func (p helpPage) wants(want string) {
	p.t.Helper()
	if got := p.read(); got != want {
		p.t.Fatalf("got %.80q; want %q", got, want)
	}
}

func (c client) pair() (helper, helped helpPage) {
	c.t.Helper()
	helper = c.join("helper " + helpSecretA)
	helper.wants("wait")
	helped = c.join("helped " + helpSecretB)
	helped.wants("here 1")
	helper.wants("here 1")
	return
}

func (c client) helpState(look func(v *helpers) bool) func() bool {
	return func() bool {
		c.reg.helps.mu.Lock()
		defer c.reg.helps.mu.Unlock()
		return look(c.reg.helps)
	}
}

func TestHelpPassesFramesBothWaysAndKeepsNothing(t *testing.T) {
	var logged bytes.Buffer
	log.SetOutput(&logged)
	defer log.SetOutput(io.Discard)
	c := serve(t, Config{}, nil)
	helper, helped := c.pair()
	helped.binary("one")
	helped.binary("two")
	helper.wants("bin:one")
	helper.wants("bin:two")
	big := strings.Repeat("x", maxHelpFrame)
	helper.binary(big)
	helped.wants("bin:" + big)
	helper.conn.Write(helpFrame(opBinary, "in ")) // in two parts, with a ping between
	helper.conn.Write(helpFrame(0x80|opPing, "hi"))
	helper.conn.Write(helpFrame(0x80, "parts"))
	helped.wants("bin:in parts")
	helper.wants(fmt.Sprintf("frame %x:hi", 0x80|opPong))

	helped.text("bye")
	helped.wants("close:1000")
	helper.wants("close:4006")
	eventually(t, "no address is left but for the limit", c.helpState(func(v *helpers) bool {
		return v.conns == 0 && len(v.connsBy) == 0 && v.rooms[helpRoomName].client == ""
	}))
	if logged.Len() > 0 {
		t.Errorf("logged %s", &logged)
	}
	c.reg.sweep(time.Now().Add(helpLife))
	if v := c.reg.helps; v.rooms[helpRoomName].client != "" || len(v.buckets) != 0 {
		t.Errorf("after an hour: %q, %d buckets", v.rooms[helpRoomName].client, len(v.buckets))
	}
	c.reg.sweep(time.Now().Add(2 * helpLife)) // until then, pages that were away can learn that it is over
	if v := c.reg.helps; len(v.rooms) != 0 {
		t.Errorf("after two hours: %d rooms", len(v.rooms))
	}
}

func TestHelpCodeWorksForOnePairOnly(t *testing.T) {
	c := serve(t, Config{}, nil)
	c.join("helped " + helpSecretB).wants("close:4001") // nobody made this code
	helper, helped := c.pair()
	for _, hello := range []string{"helper ", "helped "} {
		c.join(hello + helpSecretC).wants("close:4002")
	}
	// Each secret holds only its own place.
	c.join("helper " + helpSecretB).wants("close:4002")
	c.join("helped " + helpSecretA).wants("close:4002")
	helped.binary("still here")
	helper.wants("bin:still here")

	// The server lets go of closed connections a moment later, and one address can only have a few.
	eventually(t, "only the pair is connected", c.helpState(func(v *helpers) bool { return v.conns == 2 }))

	// Not while one of them is away, either.
	helped.conn.Close()
	helper.wants("gone")
	c.join("helped " + helpSecretC).wants("close:4002")
	helper.text("bye")
	helper.wants("close:1000")
	c.join("helped " + helpSecretC).wants("close:4002")
	c.join("helper " + helpSecretC).wants("close:4002")
	c.join("helped " + helpSecretB).wants("close:4006") // the real one learns what happened
}

func TestHelpComesBack(t *testing.T) {
	c := serve(t, Config{}, nil)
	helper, helped := c.pair()
	// A phone's connection may be dead without the server knowing yet.
	again := c.join("helped " + helpSecretB)
	again.wants("here 2")
	helper.wants("here 2")
	helped.wants("close:4005")
	again.binary("new")
	helper.wants("bin:new")
	helped.binary("old")
	again.conn.Close()
	helper.wants("gone") // and not what the old connection still sent
	helper.binary("lost")
	last := c.join("helped " + helpSecretB)
	last.wants("here 3")
	helper.wants("here 3")
	// Both away, and back in the other order.
	helper.conn.Close()
	last.wants("gone")
	last.conn.Close()
	eventually(t, "both are gone", c.helpState(func(v *helpers) bool { return v.conns == 0 }))
	last = c.join("helped " + helpSecretB)
	last.wants("wait")
	helper = c.join("helper " + helpSecretA)
	helper.wants("here 4")
	last.wants("here 4")
}

func TestHelpHangsUpOnBadInput(t *testing.T) {
	long := strings.Repeat("a", 200)
	for name, in := range map[string][]byte{
		"no hello":              helpFrame(0x80|opBinary, "helper "+helpSecretA),
		"unknown role":          helpFrame(0x80|opText, "owner "+helpSecretA),
		"short secret":          helpFrame(0x80|opText, "helper aa"),
		"no secret":             helpFrame(0x80|opText, "helper"),
		"not hex":               helpFrame(0x80|opText, "helper "+strings.Repeat("g", 64)+" "+helpRoomName),
		"long secret":           helpFrame(0x80|opText, "helper "+helpSecretA+"aa "+helpRoomName),
		"no room":               helpFrame(0x80|opText, "helper "+helpSecretA),
		"a bad room":            helpFrame(0x80|opText, "helper "+helpSecretA+" "+strings.ToUpper(helpRoomName)+"X"),
		"big":                   helpFrame(0x80|opBinary, strings.Repeat("a", maxHelpFrame+1)),
		"huge":                  {0x82, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 2, 3, 4},
		"big in parts":          append(helpFrame(opBinary, strings.Repeat("a", maxHelpFrame)), helpFrame(0x80, "a")...),
		"unknown kind":          helpFrame(0x83, "a"),
		"a part of nothing":     helpFrame(0x80, "a"),
		"a new one within one":  append(helpFrame(opText, "a"), helpFrame(0x80|opText, "b")...),
		"a long ping":           helpFrame(0x80|opPing, long),
		"a ping in parts":       helpFrame(opPing, "a"),
		"unmasked":              append(frameHeader(opText, 4), "aaaa"...),
		"many empty ones":       bytes.Repeat(helpFrame(0x80|opPong, ""), helpBurst+5),
		"many parts of nothing": append(helpFrame(opBinary, ""), bytes.Repeat(helpFrame(0, ""), helpBurst+5)...),
	} {
		t.Run(name, func(t *testing.T) {
			c := serve(t, Config{}, nil)
			p := c.helpLine()
			p.conn.Write(in)
			p.wants("close:4007")
			if len(c.reg.helps.rooms) != 0 {
				t.Error("it got a room")
			}
		})
	}
}

func TestHelpLimitsWhatOneSideSends(t *testing.T) {
	for name, frame := range map[string]string{"many": "x", "much": strings.Repeat("x", maxHelpFrame)} {
		t.Run(name, func(t *testing.T) {
			c := serve(t, Config{}, nil)
			helper, helped := c.pair()
			go func() {
				for range 2 * helpBurst {
					helped.binary(frame)
				}
			}()
			got := 0
			for {
				s := helper.read()
				if s == "gone" {
					break
				}
				if s != "bin:"+frame {
					t.Fatalf("got %.40q", s)
				}
				got++
			}
			if got > helpBurst || got*len(frame) > helpBurstBytes {
				t.Errorf("%d got through", got)
			}
		})
	}
	now := time.Now()
	a := newAllowance(now)
	for i := range 3600 { // what the page sends at its busiest
		if now = now.Add(500 * time.Millisecond); !a.spend(400, now) {
			t.Fatalf("refused frame %d", i)
		}
	}
}

// A slow reader is dropped, and never holds up the other side.
func TestHelpSlowReader(t *testing.T) {
	near, far := net.Pipe() // without any buffer, so one frame is enough to block it
	defer far.Close()
	l := newHelpLine(near)
	stopping := make(chan struct{})
	done := make(chan struct{})
	go func() { l.write(stopping); close(done) }()
	for range maxHelpQueue + 2 {
		l.put(opBinary, []byte("x"))
	}
	if !l.ended() {
		t.Error("still waits for it")
	}
	near.Close()
	<-done
}

func TestHelpDeadline(t *testing.T) {
	// Without real waiting: the deadlines a silent page gets.
	near, far := net.Pipe()
	go io.Copy(io.Discard, far)
	d := &helpDeadlines{Conn: near}
	l := newHelpLine(d)
	go func() { far.Write(helpFrame(0x80|opPing, "")); far.Write(helpFrame(0x80|opText, "tick")) }()
	in := bufio.NewReader(near)
	if op, data := l.next(in, newAllowance(time.Now())); op != opText || string(data) != "tick" || !d.read.IsZero() {
		t.Errorf("%x %q: before it has a place, it got until %v", op, data, d.read)
	}
	l.seated = true
	go far.Write(helpFrame(0x80|opText, "tick"))
	l.next(in, newAllowance(time.Now()))
	if left := time.Until(d.read); left > 30*time.Second || left < helpTick {
		t.Errorf("silence is noticed after %v", left)
	}
}

type helpDeadlines struct {
	net.Conn
	read time.Time
}

func (d *helpDeadlines) SetReadDeadline(t time.Time) error { d.read = t; return nil }

func TestHelpEndsAfterAnHour(t *testing.T) {
	c := serve(t, Config{}, nil)
	c.join("helper " + helpSecretA).wants("wait")
	age := func(d time.Duration) {
		c.reg.helps.mu.Lock()
		defer c.reg.helps.mu.Unlock()
		c.reg.helps.rooms[helpRoomName].made = time.Now().Add(-d)
	}
	age(helpLife - 300*time.Millisecond)
	helped := c.join("helped " + helpSecretB)
	helped.wants("here 1")
	helped.wants("close:4003")
	age(helpLife)
	c.join("helped " + helpSecretB).wants("close:4003")
	c.join("helper " + helpSecretA).wants("close:4003")
}

func TestHelpEndsWithTheServer(t *testing.T) {
	c := serve(t, Config{}, nil)
	helper, helped := c.pair()
	c.reg.stop()
	helper.wants("close:1001")
	helped.wants("close:1001")

	// The one that comes back doesn't know them, and needs the helper first.
	next := serve(t, Config{}, nil)
	next.join("helped " + helpSecretB).wants("close:4001")
	next.join("helper " + helpSecretA).wants("wait")
	next.join("helped " + helpSecretB).wants("here 1")
}

func TestHelpRefusals(t *testing.T) {
	dir := t.TempDir()
	blocks, err := openBlocks(dir)
	if err != nil {
		t.Fatal(err)
	}
	c := serve(t, Config{Blocks: blocks}, nil)
	path := "/api/help"
	for _, x := range []struct {
		what, path string
		headers    []string
		want       int
	}{
		{"no upgrade", path, nil, http.StatusUpgradeRequired},
		{"another site", path, append(helpSocket, "Sec-Fetch-Site", "cross-site"), http.StatusForbidden},
		{"a neighbor site", path, append(helpSocket, "Sec-Fetch-Site", "same-site"), http.StatusForbidden},
		{"another site's origin", path, append(helpSocket, "Origin", "https://evil.example"), http.StatusForbidden},
		{"a hidden origin", path, append(helpSocket, "Origin", "null"), http.StatusForbidden},
		{"a name in the address", path + "/" + helpRoomName, helpSocket, http.StatusNotFound},
	} {
		if status, _, _ := c.do("GET", x.path, nil, x.headers...); status != x.want {
			t.Errorf("%s: %d; want %d", x.what, status, x.want)
		}
	}
	for range helpConnsTo {
		c.helpLine()
	}
	if status, _, _ := c.do("GET", path, nil, helpSocket...); status != http.StatusTooManyRequests {
		t.Errorf("one connection too many: %d", status)
	}
	if _, err := blocks.add("127.0.0.1", "", 1, time.Now()); err != nil {
		t.Fatal(err)
	}
	if status, _, _ := c.do("GET", path, nil, helpSocket...); status != http.StatusForbidden {
		t.Errorf("blocked: %d", status)
	}
}

func TestHelpRoomLimits(t *testing.T) {
	now := time.Now()
	line := func() *helpLine { return newHelpLine(nil) }
	open := func(v *helpers, name, client string, now time.Time) int {
		_, why := v.join(name, client, helperSide, helpSecretA, line(), now)
		return why
	}
	t.Run("per client", func(t *testing.T) {
		v := newHelpers()
		for i := range maxHelpsEach {
			if why := open(v, fmt.Sprint(i), "a", now); why != 0 {
				t.Fatalf("room %d: %d", i, why)
			}
		}
		if open(v, "more", "a", now) != helpBusy || open(v, "more", "b", now) != 0 {
			t.Error("the limit is wrong, or not per client")
		}
		// An abandoned room gives up its place, and gets it back only if one is free.
		m := v.rooms["0"]
		v.leave(m, helperSide, m.seats[0].line, false, now)
		later := now.Add(helpGrace)
		if open(v, "new", "a", later.Add(-1)) != helpBusy || open(v, "new", "a", later) != 0 || open(v, "0", "a", later) != helpBusy {
			t.Error("an abandoned room")
		}
		m = v.rooms["1"]
		v.leave(m, helperSide, m.seats[0].line, true, now)
		if why := open(v, "0", "a", later); why != 0 {
			t.Errorf("with a free place again: %d", why)
		}
	})
	t.Run("per hour", func(t *testing.T) {
		v := newHelpers()
		for i := range helpsPerHour + 1 {
			name := fmt.Sprint(i)
			if why := open(v, name, "a", now); (why == helpBusy) != (i == helpsPerHour) {
				t.Fatalf("room %d: %d", i, why)
			}
			if m := v.rooms[name]; m != nil {
				v.leave(m, helperSide, m.seats[0].line, true, now)
			}
		}
	})
	t.Run("in all", func(t *testing.T) {
		v := newHelpers()
		for i := range maxHelps + 1 {
			if why := open(v, fmt.Sprint(i), fmt.Sprint(i), now); (why == helpBusy) != (i == maxHelps) {
				t.Fatalf("room %d: %d", i, why)
			}
		}
	})
	t.Run("connections in all", func(t *testing.T) {
		v := newHelpers()
		for i := range helpConns + 1 {
			if _, ok := v.open(fmt.Sprint(i)); ok != (i < helpConns) {
				t.Fatalf("connection %d: %v", i, ok)
			}
		}
	})
}

// The names of rooms are the same kind of text, but the two never meet.
func TestHelpAndMoveRoomsAreApart(t *testing.T) {
	c := serve(t, Config{}, nil)
	c.join("helper " + helpSecretA).wants("wait")
	if status, _, _ := c.do("POST", "/api/move/"+helpRoomName+"/receive", nil); status != http.StatusNotFound {
		t.Errorf("got %d", status)
	}
}

// Browsers wait for the server to hang up, so it does as soon as they answered its goodbye. On a
// clock that only moves while everything sleeps, so that a slow machine can't look like waiting.
func TestHelpHangsUpAtOnceWhenAnswered(t *testing.T) {
	srvsocketHostileRun(t, func(t *testing.T, s srvsocketHostileSite) {
		conn, r := s.open("/api/help")
		p := helpPage{t, conn, r}
		p.text("helped " + helpSecretB + " " + helpRoomName)
		p.wants("close:4001")
		start := time.Now()
		p.conn.Write(append(helpFrame(0x80|opBinary, "late"), helpFrame(0x80|opClose, "\x0f\xa1")...))
		if _, err := p.r.ReadByte(); err != io.EOF || time.Since(start) != 0 {
			t.Errorf("%v after %v", err, time.Since(start))
		}
	})
}

// Each return makes the other page start anew.
func TestHelpReturnsAreLimited(t *testing.T) {
	v, now := newHelpers(), time.Now()
	join := func(side int, secret string, now time.Time) int {
		_, why := v.join("r", "a", side, secret, newHelpLine(nil), now)
		return why
	}
	join(helperSide, helpSecretA, now)
	join(helpedSide, helpSecretB, now)
	n := 0
	for join(helperSide, helpSecretA, now) == 0 {
		if n++; n > 100 {
			t.Fatal("no limit")
		}
	}
	if n != helpReturns {
		t.Errorf("came back %d times at once", n)
	}
	if v.rooms["r"].seats[helperSide].line == nil || v.rooms["r"].seats[helperSide].line.ended() {
		t.Error("a return that was refused took the connection that works")
	}
	if why := join(helpedSide, helpSecretB, now); why != 0 {
		t.Errorf("the other side had to wait too: %d", why)
	}
	for i := range 100 { // a page with a bad connection, which tries every 10 seconds
		now = now.Add(11 * time.Second)
		if why := join(helperSide, helpSecretA, now); why != 0 {
			t.Fatalf("try %d after a wait: %d", i, why)
		}
	}
}
