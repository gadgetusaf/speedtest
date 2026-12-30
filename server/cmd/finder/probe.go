package main

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Three companies that have nothing to do with each other. The internet is down
// only if none of them answers.
var publicServices = [3]netip.Addr{
	netip.MustParseAddr("1.1.1.1"), // Cloudflare
	netip.MustParseAddr("8.8.8.8"), // Google
	netip.MustParseAddr("9.9.9.9"), // Quad9
}

const (
	pingWait   = time.Second
	slowWait   = 4 * time.Second         // for lookups and the owner's site
	serverWait = 1300 * time.Millisecond // per name server, so that three fit in slowWait
	farthest   = 6                       // steps in which the provider must show up
	plentySize = 64                      // steps for an ordinary ping
)

// network is how this computer is connected right now.
type network struct {
	offline bool       // there is no way out at all
	router  netip.Addr // invalid if it can't be found
	vpn     bool       // internet traffic leaves some other way than the router's connection
	noIPv4  bool       // the way out, if offline, is only for IPv6
}

// prober asks the questions; tests replace it.
type prober interface {
	network() network
	// The first try is a ping. The second also tries to connect, since some
	// networks and routers don't answer pings.
	router(a netip.Addr, second bool) (time.Duration, bool)
	public(i int, second bool) (time.Duration, bool)
	// step says if anyone answers that many steps away.
	step(n int) (time.Duration, bool)
	// findProvider returns how many steps away the provider begins, or 0.
	findProvider(router netip.Addr) int
	lookup() bool
	site() bool
}

type realProber struct{ siteURL string }

func (realProber) network() network {
	router, iface := defaultRoute()
	n := network{router: router}
	from, ok := wayOut(net.Dial)
	if !ok {
		return cutOff(net.Dial)
	}
	if i, err := net.InterfaceByIndex(iface); err == nil {
		n.vpn = true
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			if own, ok := a.(*net.IPNet); ok && own.IP.Equal(from.AsSlice()) {
				n.vpn = false
			}
		}
	}
	return n
}

const noIPv4 = "This connection only has IPv6. The finder needs IPv4, so it can't check anything here."

// wayOut asks the system from which address it would reach the internet. Nothing is sent.
func wayOut(dial func(network, address string) (net.Conn, error)) (from netip.Addr, ok bool) {
	c, err := dial("udp4", net.JoinHostPort(publicServices[0].String(), "443"))
	if err != nil {
		return from, false
	}
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).AddrPort().Addr().Unmap(), true
}

// cutOff tells apart no network at all from one that only has IPv6.
func cutOff(dial func(network, address string) (net.Conn, error)) network {
	c, err := dial("udp6", "[2606:4700:4700::1111]:443")
	if err == nil {
		c.Close()
	}
	return network{offline: true, noIPv4: err == nil}
}

// adapter is one of Windows' network connections.
type adapter struct {
	kind   uint32
	about  string
	index  int
	router netip.Addr
	own    []netip.Addr
}

// windowsTunnel tells a VPN by the kind and the description that Windows gives. The names are
// from what these programs call their adapters, and not tried with each of them.
func windowsTunnel(kind uint32, about string) bool {
	const ppp, tunnel, other = 23, 131, 53 // 53 is also what Wintun uses, and so WireGuard
	if kind == ppp || kind == tunnel || kind == other {
		return true
	}
	about = strings.ToLower(about) // some VPNs look like cable
	return slices.ContainsFunc([]string{"vpn", "tap-", "anyconnect", "pangp", "juniper", "wireguard", "wintun", "zerotier", "tailscale"}, func(s string) bool { return strings.Contains(about, s) })
}

// homeAdapter picks the connection to the home router. With both cable and Wi-Fi, it is
// the one that traffic leaves by; if that is a VPN, the first of the others.
func homeAdapter(list []adapter, from netip.Addr) (router netip.Addr, iface int) {
	for _, a := range list {
		if windowsTunnel(a.kind, a.about) || !a.router.Is4() || a.router.IsUnspecified() {
			continue
		}
		if slices.Contains(a.own, from) {
			return a.router, a.index
		}
		if iface == 0 {
			router, iface = a.router, a.index
		}
	}
	return
}

func (realProber) router(a netip.Addr, second bool) (time.Duration, bool) {
	return ask(a, second, 80, 443, 53)
}
func (realProber) public(i int, second bool) (time.Duration, bool) {
	return ask(publicServices[i], second, 443)
}

// stopwatch starts one. Windows has its own.
var stopwatch = func() (elapsed func() time.Duration) {
	start := time.Now()
	return func() time.Duration { return time.Since(start) }
}

// ask pings, and on a second try also connects. Being refused is an answer too.
func ask(a netip.Addr, second bool, ports ...uint16) (time.Duration, bool) {
	if !a.IsValid() {
		return 0, false
	}
	type answer struct {
		rtt time.Duration
		ok  bool
	}
	answers := make(chan answer, 1+len(ports))
	go func() {
		r, err := ping(a, plentySize, pingWait)
		answers <- answer{r.rtt, err == nil && !r.expired}
	}()
	n := 1
	if second {
		for _, port := range ports {
			n++
			go func() {
				elapsed := stopwatch()
				c, err := net.DialTimeout("tcp4", netip.AddrPortFrom(a, port).String(), pingWait)
				if err == nil {
					c.Close()
				}
				answers <- answer{elapsed(), err == nil || refused(err)}
			}()
		}
	}
	for range n {
		if x := <-answers; x.ok {
			return x.rtt, true
		}
	}
	return 0, false
}

// refused also knows Windows' own number, which Go's ECONNREFUSED isn't there.
func refused(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.Errno(10061))
}

func (realProber) step(n int) (time.Duration, bool) {
	r, err := ping(publicServices[0], n, pingWait)
	return r.rtt, err == nil
}

// Addresses that providers use inside their own network.
var providerInside = netip.MustParsePrefix("100.64.0.0/10")

func (realProber) findProvider(router netip.Addr) int {
	var found [farthest + 1]bool
	var wg sync.WaitGroup
	for n := 2; n <= farthest; n++ { // step 1 is the router
		wg.Go(func() {
			r, err := ping(publicServices[0], n, pingWait)
			// A private address may be a second router at home, so it isn't used.
			found[n] = err == nil && r.expired && r.from != router && (!r.from.IsPrivate() || providerInside.Contains(r.from))
		})
	}
	wg.Wait()
	for n, ok := range found {
		if ok {
			return n
		}
	}
	return 0
}

// Go's own resolver, because the system's can't always tell "no such name", which
// is a working answer, from no answer.
var resolver = newResolver((&net.Dialer{}).DialContext)

type dialer func(ctx context.Context, network, address string) (net.Conn, error)

// newResolver goes on to the next name server sooner than Go's usual 5 seconds,
// as the system does too. One dead server of several is no outage.
func newResolver(dial dialer) *net.Resolver {
	return &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
		c, err := dial(ctx, network, address)
		if u, ok := c.(*net.UDPConn); ok && err == nil {
			return hasty{u}, nil // Go must still see that it carries packets
		}
		return c, err
	}}
}

type hasty struct{ *net.UDPConn }

func (h hasty) SetDeadline(t time.Time) error {
	if soon := time.Now().Add(serverWait); t.After(soon) {
		t = soon
	}
	return h.UDPConn.SetDeadline(t)
}

// lookup asks for a name that doesn't exist, so no saved answer can hide a failure.
func (realProber) lookup() bool { return lookup(resolver) }

func lookup(resolver *net.Resolver) bool {
	return resolves(resolver, fmt.Sprintf("finder-%08x.example.com.", rand.Uint32()))
}

// publicResolvers ask one public service each, whatever this computer is set to.
var publicResolvers = func() (all [len(publicServices)]*net.Resolver) {
	for i, a := range publicServices {
		all[i] = newResolver(func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, netip.AddrPortFrom(a, 53).String())
		})
	}
	return all
}()

func (realProber) name(service int, name string) (time.Duration, bool) {
	r := resolver
	if service > 0 {
		r = publicResolvers[service-1]
	}
	elapsed := stopwatch()
	ok := resolves(r, name)
	return elapsed(), ok
}

// resolves is true for any answer, even that there is no such name.
func resolves(resolver *net.Resolver, name string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), slowWait)
	defer cancel()
	_, err := resolver.LookupNetIP(ctx, "ip4", name)
	var no *net.DNSError
	return err == nil || errors.As(err, &no) && no.IsNotFound
}

func (p realProber) site() bool {
	client := http.Client{Timeout: slowWait, Transport: &http.Transport{DisableKeepAlives: true}}
	res, err := client.Get(p.siteURL)
	if err != nil {
		return false
	}
	res.Body.Close()
	return res.StatusCode < 500
}
