package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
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

// The same three over IPv6, in the same order.
var publicServices6 = [len(publicServices)]netip.Addr{
	netip.MustParseAddr("2606:4700:4700::1111"),
	netip.MustParseAddr("2001:4860:4860::8888"),
	netip.MustParseAddr("2620:fe::fe"),
}

const (
	pingWait   = time.Second
	secondWait = 3 * time.Second         // a full line can hold an answer up for longer than pingWait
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
	six     bool       // there is only a way out over IPv6, so all of this is about that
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
	from, ok := wayOut(net.Dial)
	n, find := network{}, defaultRoute
	if !ok {
		if from, ok = wayOut6(net.Dial); !ok {
			return network{offline: true}
		}
		n.six, find = true, defaultRoute6
	}
	router, iface := find()
	n.router, n.vpn = router, leavesByVPN(from, iface, interfaceOf)
	return n
}

// leavesByVPN says if traffic leaves from another address than one of the router's connection.
func leavesByVPN(from netip.Addr, iface int, owner func(netip.Addr) *net.Interface) bool {
	i, err := net.InterfaceByIndex(iface)
	if err != nil {
		// Some VPNs put their way out in place of the router's, which leaves no router to find.
		i := owner(from)
		return i != nil && surelyVPN(i)
	}
	addrs, _ := i.Addrs()
	for _, a := range addrs {
		if own, ok := a.(*net.IPNet); ok && own.IP.Equal(from.AsSlice()) {
			return false
		}
	}
	return true
}

// wayOut asks the system from which address it would reach the internet. Nothing is sent.
func wayOut(dial func(network, address string) (net.Conn, error)) (from netip.Addr, ok bool) {
	c, err := dial("udp4", net.JoinHostPort(publicServices[0].String(), "443"))
	if err != nil {
		return from, false
	}
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).AddrPort().Addr().Unmap(), true
}

// Addresses of old ways to get IPv6 through IPv4. Programs only use them if nothing else works.
var makeshift = [2]netip.Prefix{netip.MustParsePrefix("2001::/32"), netip.MustParsePrefix("2002::/16")}

// wayOut6 is the same for IPv6. It only counts with an address that programs would use it with.
// Some VPNs catch all IPv6 traffic without giving an address, and then programs use IPv4.
func wayOut6(dial func(network, address string) (net.Conn, error)) (from netip.Addr, ok bool) {
	c, err := dial("udp6", net.JoinHostPort(publicServices6[0].String(), "443"))
	if err != nil {
		return from, false
	}
	defer c.Close()
	from = c.LocalAddr().(*net.UDPAddr).AddrPort().Addr()
	old := slices.ContainsFunc(makeshift[:], func(p netip.Prefix) bool { return p.Contains(from) })
	return from, from.Is6() && !from.Is4In6() && from.IsGlobalUnicast() && !from.IsPrivate() && !old
}

// publicService is the address of a public service, over IPv6 if that is the only way out.
func publicService(i int) netip.Addr {
	if _, ok := wayOut(net.Dial); !ok {
		if _, ok := wayOut6(net.Dial); ok {
			return publicServices6[i]
		}
	}
	return publicServices[i]
}

// sixer is a prober that can check IPv6 by itself, beside IPv4. `has` says if this connection
// has it, and `ok` if any public service answers. The second try also connects, as for IPv4.
type sixer interface {
	six(second bool) (has, ok bool)
}

func (realProber) six(second bool) (has, ok bool) {
	if _, has = wayOut6(net.Dial); !has {
		return false, false
	}
	answers := make(chan bool, len(publicServices6))
	for _, a := range publicServices6 {
		go func() {
			_, ok := askService(a, second, 443)
			answers <- ok
		}()
	}
	for range publicServices6 {
		if <-answers {
			return true, true
		}
	}
	return true, false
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
	return askService(publicService(i), second, 443)
}

// stopwatch starts one. Windows has its own.
var stopwatch = func() (elapsed func() time.Duration) {
	start := time.Now()
	return func() time.Duration { return time.Since(start) }
}

var (
	sendPing = ping            // tests delay it
	connect  = net.DialTimeout // and decide what this reaches
)

// ask is for a router. Being refused is an answer too: it is there.
func ask(a netip.Addr, second bool, ports ...uint16) (time.Duration, bool) {
	return try(a, second, true, ports)
}

// askService is for a public service. These don't refuse, so a refusal comes from something on the
// way that blocks this computer, such as a router or a VPN, and nothing opens then.
func askService(a netip.Addr, second bool, ports ...uint16) (time.Duration, bool) {
	return try(a, second, false, ports)
}

// try pings. A second try decides if there is an outage, so it also connects, and waits longer,
// or a full upload would look like one. It pings each second, to notice soon when an outage ends.
func try(a netip.Addr, second, refusalCounts bool, ports []uint16) (time.Duration, bool) {
	if !a.IsValid() {
		return 0, false
	}
	type answer struct {
		rtt time.Duration
		ok  bool
	}
	pings, wait := 1, pingWait
	if second {
		pings, wait = int(secondWait/pingWait), secondWait
	}
	answers := make(chan answer, pings+len(ports))
	done := make(chan struct{})
	defer close(done)
	for i := range pings {
		go func() {
			late := time.Duration(i) * pingWait
			if late > 0 {
				select {
				case <-done:
					return
				case <-time.After(late):
				}
			}
			r, err := sendPing(a, plentySize, wait-late)
			answers <- answer{r.rtt, err == nil && !r.expired}
		}()
	}
	n := pings
	if second {
		for _, port := range ports {
			n++
			go func() {
				elapsed := stopwatch()
				c, err := connect("tcp", netip.AddrPortFrom(a, port).String(), wait)
				if err == nil {
					c.Close()
				}
				answers <- answer{elapsed(), err == nil || refusalCounts && refused(err)}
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

// step also takes the service's own answer: then traffic gets through for sure. A device at home
// can answer there if the way changes, as with a backup box, and says nothing about the provider.
func (realProber) step(n int) (time.Duration, bool) {
	to := publicService(int(aim.Load()))
	r, err := sendPing(to, n, pingWait)
	if err != nil || r.expired && !outside(r.from, homeRange(to)) {
		return 0, false
	}
	return r.rtt, true
}

// Addresses that providers use inside their own network.
var providerInside = netip.MustParsePrefix("100.64.0.0/10")

// homeBits is how much of an IPv6 address the devices of one home share. Providers often give
// a home this many or more.
const homeBits = 56

// homeRange holds the home's own addresses on the way to a service over IPv6, where a second router
// at home has a public address too. Over IPv4 it is invalid, and contains none.
func homeRange(to netip.Addr) (home netip.Prefix) {
	if to.Is6() {
		if from, ok := wayOut6(net.Dial); ok {
			home, _ = from.Prefix(homeBits)
		}
	}
	return home
}

// outside says if an address on the way can be the provider's. A private one may be a second
// router at home, so it isn't used.
func outside(a netip.Addr, home netip.Prefix) bool {
	return (!a.IsPrivate() || providerInside.Contains(a)) && !a.IsLinkLocalUnicast() && !home.Contains(a)
}

func (realProber) findProvider(router netip.Addr) int {
	var found [farthest + 1]bool
	to := publicService(int(aim.Load()))
	home := homeRange(to)
	var wg sync.WaitGroup
	for n := 2; n <= farthest; n++ { // step 1 is the router
		wg.Go(func() {
			r, err := ping(to, n, pingWait)
			found[n] = err == nil && r.expired && r.from != router && outside(r.from, home)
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

// nearer is a prober that can tell for which public services something at home answers. Some
// routers use 1.1.1.1 inside, and then answer for it while the line is down. Those known to be
// farther away are `far`.
type nearer interface {
	near() (near, far [len(publicServices)]bool)
}

// aim is the public service whose way is followed to find the provider: the first that nothing at
// home answers for.
var aim atomic.Int32

func (realProber) near() (near, far [len(publicServices)]bool) {
	const steps = 2 // a second router may come after the first
	var passed [len(publicServices)]bool
	var wg sync.WaitGroup
	for i := range publicServices {
		wg.Go(func() {
			to := publicService(i)
			for n := 1; n <= steps && !near[i]; n++ {
				for range 2 { // one can get lost
					if r, err := sendPing(to, n, pingWait); err == nil {
						near[i] = !r.expired
						passed[i] = passed[i] || r.expired
						far[i] = r.expired && n == steps
						break
					}
				}
			}
		})
	}
	wg.Wait()
	// Around some virtual machines every ping is answered as if from next door. So another one must
	// be seen farther away, and answer, or nothing would be left to go by.
	sure := false
	for i := range publicServices {
		if slices.Contains(near[:], true) && passed[i] && !near[i] && !sure {
			_, sure = askService(publicService(i), true, 443)
		}
	}
	if !sure {
		near = [len(publicServices)]bool{}
	}
	if sure || far[0] {
		aim.Store(int32(slices.Index(near[:], false)))
	}
	return near, far
}

// behind looks for signs of a second router, and of an address that the provider shares among
// several homes. Neither is proof: providers use private addresses inside their networks too.
func (realProber) behind(router netip.Addr) (second netip.Addr, shared bool) {
	to := publicService(int(aim.Load()))
	if to.Is6() {
		return
	}
	var steps [nearby]netip.Addr
	var wg sync.WaitGroup
	for i := range steps {
		wg.Go(func() {
			for range 2 { // one can get lost
				if r, err := ping(to, i+1, pingWait); err == nil && r.expired {
					steps[i] = r.from
					return
				}
			}
		})
	}
	wg.Wait()
	return readSteps(router, steps[:])
}

const nearby = 4 // steps in which these show up

// readSteps judges who answered at each step. A second router comes right after the first, and
// a shared address before the first public one.
func readSteps(router netip.Addr, steps []netip.Addr) (second netip.Addr, shared bool) {
	for i, a := range steps {
		switch {
		case !a.IsValid() || a == router:
		case providerInside.Contains(a):
			return second, true
		case !a.IsPrivate():
			return second, false
		case i == 1:
			second = a
		}
	}
	return second, false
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
	for i := range publicServices {
		all[i] = newResolver(func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, netip.AddrPortFrom(publicService(i), 53).String())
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

// visitor is a prober that can tell a site that is down from one whose name can't be looked up.
// Without `known`, the visit says nothing about the site.
type visitor interface {
	visit() (ok, known bool)
}

func visitSite(p prober) (ok, known bool) {
	if v, is := p.(visitor); is {
		return v.visit()
	}
	return p.site(), true
}

func (p realProber) site() bool {
	ok, _ := p.visit()
	return ok
}

// untrusted means that someone answered who can't show that the name is theirs.
func untrusted(err error) bool {
	var bad *tls.CertificateVerificationError
	var odd tls.RecordHeaderError // it doesn't even encrypt
	return errors.As(err, &bad) || errors.As(err, &odd)
}

var (
	provenAt atomic.Int64 // when a public service last showed that it is one
	// secureService is where one answers over HTTPS; tests replace it.
	secureService = func(i int) string { return net.JoinHostPort(publicService(i).String(), "443") }
)

// posing says if something on the way answers for everyone, such as the sign-in page of a hotel
// or a provider. Then the public services can't show who they are either, and a visit says
// nothing about the owner's site.
func posing() bool {
	const keep = 5 * time.Minute // a broken site is visited every few seconds
	if time.Since(time.Unix(0, provenAt.Load())).Abs() < keep {
		return false
	}
	answers := make(chan error, len(publicServices))
	for i := range publicServices {
		go func() {
			c, err := tls.DialWithDialer(&net.Dialer{Timeout: secondWait}, "tcp", secureService(i), &tls.Config{RootCAs: trusted})
			if err == nil {
				c.Close()
			}
			answers <- err
		}()
	}
	posed := false
	for range publicServices {
		err := <-answers
		if err == nil {
			provenAt.Store(time.Now().UnixNano())
			return false
		}
		posed = posed || untrusted(err)
	}
	return posed
}

func (p realProber) visit() (ok, known bool) {
	var unnamed atomic.Bool // a lookup failed, or never ended
	ctx := httptrace.WithClientTrace(context.Background(), &httptrace.ClientTrace{
		DNSStart: func(httptrace.DNSStartInfo) { unnamed.Store(true) },
		DNSDone:  func(d httptrace.DNSDoneInfo) { unnamed.Store(d.Err != nil) },
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.siteURL, nil)
	if err != nil {
		return false, true
	}
	client := http.Client{Timeout: slowWait, Transport: &http.Transport{DisableKeepAlives: true}}
	res, err := client.Do(req)
	if err != nil {
		if untrusted(err) && posing() {
			return false, false
		}
		// If other names can be looked up, the site's own name is broken, which is its fault. Some
		// systems say "no such name" in both cases, so the error itself doesn't tell.
		return false, !unnamed.Load() || p.lookup()
	}
	res.Body.Close()
	return res.StatusCode < 500, true
}
