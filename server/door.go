package main

import (
	"io"
	"log"
	"net"
	"net/netip"
	"sync"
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
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || d.c.TrustProxy && (len(d.c.Proxies) == 0 || trusted(d.c.Proxies, ip)) {
		return ""
	}
	if ip.Is6() {
		p, _ := ip.Prefix(64)
		return p.String()
	}
	return ip.String()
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

// guest makes room when it closes.
type guest struct {
	net.Conn
	leave func()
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
