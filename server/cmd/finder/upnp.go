package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Many routers count the data that passes through them, and tell anyone at home who asks
// over UPnP. That is all this uses: it only reads, never changes a setting, and talks to
// nothing but the router. Anything at home could answer in the router's place, so answers,
// links and redirects from or to any other address are ignored.
const (
	searchWait   = 3 * time.Second // for the router to answer a search
	routerWait   = 3 * time.Second // for each question
	routerPage   = 256 << 10       // bytes of a description; they are a few kB
	routerAnswer = 16 << 10
	deepest      = 32 // levels of a description; ten are usual
	maxPages     = 4  // a router can offer more than one description
	maxAnswers   = 40 // to a search, from anyone
)

var (
	errElsewhere = errors.New("that leads away from the router")
	errNoCounter = errors.New("the router offers no traffic counter")
	errOdd       = errors.New("the router's answer makes no sense")
)

// trafficCounter reads how many bytes the router moved since some moment in the past. `wide` means
// that they don't start over at 4 GB.
type trafficCounter interface {
	read(ctx context.Context) (down, up uint64, wide bool, err error)
}

// Where searches go: to everyone at home, as UPnP wants it, and to the router alone, which
// also works if a VPN takes the first.
var searchGroup = netip.MustParseAddrPort("239.255.255.250:1900")

func findCounter(ctx context.Context, router netip.Addr) (trafficCounter, error) {
	return findCounterAt(ctx, router, searchGroup, netip.AddrPortFrom(router, 1900))
}

func findCounterAt(ctx context.Context, router netip.Addr, ask ...netip.AddrPort) (trafficCounter, error) {
	if !router.Is4() || !atHomeIP(router) {
		return nil, errNoCounter // without a router of one's own, it is the provider's
	}
	client := onlyTo(router)
	defer client.CloseIdleConnections()
	for _, page := range search(ctx, router, ask) {
		c, err := describe(ctx, client, router, page)
		if err != nil {
			continue
		}
		if err := c.choose(ctx); err == nil {
			return c, nil
		}
	}
	return nil, errNoCounter
}

// onlyTo is a client that can reach the router and nothing else.
func onlyTo(router netip.Addr) *http.Client {
	return &http.Client{
		Timeout: routerWait,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
				if a, err := netip.ParseAddrPort(address); err != nil || a.Addr() != router {
					return nil, errElsewhere
				}
				return (&net.Dialer{}).DialContext(ctx, "tcp4", address)
			},
			DisableKeepAlives: true, DisableCompression: true, MaxResponseHeaderBytes: routerAnswer, // some routers handle little more
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// search asks for routers, and returns the addresses of the descriptions that this one
// answered with.
func search(ctx context.Context, router netip.Addr, ask []netip.AddrPort) (pages []*url.URL) {
	// From the address on the router's side, or a VPN may get the question. Nothing is sent here.
	own, err := net.Dial("udp4", netip.AddrPortFrom(router, 1900).String())
	if err != nil {
		return nil
	}
	from := own.LocalAddr().(*net.UDPAddr).IP
	own.Close()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: from})
	if err != nil {
		return nil
	}
	defer c.Close()
	defer context.AfterFunc(ctx, func() { c.Close() })()
	for _, to := range ask {
		for _, what := range []string{"device:InternetGatewayDevice:1", "device:InternetGatewayDevice:2", "service:WANCommonInterfaceConfig:1"} {
			fmt.Fprintf(writerTo{c, to}, "M-SEARCH * HTTP/1.1\r\nHOST: %s\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\nST: urn:schemas-upnp-org:%s\r\n\r\n", searchGroup, what)
		}
	}
	c.SetReadDeadline(time.Now().Add(searchWait))
	buf := make([]byte, 4<<10)
	for range maxAnswers {
		n, sender, err := c.ReadFromUDPAddrPort(buf)
		if err != nil {
			break
		}
		if sender.Addr().Unmap() != router {
			continue
		}
		if page := readAnswer(buf[:n], router); page != nil && !slices.ContainsFunc(pages, func(u *url.URL) bool { return u.String() == page.String() }) {
			if pages = append(pages, page); len(pages) == maxPages {
				break
			}
		}
	}
	return pages
}

type writerTo struct {
	c  *net.UDPConn
	to netip.AddrPort
}

func (w writerTo) Write(b []byte) (int, error) { return w.c.WriteToUDPAddrPort(b, w.to) }

// readAnswer takes the description's address from an answer to a search.
func readAnswer(b []byte, router netip.Addr) *url.URL {
	res, err := http.ReadResponse(bufio.NewReader(bytes.NewReader(b)), nil)
	if err != nil || res.StatusCode != http.StatusOK {
		return nil
	}
	res.Body.Close()
	u, err := onRouter(nil, res.Header.Get("Location"), router)
	if err != nil {
		return nil
	}
	return u
}

// onRouter reads a link, which must stay on the router. A name isn't enough, as anyone may
// decide where it leads.
func onRouter(base *url.URL, link string, router netip.Addr) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(link))
	if err != nil {
		return nil, errElsewhere
	}
	if base != nil {
		u = base.ResolveReference(u)
	}
	a, err := netip.ParseAddr(u.Hostname())
	if err != nil || a != router || u.Scheme != "http" || u.User != nil {
		return nil, errElsewhere
	}
	if u.Port() == "" {
		u.Host = u.Hostname() + ":80"
	}
	return u, nil
}

// routerCounter is the router's service that counts.
type routerCounter struct {
	client  *http.Client
	control *url.URL
	kind    string // the service's full name, with its version
	both    bool   // it answers with both numbers at once, in 64 bits
}

// describe reads a description, and finds the service in it.
func describe(ctx context.Context, client *http.Client, router netip.Addr, page *url.URL) (*routerCounter, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, page.String(), nil)
	if err != nil {
		return nil, errOdd
	}
	b, err := answer(client, req, routerPage)
	if err != nil {
		return nil, err
	}
	base := page
	var c *routerCounter
	var kind, link string
	err = readXML(b, func(path []string, text string) {
		switch path[len(path)-1] {
		case "URLBase":
			if u, err := onRouter(nil, text, router); err == nil {
				base = u // it comes first, if at all
			}
		case "service": // the start of one
			if text == "" {
				kind, link = "", ""
			}
		case "serviceType":
			kind = text
		case "controlURL":
			link = text
		}
		if c != nil || link == "" || !slices.Contains([]string{"urn:schemas-upnp-org:service:WANCommonInterfaceConfig:1", "urn:schemas-upnp-org:service:WANCommonInterfaceConfig:2"}, kind) {
			return
		}
		if u, err := onRouter(base, link, router); err == nil {
			c = &routerCounter{client: client, control: u, kind: kind}
		}
	})
	if err != nil {
		return nil, err
	}
	if c == nil {
		return nil, errNoCounter
	}
	return c, nil
}

// answer sends a request and reads at most `most` bytes. Longer answers count as odd.
func answer(client *http.Client, req *http.Request, most int64) ([]byte, error) {
	req.Header.Set("User-Agent", service)
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, most+1))
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK || int64(len(b)) > most { // a redirect isn't followed either
		return nil, errOdd
	}
	return b, nil
}

// readXML goes through a document: `found` gets each element once with "" when it starts,
// and once with its text, if it has any. Go's reader never opens files or addresses that a
// document names. Routers make small mistakes, so what comes before an error still counts,
// unless the document is far too deep.
func readXML(b []byte, found func(path []string, text string)) error {
	// All that is read here is plain ASCII. Names in other alphabets may not match what the
	// document says about its encoding, which Go wouldn't accept.
	b = bytes.Map(func(r rune) rune {
		if r >= 0x7f || r < ' ' && r != '\n' && r != '\r' && r != '\t' {
			return '?'
		}
		return r
	}, b)
	d := xml.NewDecoder(bytes.NewReader(b))
	d.Strict = false
	d.CharsetReader = func(_ string, in io.Reader) (io.Reader, error) { return in, nil }
	var path []string
	for {
		token, err := d.Token()
		if err != nil {
			if len(path) == 0 && err != io.EOF {
				return errOdd
			}
			return nil
		}
		switch token := token.(type) {
		case xml.StartElement:
			if path = append(path, token.Name.Local); len(path) > deepest {
				return errOdd
			}
			found(path, "")
		case xml.EndElement:
			if len(path) > 0 {
				path = path[:len(path)-1]
			}
		case xml.CharData:
			if text := strings.TrimSpace(string(token)); text != "" && len(path) > 0 {
				found(path, text)
			}
		}
	}
}

// call asks one of the service's questions, and returns the numbers in the answer.
func (c *routerCounter) call(ctx context.Context, action string) (map[string]uint64, error) {
	body := fmt.Sprintf(`<?xml version="1.0"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:%s xmlns:u="%s"/></s:Body></s:Envelope>`, action, c.kind)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.control.String(), strings.NewReader(body))
	if err != nil {
		return nil, errOdd
	}
	req.Header.Set("Content-Type", `text/xml; charset="utf-8"`)
	req.Header["SOAPAction"] = []string{`"` + c.kind + "#" + action + `"`} // some routers want this spelling
	b, err := answer(c.client, req, routerAnswer)
	if err != nil {
		return nil, err
	}
	numbers := map[string]uint64{}
	err = readXML(b, func(path []string, text string) {
		if text == "" {
			return
		}
		if n, err := strconv.ParseUint(text, 10, 64); err == nil {
			numbers[path[len(path)-1]] = n
		} else if n, err := strconv.ParseInt(text, 10, 32); err == nil {
			numbers[path[len(path)-1]] = uint64(uint32(n)) // a router that takes its counter for a signed number
		}
	})
	return numbers, err
}

const (
	bytesDown = "TotalBytesReceived"
	bytesUp   = "TotalBytesSent"
)

// choose finds out how this router wants to be asked. AVM's offer both numbers in 64 bits,
// with a question of their own that changes nothing; others answer it with an error.
func (c *routerCounter) choose(ctx context.Context) error {
	c.both = true
	if _, _, _, err := c.read(ctx); err == nil {
		return nil
	}
	c.both = false
	_, _, _, err := c.read(ctx)
	return err
}

func (c *routerCounter) read(ctx context.Context) (down, up uint64, wide bool, err error) {
	if c.both {
		n, err := c.call(ctx, "GetAddonInfos")
		if err != nil {
			return 0, 0, false, err
		}
		down, ok := n["NewX_AVM_DE_"+bytesDown+"64"]
		up, ok2 := n["NewX_AVM_DE_"+bytesUp+"64"]
		if !ok || !ok2 {
			return 0, 0, false, errOdd
		}
		return down, up, true, nil
	}
	one := func(name string) (uint64, error) {
		n, err := c.call(ctx, "Get"+name)
		if err != nil {
			return 0, err
		}
		v, ok := n["New"+name]
		if !ok {
			return 0, errOdd
		}
		return v, nil
	}
	if down, err = one(bytesDown); err != nil {
		return 0, 0, false, err
	}
	if up, err = one(bytesUp); err != nil {
		return 0, 0, false, err
	}
	return down, up, false, nil // the meter notices if they go beyond 32 bits
}
