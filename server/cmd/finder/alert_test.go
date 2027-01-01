package main

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

const alertSecret = "s3cret-topic"

type got struct{ method, path, kind, body string }

// pretend is a service on this computer that notes what it gets.
func pretend(t *testing.T, answer func(w http.ResponseWriter, r *http.Request)) (*httptest.Server, *[]got) {
	var all []got
	var mu sync.Mutex // two can come at once
	s := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		all = append(all, got{r.Method, r.URL.Path, r.Header.Get("Content-Type"), string(b)})
		mu.Unlock()
		if answer != nil {
			answer(w, r)
		}
	}))
	s.Config.ErrorLog = log.New(io.Discard, "", 0)
	s.StartTLS()
	pool := x509.NewCertPool()
	pool.AddCert(s.Certificate())
	trusted = pool
	t.Cleanup(func() { s.Close(); trusted = nil })
	return s, &all
}

func TestAlertAddresses(t *testing.T) {
	for _, ok := range []string{
		"https://ntfy.sh/x", "https://user:pass@ntfy.example.com/x", "http://192.168.1.5:8123/api/webhook/x", "http://10.0.0.1/x",
		"http://127.0.0.1/x", "http://[fd00::1]/x", "http://[fe80::1]/x", "http://homeassistant.local:8123/api/webhook/x",
	} {
		if _, err := alertAddress(ok); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	for _, bad := range []string{
		"", "ntfy.sh/s3cret-topic", "ftp://h/s3cret-topic", "https:///s3cret-topic", "http://8.8.8.8/s3cret-topic", "http://[2001:4860::1]/s3cret-topic",
		"http://172.32.0.1/s3cret-topic", "http://100.64.0.1/s3cret-topic", "http://[::ffff:8.8.8.8]/s3cret-topic", "https://h/s3cret-topic\nx", "https://h/a s3cret-topic", "https://h/%zzs3cret-topic",
		"https://h/" + alertSecret + strings.Repeat("x", maxAddress),
	} {
		if _, err := alertAddress(bad); err == nil {
			t.Errorf("%q is allowed", bad)
		} else if strings.Contains(err.Error(), alertSecret) {
			t.Errorf("the error repeats the address: %v", err)
		}
	}
	// A name can lead anywhere, so what counts is where it connects.
	for a, ok := range map[string]bool{"192.168.1.5:80": true, "127.0.0.1:80": true, "[fd00::1]:80": true, "[fe80::1%en0]:80": true, "[::ffff:10.0.0.1]:80": true, "8.8.8.8:80": false, "[2606:4700::1]:80": false, "nonsense": false} {
		if err := onlyHome("tcp", a, nil); (err == nil) != ok {
			t.Errorf("connecting to %s without https: %v", a, err)
		}
	}
	if atHomeIP(netip.Addr{}) {
		t.Error("no address is a home address")
	}
}

func TestEachServiceGetsItsOwnForm(t *testing.T) {
	for address, want := range map[string]string{
		"https://ntfy.sh/x":                                "A \"b\"",
		"https://ntfy.example.com/x":                       "A \"b\"",
		"https://hooks.slack.com/services/T/B/x":           `{"text":"A \"b\""}`,
		"https://discord.com/api/webhooks/1/x":             `{"content":"A \"b\""}`,
		"https://ptb.discord.com/api/webhooks/1/x":         `{"content":"A \"b\""}`,
		"http://homeassistant.local:8123/api/webhook/x":    `{"message":"A \"b\""}`,
		"https://notdiscord.com/api/webhooks/1/x":          "A \"b\"",
		"https://hooks.slack.com.example.com/services/T/B": "A \"b\"",
	} {
		u, _ := url.Parse(address)
		if _, body := message(u, `A "b"`); string(body) != want {
			t.Errorf("%s gets %s", address, body)
		}
	}
}

func TestVisit(t *testing.T) {
	var elsewhere int
	s, all := pretend(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/moved/" + alertSecret:
			http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
		case "/elsewhere":
			elsewhere++
		case "/no/" + alertSecret:
			w.WriteHeader(404)
			w.Write(bytes.Repeat([]byte("x"), 1<<20))
		case "/drop/" + alertSecret:
			panic(http.ErrAbortHandler)
		}
	})
	ctx := t.Context()
	if err := visit(ctx, s.URL+"/ok", "Hello"); err != nil {
		t.Fatal(err)
	}
	if err := visit(ctx, s.URL+"/call", ""); err != nil {
		t.Fatal(err)
	}
	if want := []got{{"POST", "/ok", "text/plain; charset=utf-8", "Hello"}, {"GET", "/call", "", ""}}; !slices.Equal(*all, want) {
		t.Errorf("got %q", *all)
	}
	host := strings.TrimPrefix(s.URL, "https://")
	private := func(what string, err error, want string) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v, want %q", what, err, want)
		} else if strings.Contains(err.Error(), alertSecret) || strings.Contains(err.Error(), host) || strings.Contains(err.Error(), "127.0.0.1") {
			t.Errorf("%s gives the address away: %v", what, err)
		}
	}
	private("a redirect", visit(ctx, s.URL+"/moved/"+alertSecret, "x"), "isn't followed")
	if elsewhere != 0 {
		t.Error("the redirect was followed")
	}
	private("not found", visit(ctx, s.URL+"/no/"+alertSecret, "x"), "refused it (404)")
	private("a dropped connection", visit(ctx, s.URL+"/drop/"+alertSecret, "x"), "couldn't connect")
	ended, cancel := context.WithTimeout(ctx, 0)
	defer cancel()
	private("no time", visit(ended, s.URL+"/"+alertSecret, "x"), "in time")
	trusted = x509.NewCertPool()
	private("a wrong certificate", visit(ctx, s.URL+"/"+alertSecret, "x"), "certificate")
	s.Close()
	private("nobody there", visit(ctx, s.URL+"/"+alertSecret, "x"), "couldn't connect")
	private("a name that isn't there", why(&url.Error{URL: s.URL, Err: fmt.Errorf("lookup %s: %w", alertSecret, dnsError())}), "looked up")
}

func TestSettingUpAlerts(t *testing.T) {
	status := 200
	s, all := pretend(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(status) })
	dir := filepath.Join(t.TempDir(), "new")
	path := filepath.Join(dir, alertName)
	set := func(in string, after time.Duration) (string, error) {
		var out bytes.Buffer
		given := &after
		if after == alertAfter { // as if it wasn't given
			given = nil
		}
		err := setUpAlerts(t.Context(), dir, given, strings.NewReader(in), &out)
		if text := fmt.Sprint(out.String(), err); strings.Contains(text, alertSecret) {
			t.Errorf("it shows the address:\n%s", text)
		}
		return out.String(), err
	}
	for name, c := range map[string]struct {
		in     string
		after  time.Duration
		status int
	}{
		"nothing": {"\n", alertAfter, 200}, "no input": {"", alertAfter, 200}, "nonsense": {alertSecret + "\n\n", alertAfter, 200},
		"refused": {s.URL + "/" + alertSecret + "\n\n", alertAfter, 403}, "too long": {s.URL + "/" + alertSecret + "\n\n", 25 * time.Hour, 200}, "negative": {s.URL + "\n\n", -1, 200},
		"a bad second address": {s.URL + "/" + alertSecret + "\nhttp://8.8.8.8/" + alertSecret + "\n", alertAfter, 200},
	} {
		status = c.status
		if _, err := set(c.in, c.after); err == nil {
			t.Errorf("%s: no error", name)
		}
		if _, err := os.Stat(path); err == nil {
			t.Fatalf("%s: it was saved", name)
		}
	}
	status = 204
	*all = nil
	out, err := set("  "+s.URL+"/"+alertSecret+" \r\n"+s.URL+"/call", 5*time.Minute)
	if err != nil || !strings.Contains(out, "at least 5 min") || !strings.Contains(out, "once the finder runs") {
		t.Fatal(out, err)
	}
	if len(*all) != 2 || !strings.Contains((*all)[0].body, "This is a test") || (*all)[1].path != "/call" {
		t.Errorf("sent %q", *all)
	}
	want := alertSettings{Address: s.URL + "/" + alertSecret, Call: s.URL + "/call", After: 300_000}
	if c, err := loadAlertSettings(dir); err != nil || c != want {
		t.Errorf("saved %+v, %v", c, err)
	}
	if info, _ := os.Stat(path); runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Errorf("anyone can read it: %v", info.Mode())
	}
	if _, err := set("\n", alertAfter); err == nil {
		t.Error("an empty answer changed something")
	}
	if c, _ := loadAlertSettings(dir); c != want {
		t.Error("the old address is gone")
	}
	var said bytes.Buffer
	for range 2 {
		if err := removeAlerts(dir, &said); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(path); err == nil || said.String() != "Alerts are off, and the address is deleted.\nAlerts were already off.\n" {
		t.Errorf("after -off: %v, %s", err, said.String())
	}
}

func TestTheAlertLimitIsKeptOrChanged(t *testing.T) {
	s, _ := pretend(t, nil)
	dir := t.TempDir()
	first := alertSettings{Address: s.URL + "/" + alertSecret, Call: s.URL + "/call", After: two}
	alertsOn(t, dir, first)
	limit := func(d time.Duration) *time.Duration { return &d }
	other := s.URL + "/other"
	for _, c := range []struct {
		name  string
		in    string
		after *time.Duration
		want  alertSettings
		says  string
	}{
		{"only the limit", "\n\n", limit(10 * time.Minute), alertSettings{first.Address, first.Call, 600_000, false}, "at least 10 min"},
		{"only the other question", "\ny\n", nil, alertSettings{first.Address, first.Call, 600_000, true}, "at least 10 min"},
		{"nothing", "\n\n", nil, alertSettings{first.Address, first.Call, 600_000, true}, "nothing was changed"},
		{"the same again", "\n\n", limit(10 * time.Minute), alertSettings{first.Address, first.Call, 600_000, true}, "nothing was changed"},
		{"a new address", other + "\n\n\n", nil, alertSettings{other, "", 600_000, true}, "at least 10 min"},
		{"every outage", "\n\n", limit(0), alertSettings{other, "", 0, true}, "at least 1 s"},
		{"a new address after that", first.Address + "\n\n\n", nil, alertSettings{first.Address, "", 0, true}, "at least 1 s"},
		{"the default, given", "\n\n", limit(alertAfter), alertSettings{first.Address, "", two, true}, "at least 2 min"},
	} {
		var out bytes.Buffer
		if err := setUpAlerts(t.Context(), dir, c.after, strings.NewReader(c.in), &out); err != nil {
			fmt.Fprint(&out, err)
		}
		if got, err := loadAlertSettings(dir); err != nil || got != c.want || !strings.Contains(out.String(), c.says) {
			t.Errorf("%s: %+v, %v\n%s", c.name, got, err, &out)
		}
	}
}

// The command itself has to tell a limit that was given from the default.
func TestTheAlertCommandPassesTheLimitOn(t *testing.T) {
	dir := t.TempDir()
	alertsOn(t, dir, alertSettings{Address: "https://ntfy.example/x", After: 600_000})
	for _, c := range []struct {
		in, option string
		want       ms
	}{{"\ny\n", "", 600_000}, {"\n\n", "-after=5m", 300_000}, {"\n\n", "-after=0", 0}, {"\nn\n", "", 0}, {"\n\n", "-after=2m", two}} {
		in := filepath.Join(t.TempDir(), "in")
		os.WriteFile(in, []byte(c.in), 0o600)
		f, err := os.Open(in)
		if err != nil {
			t.Fatal(err)
		}
		args := []string{"alert", "-dir=" + dir}
		if c.option != "" {
			args = append(args, c.option)
		}
		old := os.Stdin
		os.Stdin = f
		printed(t, func() { err = start(args) })
		os.Stdin = old
		f.Close()
		if got, _ := loadAlertSettings(dir); err != nil || got.After != c.want {
			t.Errorf("%q: %v, %v; want %v", c.option, got.After, err, c.want)
		}
	}
}

// Windows doesn't delete a file that the running finder is just reading.
func TestAlertsGoOffWhileTheyAreRead(t *testing.T) {
	dir := t.TempDir()
	alertsOn(t, dir, alertSettings{After: two})
	f, err := os.Open(filepath.Join(dir, alertName))
	if err != nil {
		t.Fatal(err)
	}
	time.AfterFunc(50*time.Millisecond, func() { f.Close() })
	if err := removeAlerts(dir, io.Discard); err != nil {
		t.Error(err)
	}
}

// Whoever owns the folder could leave a link there, to have root overwrite another file.
func TestSavingFollowsNoLinks(t *testing.T) {
	dir, outside := t.TempDir(), filepath.Join(t.TempDir(), "other")
	os.WriteFile(outside, []byte("mine"), 0o644)
	for _, name := range []string{alertName, alertName + ".new"} {
		if err := os.Symlink(outside, filepath.Join(dir, name)); err != nil {
			t.Skip(err)
		}
	}
	if err := savePrivately(dir, alertName, []byte("x")); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(outside); string(b) != "mine" {
		t.Error("a file outside the folder was changed")
	}
	if info, err := os.Lstat(filepath.Join(dir, alertName)); err != nil || !info.Mode().IsRegular() {
		t.Error("the link is still there")
	}
	if names, _ := os.ReadDir(dir); len(names) != 1 {
		t.Errorf("left behind: %v", names)
	}
}

func TestDamagedAlertSettings(t *testing.T) {
	for _, text := range []string{"", "{", "null", "[]", `{"address":5}`, `{"address":"` + alertSecret + `"}`, `{"address":"http://8.8.8.8/` + alertSecret + `"}`,
		`{"address":"https://h/x","after":-1}`, `{"address":"https://h/x","after":999999999999}`, `{"address":"https://h/x","call":"` + alertSecret + `"}`, strings.Repeat("x", 2<<20)} {
		dir := t.TempDir()
		os.WriteFile(filepath.Join(dir, alertName), []byte(text), 0o600)
		var said []string
		a := openAlerts(dir, func(f string, v ...any) { said = append(said, fmt.Sprintf(f, v...)) })
		a.reload()
		a.over(outage{Start: 1, End: 9e8, Fault: onLine}, false)
		if a.on || len(said) != 1 || !strings.Contains(said[0], "finder alert") || strings.Contains(said[0], alertSecret) {
			t.Errorf("%.40q: on %v, said %q", text, a.on, said)
		}
	}
}

// phone is where the made-up connection's messages arrive.
type phone struct {
	start    time.Time
	messages []string
	at       []time.Duration
	calls    []time.Duration
	broken   func(t time.Duration) error
}

func (p *phone) visit(f *fakeNet) func(context.Context, string, string) error {
	return func(ctx context.Context, address, text string) error {
		now := time.Since(p.start)
		if f.cut("home", "line", "beyond", "dns", "unplugged") {
			return errors.New("no connection")
		}
		if p.broken != nil {
			if err := p.broken(now); err != nil {
				return err
			}
		}
		if text == "" {
			p.calls = append(p.calls, now)
		} else {
			p.messages, p.at = append(p.messages, text), append(p.at, now)
		}
		return nil
	}
}

func alertsOn(t *testing.T, dir string, c alertSettings) {
	t.Helper()
	c.Address = cmpOr(c.Address, "https://h.example/"+alertSecret)
	b, _ := json.Marshal(c)
	if err := savePrivately(dir, alertName, b); err != nil {
		t.Fatal(err)
	}
}
func cmpOr(a, b string) string {
	if a == "" {
		return b
	}
	return a
}

// alertRun watches a made-up connection for each length in turn, with a restart in between.
func alertRun(t *testing.T, f *fakeNet, p *phone, c alertSettings, lengths ...time.Duration) (dir string, said []string) {
	dir = t.TempDir()
	alertsOn(t, dir, c)
	synctest.Test(t, func(t *testing.T) {
		f.start = time.Now()
		p.start = f.start
		for _, length := range lengths {
			ctx, cancel := context.WithTimeout(t.Context(), length)
			a := openAlerts(dir, func(f string, v ...any) { said = append(said, fmt.Sprintf(f, v...)) })
			a.visit = p.visit(f)
			watchAndTell(ctx, f, &notes{}, a, true)
			cancel()
		}
		time.Sleep(2 * slowWait)
	})
	for _, s := range said {
		if strings.Contains(s, alertSecret) || strings.Contains(s, "h.example") {
			t.Errorf("the log shows the address: %s", s)
		}
	}
	return dir, said
}

const two = ms(120_000)

func wantMessages(t *testing.T, p *phone, want ...string) {
	t.Helper()
	ok := len(p.messages) == len(want)
	for i := 0; ok && i < len(want); i++ {
		ok = strings.Contains(p.messages[i], want[i])
	}
	if !ok {
		t.Errorf("messages at %v:\n%s\nwant:\n%s", p.at, strings.Join(p.messages, "\n--\n"), strings.Join(want, "\n--\n"))
	}
}

func TestAnOutageIsToldWhenItIsOver(t *testing.T) {
	const m = time.Minute
	for what, want := range map[string]string{
		"line": "(12 min). Your router still answered", "home": "at home", "beyond": "provider's network or beyond",
		"unplugged": "had no network at all", "dns": "Website names couldn't be looked up from",
	} {
		t.Run(what, func(t *testing.T) {
			p := &phone{}
			alertRun(t, &fakeNet{cuts: []cut{{what, 20 * m, 32 * m}}}, p, alertSettings{After: two}, time.Hour)
			wantMessages(t, p, want)
			if len(p.at) == 1 && (p.at[0] < 32*m || p.at[0] > 33*m) {
				t.Errorf("told after %v", p.at[0])
			}
		})
	}
	t.Run("short ones are left out", func(t *testing.T) {
		p := &phone{}
		alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 21*m + 50*time.Second}}}, p, alertSettings{After: two}, time.Hour)
		wantMessages(t, p)
	})
	t.Run("unless asked for", func(t *testing.T) {
		p := &phone{}
		alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 20*m + 10*time.Second}}}, p, alertSettings{}, time.Hour)
		wantMessages(t, p, "The internet was out")
	})
}

func TestASiteIsToldWhileItIsDown(t *testing.T) {
	const m = time.Minute
	p := &phone{}
	alertRun(t, &fakeNet{cuts: []cut{{"site", 20 * m, 60 * m}}}, p, alertSettings{After: two}, 90*m)
	wantMessages(t, p, "Your site has been down since", "Your site is back. It was down from")
	if p.at[0] < 22*m || p.at[0] > 25*m || p.at[1] < 60*m || p.at[1] > 62*m {
		t.Errorf("told at %v", p.at)
	}
	p = &phone{} // over before anything could be said
	alertRun(t, &fakeNet{cuts: []cut{{"line", 10 * m, 14 * m}, {"site", 16 * m, 21 * m}}}, p, alertSettings{After: two}, time.Hour)
	wantMessages(t, p, "The internet was out", "Your site was down from")
}

func TestAFlappingLineSendsFewMessages(t *testing.T) {
	const m = time.Minute
	f := &fakeNet{}
	for i := range 20 {
		from := time.Duration(20+5*i) * m
		f.cuts = append(f.cuts, cut{"line", from, from + 3*m})
	}
	p := &phone{}
	alertRun(t, f, p, alertSettings{After: two}, 3*time.Hour)
	if n := strings.Count(strings.Join(p.messages, "\n"), "The internet was out"); n != 20 {
		t.Errorf("%d of 20 outages told in %d messages", n, len(p.messages))
	}
	for i := 1; i < len(p.at); i++ {
		if p.at[i]-p.at[i-1] < alertGap {
			t.Errorf("only %v between messages", p.at[i]-p.at[i-1])
		}
	}
	if len(p.messages) > 8 {
		t.Errorf("%d messages", len(p.messages))
	}
}

func TestUnsentAlertsAreTriedAgainForADay(t *testing.T) {
	const m, h = time.Minute, time.Hour
	down := func(until time.Duration) func(time.Duration) error {
		return func(t time.Duration) error {
			if t < until {
				return errors.New("the service refused it (500)")
			}
			return nil
		}
	}
	p := &phone{broken: down(20 * h)}
	_, said := alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 30 * m}}}, p, alertSettings{After: two}, 10*h, 12*h)
	wantMessages(t, p, "The internet was out")
	if len(p.at) == 1 && p.at[0] > 20*h+alertGap {
		t.Errorf("sent only after %v", p.at[0])
	}
	if n := strings.Count(strings.Join(said, "\n"), "Couldn't send"); n != 2 { // once in each run
		t.Errorf("it complained %d times: %q", n, said)
	}
	p = &phone{broken: down(26 * h)}
	alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 30 * m}}}, p, alertSettings{After: two}, 30*h)
	wantMessages(t, p)
}

func TestARestartNeitherLosesNorRepeats(t *testing.T) {
	const m = time.Minute
	t.Run("after it was sent", func(t *testing.T) {
		p := &phone{}
		alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 30 * m}}}, p, alertSettings{After: two}, 40*m, 40*m, 40*m)
		wantMessages(t, p, "The internet was out")
	})
	t.Run("seconds after it was sent", func(t *testing.T) {
		p := &phone{}
		alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 30 * m}}}, p, alertSettings{After: two}, 30*m+15*time.Second, 40*m)
		wantMessages(t, p, "The internet was out")
		if len(p.at) > 0 && p.at[0] > 30*m+15*time.Second {
			t.Errorf("sent at %v, so this didn't test it", p.at)
		}
	})
	t.Run("before it could be sent", func(t *testing.T) {
		p := &phone{broken: func(t time.Duration) error {
			if t < 40*m {
				return errors.New("no")
			}
			return nil
		}}
		alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 30 * m}}}, p, alertSettings{After: two}, 35*m, 40*m)
		wantMessages(t, p, "(10 min). Your router still")
	})
	t.Run("in the middle of the outage", func(t *testing.T) {
		p := &phone{}
		alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 40 * m}}}, p, alertSettings{After: two}, 30*m, 40*m)
		wantMessages(t, p, "(20 min)")
	})
	t.Run("and it was over when the finder came back", func(t *testing.T) {
		p := &phone{}
		alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 30*m + time.Second}}}, p, alertSettings{After: two}, 30*m, 40*m)
		wantMessages(t, p, "until at least")
	})
	t.Run("while the site is down", func(t *testing.T) {
		p := &phone{}
		alertRun(t, &fakeNet{cuts: []cut{{"site", 20 * m, 80 * m}}}, p, alertSettings{After: two}, 40*m, 80*m)
		wantMessages(t, p, "has been down since", "Your site is back. It was down")
		if len(p.messages) == 2 && !strings.Contains(p.messages[1], "(1 h)") && !strings.Contains(p.messages[1], "(59 min") && !strings.Contains(p.messages[1], "(1 h 0") {
			t.Errorf("not the whole time: %s", p.messages[1])
		}
	})
}

// A power cut leaves only what was saved during the outage.
func TestAnOutageCutOffByAPowerCutIsTold(t *testing.T) {
	dir := t.TempDir()
	alertsOn(t, dir, alertSettings{After: two})
	quiet := func(string, ...any) {}
	begun := clock().Add(-10 * time.Minute)
	o := outage{Start: at(begun), End: at(begun.Add(5 * time.Minute)), Fault: onLine}
	openAlerts(dir, quiet).now([]*outage{&o})
	a := openAlerts(dir, quiet)
	if len(a.q.Ready) > 0 {
		t.Fatal("too early: it may still go on")
	}
	a.now(nil) // nothing open: the internet was seen working
	if text, _, _ := a.due(clock()); !strings.Contains(text, "until at least") {
		t.Errorf("says %q", text)
	}
	// Going to sleep looks like an outage at first. The watcher takes that back.
	b := openAlerts(t.TempDir(), quiet)
	b.on = true
	b.now([]*outage{&o})
	b.now(nil)
	if len(b.q.Going)+len(b.q.Held)+len(b.q.Ready) != 0 {
		t.Error("an outage that was taken back is still told")
	}
}

func TestAlertQueueSurvivesDamageAndClockChanges(t *testing.T) {
	for _, text := range []string{"{", "[]", "7", `{"ready":[null,{"outage":{"start":-5,"end":1}},{"outage":{"start":9,"end":1}},{"outage":{"start":1,"end":9000000000000000000}}],"going":[null],"held":[null]}`} {
		dir := t.TempDir()
		alertsOn(t, dir, alertSettings{After: two})
		os.WriteFile(filepath.Join(dir, queueName), []byte(text), 0o600)
		a := openAlerts(dir, func(string, ...any) {})
		if a.now(nil); !a.on || len(a.q.Ready)+len(a.q.Held)+len(a.q.Going) != 0 {
			t.Errorf("%s: %+v", text, a.q)
		}
	}
	dir := t.TempDir()
	alertsOn(t, dir, alertSettings{After: two})
	b, _ := json.Marshal(alertQueue{Last: at(clock().Add(24 * 365 * time.Hour))})
	os.WriteFile(filepath.Join(dir, queueName), b, 0o600)
	if a := openAlerts(dir, func(string, ...any) {}); time.Until(a.nextSend) > alertGap {
		t.Errorf("a clock that was ahead silences alerts for %v", time.Until(a.nextSend))
	}
	a := &alerts{dir: dir, on: true, say: func(string, ...any) {}, settings: alertSettings{After: two}}
	for i := range ms(5000) {
		a.q.Ready = append(a.q.Ready, &alertEvent{Outage: outage{Start: at(clock()) - i, End: at(clock()), Fault: onLine}})
	}
	a.q.trim()
	text, _, _ := a.due(clock())
	if len(a.q.Ready) != maxEvents || len(text) > 1900 || !strings.Contains(text, "Before that: 4990 more") { // Discord takes 2000
		t.Errorf("%d kept, %d letters: …%s", len(a.q.Ready), len(text), text[max(0, len(text)-80):])
	}
}

func TestCallsShowThatTheHomeIsOnline(t *testing.T) {
	const m = time.Minute
	p := &phone{}
	alertRun(t, &fakeNet{cuts: []cut{{"line", 20 * m, 42 * m}}}, p, alertSettings{After: two, Call: "https://h.example/call"}, time.Hour)
	if len(p.calls) < 8 || len(p.calls) > 10 {
		t.Errorf("called at %v", p.calls)
	}
	for _, c := range p.calls {
		if c >= 20*m && c < 42*m {
			t.Errorf("called at %v, during the outage", c)
		}
	}
	if i := slices.IndexFunc(p.calls, func(c time.Duration) bool { return c >= 42*m }); i < 0 || p.calls[i] > 43*m+30*time.Second {
		t.Errorf("online again, but called at %v", p.calls)
	}
}

// A service that never answers mustn't change what the checks see, or keep the finder from stopping.
func TestASlowServiceHoldsNothingUp(t *testing.T) {
	const m = time.Minute
	cuts := []cut{{"line", 20 * m, 25 * m}, {"beyond", 30 * m, 34 * m}, {"site", 40 * m, 45 * m}}
	want := watch(t, &fakeNet{cuts: cuts}, time.Hour)
	dir := t.TempDir()
	alertsOn(t, dir, alertSettings{After: two, Call: "https://h.example/call"})
	var n notes
	synctest.Test(t, func(t *testing.T) {
		f := &fakeNet{start: time.Now(), cuts: cuts}
		ctx, cancel := context.WithTimeout(t.Context(), time.Hour)
		defer cancel()
		a := openAlerts(dir, func(string, ...any) {})
		a.visit = func(ctx context.Context, _, _ string) error { <-ctx.Done(); return ctx.Err() }
		watchAndTell(ctx, f, &n, a, true)
		if late := time.Since(f.start) - time.Hour; late > 10*time.Second {
			t.Errorf("it stopped %v late", late)
		}
		time.Sleep(2 * slowWait)
	})
	show := func(n notes) string { b, _ := json.Marshal(n.outages); return string(b) }
	if show(n) != show(want) || len(n.outages) != 3 {
		t.Errorf("with a hanging service: %s\nwithout alerts: %s", show(n), show(want))
	}
}

func TestAlertsCanBeSwitchedWhileRunning(t *testing.T) {
	const m = time.Minute
	dir := t.TempDir()
	p := &phone{}
	synctest.Test(t, func(t *testing.T) {
		f := &fakeNet{start: time.Now(), cuts: []cut{{"line", 20 * m, 25 * m}, {"line", 60 * m, 65 * m}, {"line", 100 * m, 105 * m}}}
		p.start = f.start
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Hour)
		defer cancel()
		a := openAlerts(dir, func(string, ...any) {})
		a.visit = p.visit(f)
		go func() {
			time.Sleep(50 * m)
			alertsOn(t, dir, alertSettings{After: two})
			time.Sleep(40 * m)
			if err := removeAlerts(dir, io.Discard); err != nil {
				t.Error(err)
			}
		}()
		watchAndTell(ctx, f, &notes{}, a, true)
		time.Sleep(2 * slowWait)
	})
	wantMessages(t, p, "The internet was out")
	if names, _ := os.ReadDir(dir); len(names) != 0 {
		t.Errorf("left behind: %v", names)
	}
}

// Nothing the finder prints or exports may hold the address.
func TestResultsNeverHoldTheAddress(t *testing.T) {
	dir := t.TempDir()
	alertsOn(t, dir, alertSettings{After: two})
	now := time.Now()
	s, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	j := &alerting{journal: s, alerts: openAlerts(dir, s.say), w: &watcher{}}
	j.outage(outage{Start: at(now.Add(-time.Hour)), End: at(now), Fault: onLine})
	j.hour(hour{At: at(now.Truncate(time.Hour)), Watched: 1000, Rounds: 50})
	unlock()
	r, err := load(dir, now)
	if err != nil || len(r.Outages) != 1 {
		t.Fatal(r, err)
	}
	b, _ := json.Marshal(r)
	var out bytes.Buffer
	report(&out, r, 30, now)
	for _, text := range []string{string(b), out.String()} {
		if strings.Contains(text, alertSecret) || strings.Contains(text, "h.example") {
			t.Errorf("the address is in %s", text)
		}
	}
	for _, name := range []string{logName, queueName} {
		if b, _ := os.ReadFile(filepath.Join(dir, name)); len(b) == 0 || bytes.Contains(b, []byte(alertSecret)) {
			t.Errorf("%s: %s", name, b)
		}
	}
}

func dnsError() error { return &net.DNSError{Err: "no such host", Name: alertSecret, IsNotFound: true} }
