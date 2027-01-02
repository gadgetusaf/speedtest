package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode"
)

// Alerts go to a service the owner already uses. Its address works like a
// password, so it is never printed, logged or exported: errors about it are put in
// our own words, as Go's name the address.

const (
	alertName  = "alert.json"  // the addresses; written by "finder alert"
	queueName  = "alerts.json" // what is still to be sent; written by the running finder
	alertAfter = 2 * time.Minute
	alertLimit = 24 * time.Hour // for -after
	callEvery  = 5 * time.Minute
	callAgain  = time.Minute // after a failed call
	sendWait   = 15 * time.Second
	maxAddress = 2000
)

// alertSettings is what alert.json holds.
type alertSettings struct {
	Address string `json:"address"`
	// Call is an address to visit every 5 minutes, which alerts when the visits stop.
	Call  string `json:"call,omitempty"`
	After ms     `json:"after"`
	// Slow means that confirmed low speed tests are told too. Older settings are without.
	Slow bool `json:"slow,omitempty"`
}

// alertAddress checks an address. Its errors don't repeat it.
func alertAddress(s string) (*url.URL, error) {
	bad := errors.New("that isn't a web address, such as https://ntfy.sh/your-own-topic")
	if len(s) > maxAddress || strings.ContainsFunc(s, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) {
		return nil, bad
	}
	u, err := url.Parse(s)
	if err != nil || u.Hostname() == "" || u.Scheme != "https" && u.Scheme != "http" {
		return nil, bad
	}
	if ip, err := netip.ParseAddr(u.Hostname()); u.Scheme == "http" && err == nil && !atHomeIP(ip) {
		return nil, errNotHome
	}
	return u, nil
}

var errNotHome = errors.New("the address must start with https://, unless it is inside your home network")

// atHomeIP is an address that only exists inside a home network.
func atHomeIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast()
}

// onlyHome stops connections without https from leaving the home, whatever the name leads to.
func onlyHome(_, address string, _ syscall.RawConn) error {
	if a, err := netip.ParseAddrPort(address); err != nil || !atHomeIP(a.Addr()) {
		return errNotHome
	}
	return nil
}

func loadAlertSettings(dir string) (alertSettings, error) {
	var c alertSettings
	b, err := readSmall(filepath.Join(dir, alertName))
	if err != nil {
		return c, err
	}
	damaged := fmt.Errorf("%s is damaged", alertName) // JSON errors can quote it
	if json.Unmarshal(b, &c) != nil || c.After < 0 || c.After.dur() > alertLimit {
		return alertSettings{}, damaged
	}
	if _, err := alertAddress(c.Address); err != nil {
		return alertSettings{}, damaged
	}
	if c.Call != "" {
		if _, err := alertAddress(c.Call); err != nil {
			return alertSettings{}, damaged
		}
	}
	return c, nil
}

func readSmall(path string) (b []byte, err error) {
	err = patient(func() error {
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		defer f.Close()
		b, err = io.ReadAll(io.LimitReader(f, 1<<20))
		return err
	})
	return b, err
}

// giveAway is giveToOwner. Tests replace it, as only root can give files away.
var giveAway = giveToOwner

// savePrivately writes a file for the owner of the folder and nobody else. On Linux the
// installed finder is a user of its own, who couldn't read a file that is root's.
// Links in the folder are never followed, as root may be writing in someone else's.
func savePrivately(dir, name string, b []byte) error {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	temp := name + ".new"
	if err := root.Remove(temp); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	f, err := root.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	// This fails where root has few rights, as in Docker, and on some network drives. The finder
	// that writes there is then also the one that reads it, so it goes on.
	giveAway(f, root)
	_, err = f.Write(b)
	if err == nil {
		err = settle(f)
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err == nil {
		err = patient(func() error { return root.Rename(temp, name) })
	}
	if err != nil {
		root.Remove(temp)
	}
	return err
}

// message is the body for each service, which its address gives away.
func message(u *url.URL, text string) (kind string, body []byte) {
	field := ""
	switch host := strings.ToLower(u.Hostname()); {
	case host == "hooks.slack.com":
		field = "text"
	case (host == "discord.com" || host == "discordapp.com" || strings.HasSuffix(host, ".discord.com")) && strings.HasPrefix(u.Path, "/api/"):
		field = "content"
	case strings.HasPrefix(u.Path, "/api/webhook/"): // Home Assistant
		field = "message"
	default: // ntfy, among others
		return "text/plain; charset=utf-8", []byte(text)
	}
	body, _ = json.Marshal(map[string]string{field: text})
	return "application/json", body
}

// trusted is only for tests.
var trusted *x509.CertPool

// visit sends the text, or only calls the address if there is none.
func visit(ctx context.Context, address, text string) error {
	u, err := alertAddress(address)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, sendWait)
	defer cancel()
	method, kind, body := http.MethodGet, "", []byte(nil)
	if text != "" {
		method = http.MethodPost
		kind, body = message(u, text)
	}
	req, err := http.NewRequestWithContext(ctx, method, address, bytes.NewReader(body))
	if err != nil {
		return errors.New("that address can't be used")
	}
	if kind != "" {
		req.Header.Set("Content-Type", kind)
	}
	req.Header.Set("User-Agent", "speedtest-finder")
	dialer := &net.Dialer{}
	if u.Scheme == "http" {
		dialer.Control = onlyHome
	}
	client := http.Client{
		// No proxy, which would see the address.
		Transport:     &http.Transport{DialContext: dialer.DialContext, DisableKeepAlives: true, MaxResponseHeaderBytes: 1 << 16, TLSClientConfig: &tls.Config{RootCAs: trusted}},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	res, err := client.Do(req)
	if err != nil {
		return why(err)
	}
	res.Body.Close()
	switch {
	case res.StatusCode >= 200 && res.StatusCode < 300:
		return nil
	case res.StatusCode >= 300 && res.StatusCode < 400:
		return fmt.Errorf("the service pointed to another address (%d), which isn't followed", res.StatusCode)
	}
	return fmt.Errorf("the service refused it (%d)", res.StatusCode)
}

// why says what went wrong without the address or its name, which Go's errors contain.
func why(err error) error {
	var dns *net.DNSError
	var cert *tls.CertificateVerificationError
	var t interface{ Timeout() bool }
	switch {
	case errors.Is(err, errNotHome):
		return errNotHome
	case errors.As(err, &dns):
		return errors.New("the service's name couldn't be looked up")
	case errors.As(err, &cert):
		return errors.New("the service's certificate isn't valid")
	case errors.As(err, &t) && t.Timeout():
		return errors.New("the service didn't answer in time")
	}
	return errors.New("couldn't connect to the service")
}

// setUpAlerts asks for the addresses, tries them, and saves them. after is nil if -after wasn't
// given, which keeps the limit from before.
func setUpAlerts(ctx context.Context, dir string, after *time.Duration, in io.Reader, out io.Writer) error {
	if after != nil && (*after < 0 || *after > alertLimit) {
		return errors.New("-after must be between 0 and 24h")
	}
	old, err := loadAlertSettings(dir)
	have := err == nil
	onOff := map[bool]string{true: "on", false: "off"}
	if have {
		fmt.Fprintf(out, "Alerts are on for outages of at least %s. Alerts about slow internet are %s.\nA new address replaces the old ones. Press Enter to keep those, and change only the rest.\n", lasted(max(1000, old.After)), onOff[old.Slow])
	}
	lines := bufio.NewReader(io.LimitReader(in, 3*maxAddress))
	read := func(question string) (string, error) {
		fmt.Fprint(out, question)
		s, err := lines.ReadString('\n')
		if s = strings.TrimSpace(s); s == "" || errors.Is(err, io.EOF) {
			err = nil
		}
		return s, err
	}
	ask := func(question string) (string, error) {
		s, err := read(question)
		if s == "" || err != nil {
			return "", err
		}
		_, err = alertAddress(s)
		return s, err
	}
	fmt.Fprint(out, `Where should alerts go? Enter the address from a service you use: ntfy, or a webhook
from Slack, Discord or Home Assistant. Anyone who has it can send you messages, so
treat it like a password. The service will see this home's internet address and when
the internet was out.
`)
	c := alertSettings{After: ms(alertAfter.Milliseconds()), Slow: old.Slow}
	if have {
		c.After = old.After
	}
	if after != nil {
		c.After = ms(after.Milliseconds())
	}
	if c.Address, err = ask("Address: "); err != nil {
		return err
	}
	keeps := c.Address == ""
	switch {
	case keeps && !have:
		return errors.New("no address, so nothing was changed")
	case keeps:
		c.Address, c.Call = old.Address, old.Call
	default:
		fmt.Fprint(out, `While the internet is down, only something outside can tell you. A service such as
Healthchecks.io does that when calls stop coming, also in a power cut.
`)
		if c.Call, err = ask("Address to call every 5 minutes, or press Enter for none: "); err != nil {
			return err
		}
	}
	fmt.Fprint(out, `Do you also want a message when the internet gets slow, and one when it is back to
usual? That needs the finder's own speed tests (-tests), two of them low in a row.
The service will then see your speeds too.
`)
	answer, err := read(fmt.Sprintf("y or n, or press Enter to leave it %s: ", onOff[c.Slow]))
	if err != nil {
		return err
	}
	switch strings.ToLower(answer) {
	case "":
	case "y", "yes":
		c.Slow = true
	case "n", "no":
		c.Slow = false
	default:
		return errors.New("that is neither y nor n, so nothing was changed")
	}
	if have && c == old {
		return errors.New("nothing was changed")
	}
	done := "Saved."
	if !keeps {
		fmt.Fprintln(out, "Sending a test message…")
		if err := visit(ctx, c.Address, "This is a test. The problem finder can send you alerts."); err != nil {
			return fmt.Errorf("the test message failed, so nothing was changed: %w", err)
		}
		if c.Call != "" {
			if err := visit(ctx, c.Call, ""); err != nil {
				return fmt.Errorf("calling the second address failed, so nothing was changed: %w", err)
			}
		}
		done = "Sent. Check that it arrived."
	}
	b, err := json.Marshal(c)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := savePrivately(dir, alertName, append(b, '\n')); err != nil {
		return err
	}
	starts := "Alerts begin once the finder runs: " + howToRun()
	if running(dir) {
		starts = "The running finder uses it within a minute."
	}
	slow := ""
	if c.Slow {
		slow = ", and when speed tests are low twice in a row"
	}
	fmt.Fprintf(out, "%s You'll hear about outages of at least %s%s. %s\n", done, lasted(max(1000, c.After)), slow, starts)
	return nil
}

func removeAlerts(dir string, out io.Writer) error {
	remove := func(name string) error { // a running finder may be reading it
		return patient(func() error { return os.Remove(filepath.Join(dir, name)) })
	}
	remove(alertName + ".new") // left by a crash, and it holds the address
	err := remove(alertName)
	remove(queueName) // a running finder does that too
	if errors.Is(err, fs.ErrNotExist) {
		fmt.Fprintln(out, "Alerts were already off.")
		return nil
	}
	if err == nil {
		fmt.Fprintln(out, "Alerts are off, and the address is deleted.")
	}
	return err
}

// when names a time as short as it can be understood.
func when(t, now time.Time) string {
	if t.Format("2006-01-02") == now.Format("2006-01-02") {
		return t.Format("15:04")
	}
	return t.Format("Jan 2 15:04")
}

// whenIn also names the zone: the finder keeps to the one that the computer had when it started.
func whenIn(t, now time.Time) string { return when(t, now) + t.Format(" MST") }

// fromTo names two times, and the zone once unless the clocks were changed between them.
func fromTo(a, b, now time.Time) (from, to string) {
	if a.Format("MST") != b.Format("MST") {
		return whenIn(a, now), whenIn(b, now)
	}
	return when(a, now), whenIn(b, now)
}

// tell puts one outage in words. `going` means it hasn't ended.
func (e *alertEvent) tell(now time.Time, going bool) string {
	o := e.Outage
	from, to := fromTo(o.Start.time(), o.End.time(), now)
	if going { // only the site is reported while it is down
		return fmt.Sprintf("Your site has been down since %s. The internet itself works.", whenIn(o.Start.time(), now))
	}
	length := o.End - o.Start
	if length > ms(alertAfter.Milliseconds()) { // seconds don't matter then
		length = ms(length.dur().Round(time.Minute).Milliseconds())
	}
	span := fmt.Sprintf("from %s to %s (%s)", from, to, lasted(length))
	if e.Cut {
		span = fmt.Sprintf("from %s until at least %s, when the finder stopped looking", from, to)
	}
	switch {
	case o.Fault == siteDown && e.Told && !e.Cut:
		return "Your site is back. It was down " + span + "."
	case o.Fault == siteDown:
		return "Your site was down " + span + ". The internet itself worked."
	case o.Fault == lookups:
		return "Website names couldn't be looked up " + span + ", so most sites didn't open."
	}
	if o.Fault == noFour {
		return "IPv4 didn't work " + span + ", but IPv6 did. Sites that only have IPv4 didn't open."
	}
	return "The internet was out " + span + ". " + blame(o)
}

// blame is explain for an outage that is over.
func blame(o outage) string {
	switch {
	case o.Offline:
		return "The finder's computer had no network at all."
	case o.Fault == atHome:
		return "The problem was at home: the computer's Wi-Fi or cable, or the router."
	case o.Fault == onLine, o.Fault == pastHome && !o.VPN:
		return "Your router still answered: modem, line or provider."
	case o.Fault == pastHome:
		return "Your router still answered. The problem was after it, and may have been the VPN."
	case o.Fault == beyond:
		return "Your line to the provider worked: the problem was in the provider's network or beyond."
	case o.VPN:
		return "It isn't clear where the problem was, and it may have been the VPN."
	}
	return "Your router doesn't answer pings, so it isn't clear where the problem was."
}
