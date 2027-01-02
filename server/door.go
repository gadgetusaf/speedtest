package main

import (
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"
)

// Each open connection takes memory, even one that never says what it wants. Go sets no
// limit, so one computer could open them until the system ends the server. These are far
// more than visitors need: a test has about ten.
const (
	maxConns     = 3000
	maxConnsEach = 500 // from one address, if that is a visitor's own
)

type door struct {
	net.Listener
	c Config

	mu   sync.Mutex
	open int
	by   map[string]int
	said time.Time
}

func newDoor(ln net.Listener, c Config) *door {
	return &door{Listener: ln, c: c, by: map[string]int{}}
}

func (d *door) Accept() (net.Conn, error) {
	for {
		conn, err := d.Listener.Accept()
		if err != nil {
			return nil, err
		}
		from := d.key(conn.RemoteAddr())
		if d.enter(from) {
			return &guest{Conn: conn, leave: sync.OnceFunc(func() { d.leave(from) })}, nil
		}
		conn.Close()
	}
}

// key is whom a connection counts for; "" for a proxy, or for what could be one.
func (d *door) key(a net.Addr) string {
	at, err := netip.ParseAddrPort(a.String())
	if err != nil {
		return ""
	}
	ip := at.Addr().Unmap().WithZone("")
	if inside(ip) || d.c.TrustProxy && (len(d.c.Proxies) == 0 || trusted(d.c.Proxies, ip)) {
		return ""
	}
	if ip.Is6() {
		p, _ := ip.Prefix(64)
		return p.String()
	}
	return ip.String()
}

// inside says if an address is from inside a network, so that it may be a proxy's and stand for
// every visitor.
func inside(ip netip.Addr) bool {
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast()
}

func (d *door) enter(from string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.open >= maxConns || from != "" && d.by[from] >= maxConnsEach {
		if now := time.Now(); now.Sub(d.said) > time.Hour {
			d.said = now
			log.Printf("warning: too many connections at once (%d), so new ones are turned away", d.open)
		}
		return false
	}
	d.open++
	if from != "" {
		d.by[from]++
	}
	return true
}

func (d *door) leave(from string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.open--
	if from == "" {
		return
	}
	if d.by[from]--; d.by[from] == 0 {
		delete(d.by, from)
	}
}

// maxLeftBody is how much of a request's body Go reads after the handler, before it answers. If
// it knows that more is left, it doesn't wait for any.
const maxLeftBody = 256 << 10

// bodyRead counts what a handler read of a body.
type bodyRead struct {
	io.ReadCloser
	n     int64
	whole bool // read to its end
}

func (b *bodyRead) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.n += int64(n)
	b.whole = b.whole || err == io.EOF
	return n, err
}

// requests counts the open ones of each visitor. To the door, all who come through a proxy are
// the proxy, so behind one this is what keeps a single visitor from taking every connection.
type requests struct {
	mu       sync.Mutex
	by, near map[string]int // by client, and by IPv6 /48
	said     time.Time
}

func (q *requests) enter(client string) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if hold(q.by, q.near, client, maxConnsEach) {
		return true
	}
	if now := time.Now(); now.Sub(q.said) > time.Hour {
		q.said = now
		log.Printf("warning: one visitor has too many requests open at once (%d), so their new ones are turned away", q.by[client])
	}
	return false
}

func (q *requests) leave(client string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	letGo(q.by, q.near, client)
}

// fair answers a visitor's requests only while they have no more open than one may.
func (a *api) fair(next http.Handler) http.Handler {
	q := &requests{by: map[string]int{}, near: map[string]int{}}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		client := a.ownKey(r)
		if client == "" {
			next.ServeHTTP(w, r)
			return
		}
		c := http.NewResponseController(w)
		if !q.enter(client) {
			c.SetReadDeadline(time.Now()) // or Go would hold the connection until the body came
			w.Header().Set("Connection", "close")
			tooMany(w, http.StatusTooManyRequests, 60)
			return
		}
		defer q.leave(client)
		read := &bodyRead{ReadCloser: r.Body}
		if r.ContentLength != 0 {
			r.Body = read
		}
		next.ServeHTTP(w, r)
		// Go waits for what is left of the body, which may never come. Waiting for it here makes
		// it count. Reading would tell those who ask first (Expect) to send it, so they get no wait.
		// After a whole body, a deadline would spoil the connection for the next request, which
		// behind a proxy can be another visitor's.
		if r.ContentLength != 0 && !read.whole && r.ContentLength-read.n <= maxLeftBody {
			var err error
			if r.Header.Get("Expect") == "" {
				_, err = io.CopyN(io.Discard, r.Body, maxLeftBody+1)
			}
			if err == nil { // there may be more, for which Go would wait again
				c.SetReadDeadline(time.Now())
			}
		}
	})
}

// ownKey is clientKey if that is a visitor's own address, and "" if it may stand for many.
func (a *api) ownKey(r *http.Request) string {
	trust := a.trusts(r)
	ip, _ := clientAddress(r, trust)
	if !ip.IsValid() || inside(ip) || trusted(a.proxies, ip) || trust && r.Header.Get("X-Forwarded-For") == "" {
		return ""
	}
	return clientKey(r, trust)
}

// guest makes room when it closes.
type guest struct {
	net.Conn
	leave func()
	came  atomic.Int64 // bytes, with all that isn't data
}

// guestKey is where a request's context has its connection.
type guestKey struct{}

func (g *guest) Read(p []byte) (int, error) {
	n, err := g.Conn.Read(p)
	g.came.Add(int64(n))
	return n, err
}

func (g *guest) Close() error {
	defer g.leave()
	return g.Conn.Close()
}

// ReadFrom lets Linux send a file without copying it, which only works on the connection itself.
func (g *guest) ReadFrom(r io.Reader) (int64, error) {
	if c, ok := g.Conn.(io.ReaderFrom); ok {
		return c.ReadFrom(r)
	}
	return io.Copy(struct{ io.Writer }{g.Conn}, r)
}

// CloseWrite lets Go's server end a connection gently, so that the last answer isn't lost.
func (g *guest) CloseWrite() error {
	if c, ok := g.Conn.(interface{ CloseWrite() error }); ok {
		return c.CloseWrite()
	}
	return nil
}
