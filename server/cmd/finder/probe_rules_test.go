package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"regexp"
	"runtime"
	"runtime/debug"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

var fndprobeRulesHere = netip.MustParseAddr("127.0.0.1")

// fndprobeRulesServices puts other addresses in place of the public services,
// so that nothing leaves this computer.
func fndprobeRulesServices(t *testing.T, a, b, c netip.Addr) {
	t.Helper()
	old, old6 := publicServices, publicServices6
	t.Cleanup(func() { publicServices, publicServices6 = old, old6 })
	publicServices6 = [3]netip.Addr{} // this computer may have IPv6
	publicServices = [3]netip.Addr{a, b, c}
}

func fndprobeRulesNeedsPing(t *testing.T) {
	t.Helper()
	if _, err := ping(fndprobeRulesHere, plentySize, pingWait); errors.Is(err, errForbidden) {
		t.Skip(err)
	}
}

func TestRulesfndprobeRequest(t *testing.T) {
	// The checksums were added up by hand, as RFC 1071 says: the 16-bit words are
	// summed, whatever passes 16 bits is added again, and the result is inverted.
	for _, c := range []struct {
		name string
		id   uint32
		want string
	}{
		{"id in network order", 0x01020304, "\x08\x00\x43\x3b\x01\x02\x03\x04speedtst"},
		{"adding the carry carries again", 0xffff4742, "\x08\x00\xff\xfe\xff\xff\x47\x42speedtst"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := request(c.id); string(got) != c.want {
				t.Errorf("request(%#x) = % x, want % x", c.id, got, c.want)
			}
		})
	}
}

// fndprobeRulesIP puts an IPv4 header of so many bytes before an ICMP message.
func fndprobeRulesIP(header int, icmp ...byte) []byte {
	b := make([]byte, header)
	b[0], b[9] = 0x40|byte(header/4), 1
	return append(b, icmp...)
}

func TestRulesfndprobeParse(t *testing.T) {
	const id = 0x01020304
	reply := []byte{icmpReply, 0, 0, 0, 1, 2, 3, 4}
	ours := []byte{icmpRequest, 0, 0, 0, 1, 2, 3, 4}
	about := func(kind byte, inner []byte) []byte {
		return fndprobeRulesIP(20, append([]byte{kind, 0, 0, 0, 0, 0, 0, 0}, inner...)...)
	}
	change := func(b []byte, at int, to byte) []byte {
		b = bytes.Clone(b)
		b[at] = to
		return b
	}
	// Its header claims 16 bytes, less than any IPv4 header has.
	short := append(fndprobeRulesIP(16, reply...), 0, 0, 0, 0)

	for _, c := range []struct {
		name    string
		b       []byte
		expired bool
		err     error
	}{
		{"reply behind the longest header", fndprobeRulesIP(60, reply...), false, nil},
		{"header too short to be one", short, false, errNotForUs},
		{"not IPv4", change(fndprobeRulesIP(20, reply...), 0, 0x65), false, errNotForUs},
		{"not ICMP", change(fndprobeRulesIP(20, reply...), 9, 17), false, errNotForUs},
		{"reply one byte short", fndprobeRulesIP(20, reply[:7]...), false, errNotForUs},
		{"reply with only half of our id", fndprobeRulesIP(20, change(reply, 4, 9)...), false, errNotForUs},
		{"expired, our ping had header options", about(icmpExpired, fndprobeRulesIP(24, ours...)), true, nil},
		{"expired, our ping cut one byte short", about(icmpExpired, fndprobeRulesIP(20, ours[:7]...)), false, errNotForUs},
		{"expired, but it was a reply", about(icmpExpired, fndprobeRulesIP(20, reply...)), false, errNotForUs},
		{"expired, but it was UDP", about(icmpExpired, change(fndprobeRulesIP(20, ours...), 9, 17)), false, errNotForUs},
		{"another's unreachable doesn't end our wait", about(icmpUnreachable, fndprobeRulesIP(20, change(ours, 7, 5)...)), false, errNotForUs},
		{"a redirect of our ping isn't its end", about(5, fndprobeRulesIP(20, ours...)), false, errNotForUs},
	} {
		t.Run(c.name, func(t *testing.T) {
			if expired, err := parse(c.b, id); expired != c.expired || err != c.err {
				t.Errorf("parse(% x) = %v, %v, want %v, %v", c.b, expired, err, c.expired, c.err)
			}
		})
	}
}

// README and docs/wave-8.md name the services, the six steps and carrier addresses.
func TestRulesfndprobePromisedLimits(t *testing.T) {
	t.Run("Cloudflare, Google and Quad9", func(t *testing.T) {
		var got []string
		for _, a := range publicServices {
			got = append(got, a.String())
		}
		if want := []string{"1.1.1.1", "8.8.8.8", "9.9.9.9"}; !slices.Equal(got, want) {
			t.Errorf("services are %q, want %q", got, want)
		}
	})
	t.Run("carrier addresses", func(t *testing.T) {
		for a, want := range map[string]bool{ // RFC 6598
			"100.63.255.255": false, "100.64.0.0": true, "100.127.255.255": true, "100.128.0.0": false,
		} {
			if got := providerInside.Contains(netip.MustParseAddr(a)); got != want {
				t.Errorf("%s inside a provider: %v, want %v", a, got, want)
			}
		}
	})
	t.Run("three name servers fit in one lookup", func(t *testing.T) {
		if 3*serverWait >= slowWait {
			t.Errorf("three servers take %v, but a lookup ends after %v", 3*serverWait, slowWait)
		}
	})
}

func TestRulesfndprobeSteps(t *testing.T) {
	var none netip.Addr
	t.Run("a router that can't be found never answers", func(t *testing.T) {
		for _, second := range []bool{false, true} {
			if rtt, ok := (realProber{}).router(none, second); ok || rtt != 0 {
				t.Errorf("second try %v: %v, %v, want 0s, false", second, rtt, ok)
			}
		}
	})
	t.Run("only the service that was asked counts", func(t *testing.T) {
		fndprobeRulesNeedsPing(t)
		for up := range 3 {
			var a [3]netip.Addr
			a[up] = fndprobeRulesHere
			fndprobeRulesServices(t, a[0], a[1], a[2])
			for i := range 3 {
				if _, ok := (realProber{}).public(i, false); ok != (i == up) {
					t.Errorf("only service %d is up: service %d answers: %v", up, i, ok)
				}
			}
		}
	})
	t.Run("a step may be the service itself", func(t *testing.T) {
		fndprobeRulesNeedsPing(t)
		fndprobeRulesServices(t, fndprobeRulesHere, none, none)
		if rtt, ok := (realProber{}).step(1); !ok || rtt <= 0 || rtt > pingWait {
			t.Errorf("step(1) = %v, %v, want an answer within %v", rtt, ok, pingWait)
		}
	})
	t.Run("the service itself is no provider", func(t *testing.T) {
		fndprobeRulesNeedsPing(t)
		fndprobeRulesServices(t, fndprobeRulesHere, none, none)
		if at := (realProber{}).findProvider(none); at != 0 {
			t.Errorf("found a provider %d steps away, want 0", at)
		}
	})
}

func fndprobeRulesListen(t *testing.T) (*net.TCPListener, uint16) {
	t.Helper()
	l, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	l.SetDeadline(time.Now().Add(5 * time.Second)) // only reached by a failure
	return l, uint16(l.Addr().(*net.TCPAddr).Port)
}

func TestRulesfndprobeAsk(t *testing.T) {
	fndprobeRulesNeedsPing(t)
	t.Run("the first try only pings", func(t *testing.T) {
		l, port := fndprobeRulesListen(t)
		for range 10 {
			if _, ok := ask(fndprobeRulesHere, false, port); !ok {
				t.Fatal("this computer doesn't answer a ping")
			}
		}
		mine, err := net.Dial("tcp4", l.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer mine.Close()
		c, err := l.Accept()
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		if c.RemoteAddr().String() != mine.LocalAddr().String() {
			t.Error("a first try connected, too")
		}
	})
	t.Run("the second also connects to every port", func(t *testing.T) {
		a, porta := fndprobeRulesListen(t)
		b, portb := fndprobeRulesListen(t)
		if _, ok := ask(fndprobeRulesHere, true, porta, portb); !ok {
			t.Error("no answer")
		}
		for i, l := range []*net.TCPListener{a, b} {
			c, err := l.Accept()
			if err != nil {
				t.Errorf("port %d of 2 wasn't tried: %v", i+1, err)
				continue
			}
			c.Close()
		}
	})
}

// Connecting by UDP sends nothing, so these only ask this computer's own system.
func TestRulesfndprobeNetwork(t *testing.T) {
	if info, ok := debug.ReadBuildInfo(); ok && runtime.GOOS == "darwin" {
		for _, s := range info.Settings {
			if s.Key == "-race" && s.Value == "true" {
				t.Skip("on macOS, -race stops Go's own reader of routes; run this without it")
			}
		}
	}
	var none netip.Addr
	router, iface := defaultRoute()
	t.Run("no way out", func(t *testing.T) {
		fndprobeRulesServices(t, netip.MustParseAddr("::1"), none, none) // never reached over IPv4
		got := realProber{}.network()
		if got != (network{offline: true}) {
			t.Errorf("%+v, want only offline", got)
		}
	})
	t.Run("traffic that leaves another way is in a VPN", func(t *testing.T) {
		if !router.IsValid() {
			t.Skip("this computer has no router")
		}
		fndprobeRulesServices(t, fndprobeRulesHere, none, none) // leaves by the loopback
		if got, want := (realProber{}).network(), (network{router: router, vpn: true}); got != want {
			t.Errorf("%+v, want %+v", got, want)
		}
	})
	t.Run("traffic by the router's connection isn't", func(t *testing.T) {
		if !router.IsValid() {
			t.Skip("this computer has no router")
		}
		fndprobeRulesServices(t, router, none, none)
		if got, want := (realProber{}).network(), (network{router: router}); got != want {
			t.Errorf("%+v, want %+v", got, want)
		}
	})
	t.Run("the router isn't a VPN's", func(t *testing.T) {
		if !router.IsValid() {
			t.Skip("this computer has no router")
		}
		i, err := net.InterfaceByIndex(iface)
		if err != nil {
			t.Fatalf("router %s is on connection %d: %v", router, iface, err)
		}
		if !router.Is4() || router.IsUnspecified() || i.Flags&net.FlagPointToPoint != 0 {
			t.Errorf("router %s on %s (%s)", router, i.Name, i.Flags)
		}
	})
}

// fndprobeRulesAnswer is what a pretend name server does with one question.
type fndprobeRulesAnswer struct {
	refuse  bool // no connection at all
	after   time.Duration
	code    byte
	address bool
}

// fndprobeRulesDNS answers one question after another over in-memory connections;
// the last answer repeats. It tells `asked` the name and type of each question.
func fndprobeRulesDNS(asked func(name string, kind uint16), answers ...fndprobeRulesAnswer) *net.Resolver {
	var n atomic.Int32
	return newResolver(func(context.Context, string, string) (net.Conn, error) {
		a := answers[min(int(n.Add(1)), len(answers))-1]
		if a.refuse {
			return nil, errors.New("refused")
		}
		ours, theirs := net.Pipe()
		go func() {
			defer theirs.Close()
			var size [2]byte
			if _, err := io.ReadFull(theirs, size[:]); err != nil {
				return
			}
			q := make([]byte, binary.BigEndian.Uint16(size[:]))
			if _, err := io.ReadFull(theirs, q); err != nil {
				return
			}
			end, name := 12, ""
			for q[end] != 0 {
				next := end + 1 + int(q[end])
				name += string(q[end+1:next]) + "."
				end = next
			}
			end += 5 // the last dot, type and class
			if asked != nil {
				asked(name, binary.BigEndian.Uint16(q[end-4:]))
			}
			r := bytes.Clone(q[:end])
			r[2], r[3] = 0x81, 0x80|a.code // an answer from a server that looks further
			copy(r[4:12], []byte{0, 1, 0, 0, 0, 0, 0, 0})
			if a.address {
				r[7] = 1
				r = append(r, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 1)
			}
			time.Sleep(a.after)
			theirs.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(r))), r...))
		}()
		return ours, nil
	})
}

func TestRulesfndprobeLookup(t *testing.T) {
	type answer = fndprobeRulesAnswer
	const noName, failed = 3, 2
	// Go reads the system's settings once. That must not happen on a fake clock.
	lookup(fndprobeRulesDNS(nil, answer{code: noName}))

	for _, c := range []struct {
		name    string
		answers []answer
		want    bool
		took    time.Duration
	}{
		{"an address", []answer{{address: true}}, true, 0},
		{"a name without addresses", []answer{{}}, true, 0},
		{"the server failed", []answer{{code: failed}}, false, 0},
		{"one failed, the next works", []answer{{code: failed}, {code: noName}}, true, 0},
		{"one can't be reached, the next works", []answer{{refuse: true}, {code: noName}}, true, 0},
		{"none can be reached", []answer{{refuse: true}}, false, 0},
		{"just in time", []answer{{code: noName, after: 3999 * time.Millisecond}}, true, 3999 * time.Millisecond},
		{"too late", []answer{{code: noName, after: 4001 * time.Millisecond}}, false, 4 * time.Second},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				if got := lookup(fndprobeRulesDNS(nil, c.answers...)); got != c.want || time.Since(start) != c.took {
					t.Errorf("%+v: works: %v after %v, want %v after %v", c.answers, got, time.Since(start), c.want, c.took)
				}
				time.Sleep(time.Minute) // on the fake clock, for the resolver to give up its last tries
			})
		})
	}

	t.Run("asks for a new made-up name each time", func(t *testing.T) {
		names := make(chan string, 10)
		r := fndprobeRulesDNS(func(name string, kind uint16) {
			if kind != 1 {
				t.Errorf("asked for type %d of %s, want only IPv4 addresses", kind, name)
			}
			names <- name
		}, answer{code: noName})
		lookup(r)
		lookup(r)
		close(names)
		got := slices.Collect(func(yield func(string) bool) {
			for n := range names {
				if !yield(n) {
					return
				}
			}
		})
		made := regexp.MustCompile(`^finder-[0-9a-f]{8}\.example\.com\.$`)
		if len(got) != 2 || got[0] == got[1] || !made.MatchString(got[0]) || !made.MatchString(got[1]) {
			t.Errorf("asked for %q, want two different names like finder-0123abcd.example.com.", got)
		}
	})
}

func TestRulesfndprobeResolver(t *testing.T) {
	udp := func(t *testing.T) *net.UDPConn {
		server, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { server.Close() })
		c, err := net.DialUDP("udp4", nil, server.LocalAddr().(*net.UDPAddr))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	t.Run("an earlier deadline is kept", func(t *testing.T) {
		plain := udp(t)
		c, err := newResolver(func(context.Context, string, string) (net.Conn, error) { return plain, nil }).Dial(t.Context(), "udp", "192.0.2.1:53")
		if err != nil {
			t.Fatal(err)
		}
		if err := c.SetDeadline(time.Now().Add(-time.Second)); err != nil {
			t.Fatal(err)
		}
		if _, err := c.Write([]byte("x")); !errors.Is(err, os.ErrDeadlineExceeded) {
			t.Errorf("writing after the deadline: %v, want %v", err, os.ErrDeadlineExceeded)
		}
	})
	t.Run("a TCP connection is left alone", func(t *testing.T) {
		// Long answers come by TCP, which must not look like it carries packets.
		plain, other := net.Pipe()
		defer plain.Close()
		defer other.Close()
		var asked string
		c, err := newResolver(func(_ context.Context, network, address string) (net.Conn, error) {
			asked = network + " " + address
			return plain, nil
		}).Dial(t.Context(), "tcp", "192.0.2.1:53")
		if c != plain || err != nil || asked != "tcp 192.0.2.1:53" {
			t.Errorf("dialed %q and got %T, %v, want the same connection", asked, c, err)
		}
	})
}

func TestRulesfndprobeSite(t *testing.T) {
	var closing atomic.Bool
	mux := http.NewServeMux()
	status := func(path string, code int) {
		mux.HandleFunc(path, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(code) })
	}
	status("/499", 499)
	status("/500", 500)
	mux.Handle("/to499", http.RedirectHandler("/499", http.StatusFound))
	mux.HandleFunc("/closing", func(_ http.ResponseWriter, r *http.Request) { closing.Store(r.Close) })
	mux.HandleFunc("/endless", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	mux.HandleFunc("/hangup", func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) })
	server := httptest.NewServer(mux)
	defer server.Close()

	for _, c := range []struct {
		name, path string
		want       bool
	}{
		{"a visitor's mistake is still an answer", "/499", true},
		{"a server error isn't", "/500", false},
		{"moved to a page that works", "/to499", true},
		{"hung up without an answer", "/hangup", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := (realProber{server.URL + c.path}).site(); got != c.want {
				t.Errorf("%s: %v, want %v", c.path, got, c.want)
			}
		})
	}
	t.Run("doesn't wait for the whole page", func(t *testing.T) {
		start := time.Now()
		if ok := (realProber{server.URL + "/endless"}).site(); !ok || time.Since(start) >= slowWait {
			t.Errorf("%v after %v, want true at once", ok, time.Since(start))
		}
	})
	t.Run("leaves no connection open", func(t *testing.T) {
		// At a visit every 20 seconds, they would pile up.
		(realProber{server.URL + "/closing"}).site()
		if !closing.Load() {
			t.Error("the site wasn't told to close the connection after its answer")
		}
	})
	t.Run("a certificate nobody trusts", func(t *testing.T) {
		provenAt.Store(time.Now().UnixNano()) // so that it asks no public service
		defer provenAt.Store(0)
		secure := httptest.NewUnstartedServer(mux)
		secure.Config.ErrorLog = log.New(io.Discard, "", 0)
		secure.StartTLS()
		defer secure.Close()
		if !strings.HasPrefix(secure.URL, "https://") {
			t.Fatal(secure.URL)
		}
		if (realProber{secure.URL + "/499"}).site() {
			t.Error("the site counts as working, but browsers would refuse it")
		}
	})
}
