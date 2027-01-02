package main

import (
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"sync"
	"time"
)

// The page's drop monitor holds one WebSocket open and sends a byte every two
// seconds; each is answered with a byte. One connection means one line in a
// proxy's log, not thousands.

const (
	maxMonitors   = 200 // for the whole server
	monitorsEach  = 16  // per visitor, who may be a whole household; lost connections count until they time out
	monitorIdle   = 30 * time.Second
	monitorLife   = 13 * time.Hour // the page stops after 12
	monitorBurst  = 20
	monitorPerSec = 2
)

func (g *registry) openMonitor(client string) (release func(), ok bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.monitors >= maxMonitors || !hold(g.monitorsBy, g.monitorsNear, client, monitorsEach) {
		return nil, false
	}
	g.monitors++
	return func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.monitors--
		letGo(g.monitorsBy, g.monitorsNear, client) // at once; only the test log may keep the address
	}, true
}

// fromOwnPage is for WebSockets, which other websites may open and which Go's own
// protection lets through, as they begin with a GET.
func fromOwnPage(r *http.Request) bool {
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" {
		return site == "same-origin"
	}
	// Not every browser sends that with a WebSocket, but they all send Origin.
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true // not a browser
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	noteHost(r)
	return u.Host == r.Host
}

// noteHost tells the owner, once, if a request is refused because its page seems to be another
// website's. Some proxies put their own name for this server into Host, which then fits no page.
func noteHost(r *http.Request) {
	u, err := url.Parse(r.Header.Get("Origin"))
	if err != nil || u.Host == "" || u.Host == r.Host || r.Header.Get("Sec-Fetch-Site") != "" || r.Header.Get("X-Forwarded-For") == "" {
		return
	}
	warnHost.Do(func() {
		log.Print("warning: a request for the speed test itself, the drop monitor, My homes or helping someone was refused, as its page's address (Origin) isn't the one it asked for (Host). If these don't work on your site, in some browsers or in all, your proxy changes the Host header: it must pass it on as it is. If they do, another website tried to use them")
	})
}

var warnHost sync.Once // not in api, as fromOwnPage is used without one

// Why the server ends a connection that stays open for long, as the WebSocket's close code.
const (
	closeRestart = 1001 // the page takes this for a restart of the site, and not for a dropout
	closeBlocked = 1008
)

// cutOff waits until such a connection has to end, and returns why: the server stops, or its
// visitor was blocked since it began. It returns 0 once the connection is over by itself.
func (a *api) cutOff(from netip.Addr, over <-chan struct{}) int {
	tick := time.NewTicker(a.recheck)
	defer tick.Stop()
	for {
		select {
		case <-over:
			return 0
		case <-a.stopping:
			return closeRestart
		case now := <-tick.C:
			if !a.blocks.until(from, now).IsZero() {
				return closeBlocked
			}
		}
	}
}

// monitorLine is a monitor's connection. Answers and the server's goodbye come from different
// places, so they take turns, and nothing follows the goodbye.
type monitorLine struct {
	conn net.Conn
	mu   sync.Mutex
	over bool
}

func (l *monitorLine) Write(b []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.over {
		return 0, net.ErrClosed
	}
	n, err := l.conn.Write(b)
	if err != nil { // perhaps half a frame, so nothing can follow
		l.over = true
		l.conn.Close()
	}
	return n, err
}

func (l *monitorLine) stayOpen(until time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.over {
		l.conn.SetDeadline(until)
	}
}

func (l *monitorLine) end(why int) {
	soon := time.Now().Add(time.Second)
	l.conn.SetWriteDeadline(soon) // an answer that is stuck mustn't hold this up
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.over {
		return
	}
	l.over = true
	l.conn.SetDeadline(soon)
	l.conn.Write(closeFrame(why))
	// Closing at once could destroy that frame on its way. The browser answers it.
}

// monitorsGone waits until no monitor is open, but not for long. Otherwise the program could
// end before they heard that it does.
func (g *registry) monitorsGone(patience time.Duration) {
	for end := time.Now().Add(patience); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		g.mu.Lock()
		n := g.monitors
		g.mu.Unlock()
		if n == 0 {
			return
		}
	}
}

func (a *api) monitor(w http.ResponseWriter, r *http.Request) {
	if !wantsSocket(w, r) {
		return
	}
	// Other websites have no business holding connections open here.
	if !fromOwnPage(r) {
		http.Error(w, "only for this site's own page", http.StatusForbidden)
		return
	}
	who := a.visitor(r)
	release, ok := a.openMonitor(who.key)
	if !ok {
		http.Error(w, "too many monitors", http.StatusTooManyRequests)
		return
	}
	defer release()
	conn, in := upgrade(w, r)
	if conn == nil {
		return
	}
	defer conn.Close()
	start := time.Now()
	entry := a.log.monitorOpened(who, start)
	defer func() { a.log.monitorClosed(entry, time.Now()) }()
	conn.SetDeadline(start.Add(monitorIdle))
	line, over := &monitorLine{conn: conn}, make(chan struct{})
	defer close(over)
	from, _ := clientAddress(r, a.trusts(r))
	go func() {
		if why := a.cutOff(from, over); why != 0 {
			line.end(why)
		}
	}()
	answered := 0.0
	goodbye := readFrames(in, line, func(n int) {
		now := time.Now()
		answered++
		if n > 8 || answered > monitorBurst+monitorPerSec*now.Sub(start).Seconds() || now.Sub(start) > monitorLife {
			conn.Close() // not our page
			return
		}
		line.stayOpen(now.Add(monitorIdle))
		line.Write(append(frameHeader(opBinary, 1), 0))
	})
	if goodbye {
		line.Write(frameHeader(opClose, 0)) // or the browser calls it a broken connection
	}
}
