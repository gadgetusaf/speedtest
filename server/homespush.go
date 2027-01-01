package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Messages about homes, by web push (RFC 8030) signed as RFC 8292 says. They are empty:
// the browser asks us what happened when one arrives, and knows the home's name itself.
// So the push services only learn that something did.
//
// Without CONTACT there are none: some services refuse messages that don't say whom to ask.

const (
	pushKeyFile  = "push-key.json"
	pushTimeout  = 10 * time.Second
	pushTTL      = 24 * time.Hour // for phones that are off
	pushAtOnce   = 5
	maxEndpoint  = 1000
	tokenLife    = 12 * time.Hour // at most 24
	tokenRenewed = 6 * time.Hour
)

// pushAgain is how long to wait after each try that failed. A push service can be down for a
// while, and what it misses is the one message that matters.
var pushAgain = []time.Duration{0, time.Minute, 10 * time.Minute, 30 * time.Minute}

// message is for the devices of a home that went silent, or came back.
type message struct {
	home  string
	gone  bool
	to    []string
	tries int
	due   time.Time // when to try again
	news  int       // of the home, when this was new
}

type pusher struct {
	key     *ecdsa.PrivateKey
	public  string // as browsers want it
	secret  []byte // for the topics
	contact string // a link
	client  *http.Client
	mu      sync.Mutex
	tokens  map[string]token // by service
}

type token struct {
	text string
	made time.Time
}

var mailAddress = regexp.MustCompile(`^[^\s@<>"(),:;]+@[^\s@<>"(),:;]+\.[^\s@<>"(),:;.]+$`)

// contactLink is what services get to reach the owner; empty if CONTACT isn't usable.
func contactLink(contact string) string {
	contact = strings.TrimSpace(contact)
	if u, err := url.Parse(contact); err == nil && u.Scheme == "https" && u.Host != "" {
		return contact
	}
	if mailAddress.MatchString(contact) {
		return "mailto:" + contact
	}
	return ""
}

// openPusher returns nil without a contact. fresh says that the key is new, as at first or
// when the old one was damaged.
func openPusher(dir, contact string) (p *pusher, fresh bool, err error) {
	link := contactLink(contact)
	if link == "" {
		log.Print("homes can't send messages to phones: set -contact to an email or https:// address for that")
		return nil, false, nil
	}
	var file struct {
		Key []byte `json:"key"`
	}
	path := filepath.Join(dir, pushKeyFile)
	if err := readWhole(path, &file); err != nil && !errors.Is(err, errDamaged) {
		return nil, false, err
	}
	any, _ := x509.ParsePKCS8PrivateKey(file.Key)
	key, ok := any.(*ecdsa.PrivateKey)
	if !ok || key.Curve != elliptic.P256() {
		if key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader); err != nil {
			return nil, false, err
		}
		if file.Key, err = x509.MarshalPKCS8PrivateKey(key); err != nil {
			return nil, false, err
		}
		if err := writeWhole(path, file); err != nil {
			return nil, false, err
		}
		fresh = true
	}
	public, err := key.PublicKey.ECDH()
	if err != nil {
		return nil, false, err
	}
	return &pusher{key: key, secret: file.Key, public: base64.RawURLEncoding.EncodeToString(public.Bytes()), contact: link, client: pushClient(), tokens: map[string]token{}}, fresh, nil
}

// pushClient only talks to public addresses, whatever a name points to, and follows nobody
// elsewhere.
func pushClient() *http.Client {
	d := &net.Dialer{Timeout: pushTimeout, ControlContext: func(_ context.Context, _, address string, _ syscall.RawConn) error {
		at, err := netip.ParseAddrPort(address) // looked up already, so nothing can change after this
		if err != nil || !publicAddress(at.Addr()) || at.Port() != 443 {
			return errors.New("not a public address")
		}
		return nil
	}}
	return &http.Client{
		Timeout:       pushTimeout,
		Transport:     &http.Transport{DialContext: d.DialContext, ForceAttemptHTTP2: true, TLSHandshakeTimeout: pushTimeout, MaxIdleConns: 10, IdleConnTimeout: time.Minute, MaxResponseHeaderBytes: 16 << 10},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

var notPublic = func() (all []netip.Prefix) {
	for _, p := range []string{"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "2001:db8::/32", "100::/64", "2002::/16", "2001::/32"} {
		all = append(all, netip.MustParsePrefix(p))
	}
	return all
}()

var v4InV6 = netip.MustParsePrefix("64:ff9b::/96") // how some networks without IPv4 reach it

func publicAddress(ip netip.Addr) bool {
	ip = ip.Unmap()
	if v4InV6.Contains(ip) {
		b := ip.As16()
		ip = netip.AddrFrom4([4]byte(b[12:]))
	}
	return ip.IsGlobalUnicast() && !ip.IsPrivate() && !slices.ContainsFunc(notPublic, func(p netip.Prefix) bool { return p.Contains(ip) })
}

// The services of Chrome and those made from it, Firefox, Safari, and Edge on Windows.
// Anything else would let a page make us send requests wherever it likes.
var pushHosts = []string{"fcm.googleapis.com", ".push.services.mozilla.com", ".push.apple.com", ".notify.windows.com"}

func knownPushService(endpoint string) bool {
	if len(endpoint) > maxEndpoint || strings.ContainsFunc(endpoint, func(r rune) bool { return r <= ' ' || r > '~' }) {
		return false
	}
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" || strings.HasSuffix(u.Host, ":") || u.Fragment != "" || len(u.Path) < 2 || strings.HasPrefix(u.Host, ".") {
		return false
	}
	return slices.ContainsFunc(pushHosts, func(known string) bool {
		return u.Host == known || known[0] == '.' && strings.HasSuffix(u.Host, known)
	})
}

func (p *pusher) token(service string, now time.Time) (string, error) {
	now = now.Round(0) // the clock on the wall, as Go's other one stops in sleep and this token's end doesn't
	p.mu.Lock()
	defer p.mu.Unlock()
	if t, ok := p.tokens[service]; ok && now.Sub(t.made).Abs() < tokenRenewed {
		return t.text, nil
	}
	claims, err := json.Marshal(map[string]any{"aud": service, "exp": now.Add(tokenLife).Unix(), "sub": p.contact})
	if err != nil {
		return "", err
	}
	b64 := base64.RawURLEncoding.EncodeToString
	text := b64([]byte(`{"typ":"JWT","alg":"ES256"}`)) + "." + b64(claims)
	sum := sha256.Sum256([]byte(text))
	r, s, err := ecdsa.Sign(rand.Reader, p.key, sum[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	text += "." + b64(sig)
	if len(p.tokens) > 100 { // Windows has a service for each region
		clear(p.tokens)
	}
	p.tokens[service] = token{text, now}
	return text, nil
}

// sent is how one device's message went.
type sent int

const (
	delivered sent = iota
	deviceGone
	tryLater
	noNetwork
	refusedIt
	notTrusted // its certificate, so our network works
)

// send gives one device an empty message. A later one about the same home replaces it.
func (p *pusher) send(endpoint, topic string, now time.Time) (sent, int) {
	u, err := url.Parse(endpoint)
	if err != nil || !knownPushService(endpoint) {
		return deviceGone, 0
	}
	signed, err := p.token("https://"+u.Host, now)
	if err != nil {
		return refusedIt, 0
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, http.NoBody)
	if err != nil {
		return deviceGone, 0
	}
	req.Header.Set("Authorization", "vapid t="+signed+", k="+p.public)
	req.Header.Set("TTL", strconv.Itoa(int(pushTTL.Seconds())))
	req.Header.Set("Topic", topic)
	req.Header.Set("Urgency", "high") // or a phone that sleeps gets it hours later
	req.Header.Set("User-Agent", "speedtest")
	res, err := p.client.Do(req)
	if bad := (*tls.CertificateVerificationError)(nil); errors.As(err, &bad) {
		return notTrusted, 0
	}
	if err != nil { // it holds the address, so it goes nowhere
		return noNetwork, 0
	}
	res.Body.Close()
	switch c := res.StatusCode; {
	case c >= 200 && c < 300:
		return delivered, c
	case c == http.StatusNotFound || c == http.StatusGone:
		return deviceGone, c
	case c == http.StatusTooManyRequests || c >= 500:
		return tryLater, c
	default:
		return refusedIt, c
	}
}

// topic lets a later message replace an earlier one. It differs for each device, or a push
// service could tell which devices look after the same home.
func (p *pusher) topic(home, endpoint string) string {
	mac := hmac.New(sha256.New, p.secret)
	fmt.Fprintf(mac, "speedtest topic %s %s", home, endpoint)
	return hex.EncodeToString(mac.Sum(nil)[:16])
}

// deliver sends a message to all its devices.
func (h *homes) deliver(m message) {
	found := make([]sent, len(m.to))
	var all sync.WaitGroup
	places := make(chan struct{}, pushAtOnce)
	now := h.clock()
	for i, endpoint := range m.to {
		places <- struct{}{}
		all.Go(func() {
			defer func() { <-places }()
			var status int
			if found[i], status = h.push.send(endpoint, h.push.topic(m.home, endpoint), now); found[i] == refusedIt {
				log.Printf("a push service refused a message about a home (status %d)", status)
			} else if found[i] == notTrusted {
				log.Print("a message about a home couldn't be sent, as the push service's certificate can't be checked. This computer may lack the usual root certificates, or its clock is wrong")
			}
		})
	}
	all.Wait()

	var gone, again []string
	failed := 0
	for i, f := range found {
		switch f {
		case deviceGone:
			gone = append(gone, m.to[i])
		case noNetwork:
			failed++
			again = append(again, m.to[i])
		case tryLater, notTrusted:
			again = append(again, m.to[i])
		}
	}
	h.mu.Lock()
	x := h.all[m.home]
	changed := false
	if x != nil && len(gone) > 0 {
		x.Push = slices.DeleteFunc(slices.Clone(x.Push), func(e string) bool { return slices.Contains(gone, e) })
		changed = true
	}
	if x != nil { // who turned messages off meanwhile must not get back into the file
		again = slices.DeleteFunc(again, func(e string) bool { return !slices.Contains(x.Push, e) })
	}
	m.tries++
	switch {
	case x == nil:
	case m.gone && m.tries == 1 && failed == len(m.to) && x.Told:
		// Nobody could be reached, so it is our own connection that is gone, and the home may
		// be fine. Look again once we have been back for a while. Only this home is in doubt:
		// its devices' addresses may be wrong, which says nothing about the others.
		x.doubt, x.Told, x.Waiting, changed = h.look(h.clock()), false, nil, true
	case len(again) > 0 && m.tries <= len(pushAgain):
		m.to, m.due = again, h.look(h.clock()).Add(pushAgain[m.tries-1])
		h.later = append(h.later, m)
	default:
		again = nil // delivered, or given up
	}
	if x != nil && x.Told == m.gone && m.news == x.news && !slices.Equal(x.Waiting, again) {
		x.Waiting, changed = slices.Clone(again), true
	}
	h.mu.Unlock()
	if changed {
		h.save(m.home)
	}
}
