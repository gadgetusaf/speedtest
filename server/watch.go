package main

import (
	"net/http"
	"net/url"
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
	if g.monitors >= maxMonitors || g.monitorsBy[client] >= monitorsEach {
		return nil, false
	}
	g.monitors++
	g.monitorsBy[client]++
	return func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.monitors--
		if g.monitorsBy[client]--; g.monitorsBy[client] == 0 {
			delete(g.monitorsBy, client) // forget the address at once; only the test log may keep it
		}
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
	return err == nil && u.Host == r.Host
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
	answered := 0.0
	goodbye := readFrames(in, conn, func(n int) {
		now := time.Now()
		answered++
		if n > 8 || answered > monitorBurst+monitorPerSec*now.Sub(start).Seconds() || now.Sub(start) > monitorLife {
			conn.Close() // not our page
			return
		}
		conn.SetDeadline(now.Add(monitorIdle))
		conn.Write(append(frameHeader(opBinary, 1), 0))
	})
	if goodbye {
		conn.Write(frameHeader(opClose, 0)) // or the browser calls it a broken connection
	}
}
