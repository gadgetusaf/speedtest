package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math/big"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
)

// "finder pair" lets people look after this home on a speed test site, under "My homes".
// The site can't read what it gets: the key is only here and in the home's link. The top of
// server/homes.go has the whole protocol. Neither the key nor the secrets made from it are
// ever logged, reported or exported; only "finder pair" itself shows the link.

const (
	pairName      = "pair.json"       // the key; written by "finder pair"
	pairStateName = "pair-state.json" // what the site got; written by the running finder
	homeLetters   = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
	mostVersion   = 1<<53 - 1
	mostSealed    = 1 << 20
	sealExtra     = 12 + 16 // the nonce and the tag
	smallPlain    = 1024    // a state or a name, so that its size tells nothing
	mostNameRunes = 40
	mostAnswer    = 4 << 10
)

// pairing is what pair.json holds.
type pairing struct {
	Site string `json:"site"` // its origin
	Key  string `json:"key"`
	Name string `json:"name,omitempty"`
	// Write is the secret for changing what the site has. It isn't made from the key, as
	// everyone with the link has that.
	Write string `json:"write"`
	// Invite means that the site hasn't said yes yet. The key is saved before asking, so if
	// the answer gets lost, asking again with the same one doesn't use another invitation.
	Invite string `json:"invite,omitempty"`
}

var homeSecret = regexp.MustCompile(`^[0-9a-f]{64}$`)

// homeKeys is what the key gives, and the secret for writing.
type homeKeys struct {
	id, read, drop, write string
	seal                  cipher.AEAD
}

func readHomeKey(s string) ([]byte, bool) {
	if len(s) != 26 || s[0] > '7' {
		return nil, false
	}
	n := new(big.Int)
	for i := range len(s) {
		d := strings.IndexByte(homeLetters, s[i])
		if d < 0 {
			return nil, false
		}
		n.Or(n.Lsh(n, 5), big.NewInt(int64(d)))
	}
	return n.FillBytes(make([]byte, 16)), true
}

func showHomeKey(key []byte) string {
	n, out := new(big.Int).SetBytes(key), make([]byte, 26)
	for i := len(out) - 1; i >= 0; i-- {
		out[i] = homeLetters[new(big.Int).And(n, big.NewInt(31)).Int64()]
		n.Rsh(n, 5)
	}
	return string(out)
}

func keysOf(key []byte) (k homeKeys, err error) {
	get := func(what string, n int) (b []byte) {
		if err == nil {
			b, err = hkdf.Key(sha256.New, key, nil, "speedtest home 1 "+what, n)
		}
		return b
	}
	k.id, k.read, k.drop = hex.EncodeToString(get("id", 16)), hex.EncodeToString(get("read", 32)), hex.EncodeToString(get("delete", 32))
	seal := get("seal", 32)
	if err != nil {
		return homeKeys{}, err
	}
	block, err := aes.NewCipher(seal)
	if err == nil {
		k.seal, err = cipher.NewGCM(block)
	}
	return k, err
}

func (k homeKeys) sealed(nonce []byte, kind string, version int64, plain []byte) []byte {
	return k.seal.Seal(bytes.Clone(nonce), nonce, plain, fmt.Appendf(nil, "speedtest home 1 %s %s %d", k.id, kind, version))
}

func hashOf(secret string) string {
	b, _ := hex.DecodeString(secret)
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

// padded is JSON with spaces up to the size that they all have.
func padded(v any) ([]byte, error) {
	b, err := json.Marshal(v)
	if err == nil && len(b) > smallPlain {
		err = errors.New("too long")
	}
	if err != nil {
		return nil, err
	}
	return append(b, bytes.Repeat([]byte(" "), smallPlain-len(b))...), nil
}

// pairSite is the origin of a site to pair with.
func pairSite(site string) (string, error) {
	u, err := url.Parse(site)
	if err != nil || len(site) > maxAddress || homeSite(site) == "" {
		return "", errors.New("-site isn't a web address, such as https://speedtest.example.com")
	}
	if u.User != nil {
		return "", errors.New("pairing doesn't work with a user name or password in the address")
	}
	if ip, err := netip.ParseAddr(u.Hostname()); u.Scheme == "http" && err == nil && !atHomeIP(ip) {
		return "", errNotHome
	}
	return homeSite(site), nil
}

func loadPairing(dir string) (c pairing, err error) {
	b, err := readSmall(filepath.Join(dir, pairName))
	if err != nil {
		return c, err
	}
	damaged := fmt.Errorf("%s is damaged", pairName) // JSON errors can quote it
	if json.Unmarshal(b, &c) != nil {
		return pairing{}, damaged
	}
	_, ok := readHomeKey(c.Key)
	if site, err := pairSite(c.Site); !ok || !homeSecret.MatchString(c.Write) || err != nil || site != c.Site || c.Name != "" && !goodHomeName(c.Name) {
		return pairing{}, damaged
	}
	return c, nil
}

func (c pairing) save(dir string) error {
	b, err := json.Marshal(c)
	if err == nil {
		err = savePrivately(dir, pairName, append(b, '\n'))
	}
	return err
}

func (c pairing) keys() (homeKeys, error) {
	key, ok := readHomeKey(c.Key)
	if !ok {
		return homeKeys{}, errors.New("that isn't a key")
	}
	k, err := keysOf(key)
	k.write = c.Write
	return k, err
}

// tidyHomeName is one line without anything that can't be seen.
func tidyHomeName(s string) string {
	return strings.Join(strings.FieldsFunc(s, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp)
	}), " ")
}

func goodHomeName(s string) bool {
	return s != "" && len([]rune(s)) <= mostNameRunes && s == tidyHomeName(s)
}

// pairState is what pair-state.json holds.
type pairState struct {
	// Watched is the site that the running finder watches, which "finder pair" uses if it
	// isn't told another.
	Watched string `json:"watched,omitempty"`
	// Home is the number of the home that all of this is about.
	Home string `json:"home,omitempty"`
	// The versions used last, and the one of the results that the site took.
	State   int64 `json:"state,omitempty"`
	Results int64 `json:"results,omitempty"`
	NameAt  int64 `json:"nameVersion,omitempty"`
	Taken   int64 `json:"taken,omitempty"`
	// What the site has: the name, a hash of the results, when they were made, and since when
	// they are if the older ones didn't fit.
	Name  string `json:"name,omitempty"`
	Print string `json:"print,omitempty"`
	Made  ms     `json:"made,omitempty"`
	From  ms     `json:"from,omitempty"`
	// Last is when something got through; Trouble says why nothing does now.
	Last    ms     `json:"last,omitempty"`
	Trouble string `json:"trouble,omitempty"`
}

func loadPairState(dir string) (s pairState) {
	b, err := readSmall(filepath.Join(dir, pairStateName))
	if err != nil || json.Unmarshal(b, &s) != nil {
		return pairState{}
	}
	for _, v := range []int64{s.State, s.Results, s.NameAt, s.Taken, int64(s.Made), int64(s.From), int64(s.Last)} {
		if v < 0 || v > mostVersion {
			return pairState{}
		}
	}
	return s
}

// about says if it is about this home, and not one that was paired before.
func (s pairState) about(p pairing) bool {
	k, err := p.keys()
	return err == nil && s.Home == k.id
}

func (s pairState) save(dir string) error {
	b, err := json.Marshal(s)
	if err == nil {
		err = savePrivately(dir, pairStateName, b)
	}
	return err
}

// pairClient never follows a redirect or uses a proxy, and without https never leaves the home.
func pairClient(site string) *http.Client {
	dialer := &net.Dialer{Timeout: sendWait}
	if strings.HasPrefix(site, "http:") {
		dialer.Control = onlyHome
	}
	only1 := new(http.Protocols)
	only1.SetHTTP1(true)
	return &http.Client{
		Transport: &http.Transport{
			DialContext: dialer.DialContext, Protocols: only1, TLSClientConfig: &tls.Config{RootCAs: trusted, ClientSessionCache: tls.NewLRUClientSessionCache(2)},
			TLSHandshakeTimeout: sendWait, DisableCompression: true, MaxIdleConns: 1, IdleConnTimeout: 90 * time.Second, MaxResponseHeaderBytes: 1 << 16,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// siteRefusal is an answer other than yes. It never repeats what the site wrote.
type siteRefusal struct {
	status int
	reason string        // one that the protocol knows
	gone   bool          // the site itself says that it has no such home
	after  time.Duration // how long to wait; 0 if it didn't say
	higher int64         // than which a version must be
}

// unknown says if the site doesn't know this home, or has "My homes" off: then it has no such
// address, and only offers to read pages. Any other 404 may be a proxy's.
func (r siteRefusal) unknown() bool { return r.gone || r.status == http.StatusMethodNotAllowed }

func (r siteRefusal) Error() string {
	switch {
	case r.unknown():
		return "the site doesn't know this home"
	case r.status == http.StatusForbidden && r.reason == "":
		return "the site has blocked this home's address"
	case r.status >= 300 && r.status < 400:
		return "the site points to another address, which isn't followed"
	case r.status == http.StatusTooManyRequests:
		return "the site was asked too often"
	case r.status == http.StatusOK:
		return "the site's answer makes no sense"
	}
	return fmt.Sprintf("the site answered with an error (%d)", r.status)
}

// noConnection is a request that never got an answer.
type noConnection struct {
	why  error
	sent bool // it may have arrived
}

func (e noConnection) Error() string { return e.why.Error() }

type siteAsk struct {
	method, path string
	k            homeKeys
	version      int64
	body         []byte
	wait         time.Duration
	written      func() // called once all of it is on its way
}

// askSite sends one request and puts the answer in `into`, if that isn't nil.
func askSite(ctx context.Context, c *http.Client, site string, a siteAsk, into any) (status int, err error) {
	ctx, cancel := context.WithTimeout(ctx, a.wait)
	defer cancel()
	var sent atomic.Bool
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		WroteHeaders: func() { sent.Store(true) },
		WroteRequest: func(httptrace.WroteRequestInfo) {
			if a.written != nil {
				a.written()
			}
		},
	})
	req, err := http.NewRequestWithContext(ctx, a.method, site+a.path, bytes.NewReader(a.body))
	if err != nil {
		return 0, noConnection{why: errors.New("that address can't be used")}
	}
	req.Header.Set("User-Agent", service)
	req.Header.Set("X-Home", a.k.id)
	switch a.method {
	case http.MethodPost: // only gets hashes
	case http.MethodDelete:
		req.Header.Set("X-Home-Delete", a.k.drop)
	default:
		req.Header.Set("X-Home-Write", a.k.write)
	}
	if a.version > 0 {
		req.Header.Set("X-Home-Version", strconv.FormatInt(a.version, 10))
	}
	// This isn't sent. It lets Go try again if the site had just closed an idle connection.
	req.Header["Idempotency-Key"] = nil
	res, err := c.Do(req)
	if err != nil {
		c.CloseIdleConnections() // the next try shouldn't wait for a dead one
		return 0, noConnection{whySite(err), sent.Load()}
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, mostAnswer))
	if err != nil {
		return 0, noConnection{whySite(err), true}
	}
	switch {
	case res.StatusCode == http.StatusOK && into != nil:
		if json.Unmarshal(b, into) != nil {
			return 0, siteRefusal{status: http.StatusOK}
		}
	case into != nil || res.StatusCode < 200 || res.StatusCode >= 300:
		var said struct {
			Reason  string
			Version int64
		}
		json.Unmarshal(b, &said)
		// A proxy can say 404 too, in other words.
		no := siteRefusal{status: res.StatusCode, gone: res.StatusCode == http.StatusNotFound && string(bytes.TrimSpace(b)) == "no such home", after: retryAfter(res.Header.Get("Retry-After"), clock()), higher: said.Version}
		if said.Reason == "invite" || said.Reason == "full" {
			no.reason = said.Reason
		}
		return 0, no
	}
	return res.StatusCode, nil
}

// whySite is why, for the site.
func whySite(err error) error {
	return errors.New(strings.Replace(why(err).Error(), "the service", "the site", 1))
}

func retryAfter(s string, now time.Time) (d time.Duration) {
	if s == "" {
		return 0
	}
	if n, err := strconv.ParseUint(s, 10, 31); err == nil {
		d = time.Duration(n) * time.Second
	} else if t, err := http.ParseTime(s); err == nil {
		d = t.Sub(now)
	} else if strings.Trim(s, "0123456789") == "" {
		d = askRarely // more than fits
	} else {
		return 0
	}
	return min(max(d, time.Second), askRarely)
}

// pairCommand is "finder pair" and "finder unpair".
type pairCommand struct {
	dir                string
	site, invite, name string
	out                io.Writer
	colors             bool
}

func (c pairCommand) pair(ctx context.Context) error {
	have, err := loadPairing(c.dir)
	found := err == nil
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("%w. \"finder unpair -force\" removes it, and then you can pair again", err)
	}
	if c.name != "" {
		if c.name = tidyHomeName(c.name); !goodHomeName(c.name) {
			return fmt.Errorf("-name needs 1 to %d characters", mostNameRunes)
		}
	}
	site := ""
	if c.site != "" {
		if site, err = pairSite(c.site); err != nil {
			return err
		}
	}
	if found && site != "" && site != have.Site {
		return fmt.Errorf("this home is paired with %s. Use \"finder unpair\" first, which deletes it there", have.Site)
	}
	again := false // the site deleted the home, and there is a new invitation
	if found && have.Invite == "" && c.invite != "" {
		err := stillThere(ctx, have)
		var no siteRefusal
		switch again = errors.As(err, &no) && no.gone; {
		case again:
			fmt.Fprintf(c.out, "This home was paired before, but it was deleted on %s. The old link doesn't work any more.\n", have.Site)
		case err != nil:
			fmt.Fprintf(c.out, "This home was paired already, so the invitation wasn't used. It isn't certain that the link below still works: %v.\n", err)
		default:
			fmt.Fprintln(c.out, "This home was paired already, so the invitation wasn't used.")
		}
	}
	if found && have.Invite == "" && !again {
		if c.invite == "" {
			if s := loadPairState(c.dir); s.Trouble != "" && s.about(have) {
				fmt.Fprintf(c.out, "Nothing gets through to %s now: %s. If the home was deleted there, its link doesn't work any more; \"finder pair\" with a new invitation makes a new one.\n", have.Site, s.Trouble)
			}
		}
		if c.name != "" && c.name != have.Name {
			have.Name = c.name
			if err := have.save(c.dir); err != nil {
				return err
			}
			fmt.Fprintf(c.out, "Its name is now %q. %s\n", have.Name, c.soon())
		}
		return c.show(have)
	}

	next := have
	if again { // with a new key, as whoever has the old link may not be meant to see the new home
		site = have.Site
	}
	if !found || again {
		if site == "" {
			if site, err = pairSite(loadPairState(c.dir).Watched); err != nil {
				return errors.New("pairing needs the site and an invitation from its owner, such as: finder pair -site=https://speedtest.example.com -invite=ABCD-EFGH-JKMN-PQRS")
			}
		}
		key, write := make([]byte, 16), make([]byte, 32)
		rand.Read(key)
		rand.Read(write)
		next = pairing{Site: site, Key: showHomeKey(key), Write: hex.EncodeToString(write), Name: have.Name}
	}
	if c.invite != "" {
		next.Invite = strings.TrimSpace(c.invite)
	}
	if c.name != "" {
		next.Name = c.name
	}
	if next.Invite == "" || len(next.Invite) > 100 {
		return errors.New("pairing needs -invite, with an invitation from the site's owner")
	}
	if err := os.MkdirAll(c.dir, 0o700); err != nil {
		return err
	}
	if err := next.save(c.dir); err != nil {
		return fmt.Errorf("couldn't save the key, so nothing was sent: %w", err)
	}
	k, err := next.keys()
	if err != nil {
		return err
	}
	fmt.Fprintf(c.out, "Pairing with %s…\n", next.Site)
	if err := register(ctx, next, k); err != nil {
		if again && !maybeThere(err) {
			// The old one still says which home this was, and the next try finds out the same.
			if e := have.save(c.dir); e != nil {
				return fmt.Errorf("%w. The old pairing couldn't be put back either: %v", err, e)
			}
			return err
		}
		if !found && !maybeThere(err) || found && refusedForGood(err) {
			// Nothing of it is on the site, so another try can start afresh.
			os.Remove(filepath.Join(c.dir, pairName))
			return err
		}
		return fmt.Errorf("%w. The invitation isn't lost: run \"finder pair\" again in a while, and it goes on with the same one", err)
	}
	next.Invite = ""
	if err := next.save(c.dir); err != nil {
		return fmt.Errorf("the site has added this home, but that couldn't be saved here: %w. Run \"finder pair\" again", err)
	}
	fmt.Fprintf(c.out, "This home is paired. %s\n", c.soon())
	return c.show(next)
}

func (c pairCommand) soon() string {
	if running(c.dir) {
		return "The running finder uses it within a minute."
	}
	return "The site hears of it once the finder runs: " + howToRun()
}

var (
	errInvitation = errors.New("the site doesn't accept the invitation: it is mistyped, used or older than 7 days. Ask for a new one")
	errFull       = errors.New("the site has no room for another home. Ask its owner; the invitation can still be used")
	errNoHomes    = errors.New("this site doesn't offer \"My homes\", or the address is wrong")
)

// stillThere asks the site if it has the home.
func stillThere(ctx context.Context, c pairing) error {
	k, err := c.keys()
	if err != nil {
		return err
	}
	client := pairClient(c.Site)
	defer client.CloseIdleConnections()
	var alive struct{ Now int64 }
	_, err = askSite(ctx, client, c.Site, siteAsk{method: http.MethodGet, path: "/api/home/alive", k: k, wait: 2 * sendWait}, &alive)
	if err == nil && alive.Now <= 0 {
		err = siteRefusal{status: http.StatusOK}
	}
	return err
}

func register(ctx context.Context, c pairing, k homeKeys) error {
	body, err := json.Marshal(map[string]string{"invite": c.Invite, "write": hashOf(k.write), "read": hashOf(k.read), "delete": hashOf(k.drop)})
	if err != nil {
		return err
	}
	client := pairClient(c.Site)
	defer client.CloseIdleConnections()
	_, err = askSite(ctx, client, c.Site, siteAsk{method: http.MethodPost, path: "/api/home", k: k, body: body, wait: 2 * sendWait}, nil)
	var no siteRefusal
	if errors.As(err, &no) {
		switch {
		case no.reason == "invite":
			return errInvitation
		case no.reason == "full":
			return errFull
		case no.status == http.StatusNotFound || no.status == http.StatusMethodNotAllowed:
			return errNoHomes
		}
	}
	if err != nil {
		return err
	}
	// Some websites say yes to everything.
	var alive struct{ Now int64 }
	_, err = askSite(ctx, client, c.Site, siteAsk{method: http.MethodGet, path: "/api/home/alive", k: k, wait: sendWait}, &alive)
	if errors.As(err, &no) && !maybeThere(err) || err == nil && alive.Now <= 0 {
		return errNoHomes
	}
	var lost noConnection
	if errors.As(err, &lost) {
		lost.sent = true // the home was, so its key must be kept
		return lost
	}
	return err
}

// maybeThere says if the site may have added the home in spite of the error.
func maybeThere(err error) bool {
	var lost noConnection
	var no siteRefusal
	switch {
	case errors.As(err, &lost):
		return lost.sent
	case errors.As(err, &no):
		return no.status >= 500 || no.status == http.StatusTooManyRequests
	}
	return false
}

// refusedForGood means that the site doesn't have the key, whatever happened before: it looks
// for the home before it looks at the invitation.
func refusedForGood(err error) bool {
	var no siteRefusal
	return errors.Is(err, errInvitation) || errors.Is(err, errFull) || errors.As(err, &no) && no.status == http.StatusConflict
}

func (c pairCommand) show(p pairing) error {
	link := p.Site + "/#home=" + p.Key
	fmt.Fprintf(c.out, "To look after this home, open this link on a phone or computer:\n\n  %s\n\n", link)
	if code := qrCode(link); code != nil {
		fmt.Fprintln(c.out, qrText(code, c.colors))
	}
	fmt.Fprint(c.out, `Everyone with this link can see everything about this home: its outages, when it was
online, how much it used its line. They can also delete it there, but not change it. You can't take the
link back, except with "finder unpair", so send it only to people you trust.
The site itself can't read the results, but it sees when they come.
`)
	return nil
}

func (c pairCommand) unpair(ctx context.Context, force bool) error {
	p, err := loadPairing(c.dir)
	if errors.Is(err, fs.ErrNotExist) {
		fmt.Fprintln(c.out, "This home isn't paired with a site.")
		return nil
	}
	if err != nil && !force {
		return fmt.Errorf("%w, so the site can't be told. \"finder unpair -force\" removes it here only", err)
	}
	if !force {
		k, err := p.keys()
		if err != nil {
			return err
		}
		client := pairClient(p.Site)
		defer client.CloseIdleConnections()
		status, err := askSite(ctx, client, p.Site, siteAsk{method: http.MethodDelete, path: "/api/home", k: k, wait: 2 * sendWait}, nil)
		if err == nil && status != http.StatusNoContent {
			err = siteRefusal{status: http.StatusOK}
		}
		if err != nil {
			return fmt.Errorf("%s couldn't delete this home: %w. Nothing was changed here. Try again later, or use \"finder unpair -force\" to forget it here only; the site then keeps what it has, for up to 90 days", p.Site, err)
		}
	}
	os.Remove(filepath.Join(c.dir, pairName+".new")) // left by a crash, and it holds the key
	if err := patient(func() error { return os.Remove(filepath.Join(c.dir, pairName)) }); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if !running(c.dir) { // which does that itself
		os.Remove(filepath.Join(c.dir, pairStateName))
	}
	if force {
		fmt.Fprintln(c.out, "Forgotten here. The site wasn't told, so everyone with the link still sees what it has, for up to 90 days. They can delete it there.")
		return nil
	}
	fmt.Fprintf(c.out, "%s has deleted this home, and the key is deleted here. The link doesn't work any more. Your results are still on this computer.\n", p.Site)
	return nil
}

// pairLine is for the report.
func pairLine(dir string, now time.Time) string {
	p, err := loadPairing(dir)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return "This home isn't paired with a site."
	case err != nil:
		return "It isn't known if this home is paired: the file for that can't be read."
	case p.Invite != "":
		return fmt.Sprintf("Pairing this home with %s isn't finished. \"finder pair\" tries again.", p.Site)
	}
	s := loadPairState(dir)
	if !s.about(p) {
		s = pairState{}
	}
	line := fmt.Sprintf("This home is paired with %s, which last heard from it at %s.", p.Site, when(s.Last.time(), now))
	if s.Last == 0 {
		line = fmt.Sprintf("This home is paired with %s, which hasn't heard from it yet.", p.Site)
	}
	if s.Trouble != "" {
		line += " Now nothing gets through: " + s.Trouble + "."
	}
	if s.From > 0 {
		line += fmt.Sprintf(" Its results there start on %s, as older ones don't fit.", s.From.time().Format("Jan 2"))
	}
	return line
}
