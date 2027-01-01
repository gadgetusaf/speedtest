package main

import (
	"crypto/rand"
	"crypto/tls"
	"encoding/csv"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// What a deep look at the server found.

// A certificate that can't be checked isn't our own network failing, which would put the home
// in doubt again and again.
func TestABadCertificateDoesntHideASilentHome(t *testing.T) {
	s := newHomeSite(t, 2)
	s.answer = func(string) (int, error) {
		return 0, &tls.CertificateVerificationError{Err: errors.New("unknown authority")}
	}
	f := s.paired()
	f.messages(aPhone, true)
	f.state()
	seen := map[string]int{}
	for range 24 * 60 {
		s.pass(time.Minute)
		seen[f.look().mood()]++
	}
	if seen["silent"] < 1300 {
		t.Errorf("minutes of a silent day by what pages say: %v", seen)
	}
}

func TestTheImageKnowsRootCertificates(t *testing.T) {
	b, err := os.ReadFile("../Dockerfile")
	if err != nil {
		t.Skip(err)
	}
	if !strings.Contains(string(b), "/etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/") {
		t.Error("without them no message reaches a phone")
	}
}

func TestDaysToComeDontStayInTheLog(t *testing.T) {
	l, err := openLog(t.TempDir(), 7, 1e6, "full")
	if err != nil {
		t.Fatal(err)
	}
	defer l.close(time.Second)
	// At noon: 25 hours later must be tomorrow, also if this runs in the last hour of a day.
	now := time.Now().UTC().Truncate(24 * time.Hour).Add(12 * time.Hour)
	line := func(day time.Time, n int) {
		os.WriteFile(l.path(day.UTC().Format(time.DateOnly)), []byte(strings.Repeat(`{"v":1,"id":"x","address":"203.0.113.7"}`+"\n", n)), 0o600)
	}
	for i := 1; i < 6; i++ {
		line(now.AddDate(0, 0, -i), 1000)
	}
	line(now.AddDate(3, 0, 0), 24000)
	l.expire(now)
	if n := len(l.list()); n != 6 {
		t.Errorf("%d days, want 6: the clock may be wrong now", n)
	}
	l.expire(now.Add(25 * time.Hour))
	if days := l.list(); len(days) != 5 || days[4].day > now.UTC().Format(time.DateOnly) {
		t.Errorf("left: %+v", days)
	}
}

func TestDamagedFilesWithAddressesGo(t *testing.T) {
	dir := t.TempDir()
	for _, f := range []string{"blocks.json", "names.json"} {
		os.WriteFile(filepath.Join(dir, f), []byte(`{"203.0.113.7/32":`), 0o600)
	}
	b, _ := openBlocks(dir)
	n, _ := openNames(dir)
	l, _ := openLog(dir, 7, 1e6, "full")
	defer l.close(time.Second)
	c := Config{Blocks: b, Names: n, Log: l}
	left := func() int { x, _ := filepath.Glob(filepath.Join(dir, "*.damaged")); return len(x) }
	for _, x := range []struct{ days, left int }{{0, 2}, {6, 2}, {8, 1}, {364, 1}, {366, 0}} {
		if c.sweepData(time.Now().AddDate(0, 0, x.days)); left() != x.left {
			t.Errorf("after %d days: %d files, want %d", x.days, left(), x.left)
		}
	}
}

func TestDeletingAnAddressTakesHalfLinesToo(t *testing.T) {
	l, _ := openLog(t.TempDir(), 7, 1e6, "full")
	defer l.close(time.Second)
	day := time.Now().UTC().Format(time.DateOnly)
	os.WriteFile(l.path(day), []byte(`{"v":1,"id":"A","kind":"test","address":"203.0.113.7","agent":"half`+"\n"+`{"v":1,"id":"B","kind":"test","address":"198.51.100.1"}`+"\n"), 0o600)
	if _, err := l.remove(func(r record) bool { return r.Address == "203.0.113.7" }); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(l.path(day))
	if strings.Contains(string(b), "203.0.113.7") || !strings.Contains(string(b), `"id":"B"`) {
		t.Errorf("left: %s", b)
	}
}

func TestAMappedRangeIsBlocked(t *testing.T) {
	b, _ := openBlocks(t.TempDir())
	if _, err := b.add("::ffff:203.0.113.0/120", "", 1, time.Now()); err != nil {
		t.Fatal(err)
	}
	if b.until(netip.MustParseAddr("203.0.113.7"), time.Now()).IsZero() {
		t.Error("not blocked")
	}
}

func TestNoFormulaAfterASemicolon(t *testing.T) {
	c := csv.NewReader(strings.NewReader(cell(`Mozilla/5.0 (X11;=HYPERLINK("http://evil.example");-2+3;@x)`)))
	c.Comma, c.LazyQuotes = ';', true
	row, err := c.Read()
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range row {
		if strings.ContainsRune("=+-@", rune(x[0])) {
			t.Errorf("a spreadsheet would run %q", x)
		}
	}
	if s := "Mozilla/5.0 (compatible; Bot/2.1; +http://bot.example)"; cell(s) != s {
		t.Error(cell(s))
	}
}

func TestDamagedHomes(t *testing.T) {
	s := newHomeSite(t, 5)
	f := s.paired()
	f.messages(aPhone, true)
	f.state()
	s.h.flush()
	var id string
	for id = range s.h.all {
	}
	b, _ := os.ReadFile(s.h.path(id))
	now := time.Now()
	open := func(text string) *homes {
		dir := t.TempDir()
		os.MkdirAll(filepath.Join(dir, homesFolder), 0o700)
		os.WriteFile(filepath.Join(dir, homesFolder, id+".json"), []byte(text), 0o600)
		os.WriteFile(filepath.Join(dir, homesFolder, id+".results"), []byte("\x00\x00\x00\x00\x00\x00\x00\x01"+strings.Repeat("sealed", 9)), 0o600)
		h, err := openHomes(dir, 5, "a@b.example", now)
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	if h := open(strings.Replace(string(b), aPhone, "https://web.push.example/abc", 1)); len(h.all) != 1 || len(h.all[id].Push) != 0 {
		t.Error("a push service of another version costs the home")
	}
	h := open(string(b[:len(b)-9]))
	site, _ := newHandler(os.DirFS("static"), Config{Homes: h})
	r := httptest.NewRequest("DELETE", "/api/home", nil)
	r.Header.Set("X-Home", id)
	r.Header.Set("X-Home-Delete", strings.Repeat("0", 64))
	w := httptest.NewRecorder()
	site.ServeHTTP(w, r)
	if left, _ := filepath.Glob(filepath.Join(h.dir, id+"*")); w.Code != http.StatusNoContent || len(left) > 0 {
		t.Errorf("%d, left %v", w.Code, left)
	}
	var x homeFile
	json.Unmarshal(b, &x)
	x.Heard = now.AddDate(9, 0, 0)
	b, _ = json.Marshal(x)
	if h = open(string(b)); h.all[id].Heard.After(now) {
		t.Error("heard from in nine years")
	}
}

func TestANewPushKeySurvivesACrash(t *testing.T) {
	s := newHomeSite(t, 5)
	s.paired().messages(aPhone, true)
	s.h.flush()
	os.WriteFile(filepath.Join(s.h.dir, pushKeyFile), []byte("{"), 0o600)
	dir := filepath.Dir(s.h.dir)
	openHomes(dir, 5, "a@b.example", time.Now())
	h, err := openHomes(dir, 5, "a@b.example", time.Now()) // killed at once
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range h.all {
		if len(x.Push) > 0 {
			t.Error("a device with the old key is back")
		}
	}
}

func TestTheDoor(t *testing.T) {
	at := func(s string) net.Addr { return net.TCPAddrFromAddrPort(netip.MustParseAddrPort(s)) }
	proxies, _ := readProxies("198.51.100.9")
	for _, x := range []struct {
		c    Config
		from string
		want string
	}{
		{Config{}, "203.0.113.7:1", "203.0.113.7"},
		{Config{}, "[2001:db8:1:2:3::4]:1", "2001:db8:1:2::/64"},
		{Config{}, "172.17.0.1:1", ""}, // Docker's own, for all visitors
		{Config{}, "127.0.0.1:1", ""},
		{Config{TrustProxy: true}, "203.0.113.7:1", ""},
		{Config{TrustProxy: true, Proxies: proxies}, "198.51.100.9:1", ""},
		{Config{TrustProxy: true, Proxies: proxies}, "203.0.113.7:1", "203.0.113.7"},
	} {
		if got := newDoor(nil, x.c).key(at(x.from)); got != x.want {
			t.Errorf("%s with %+v: %q, want %q", x.from, x.c, got, x.want)
		}
	}
	d := newDoor(nil, Config{})
	for i := range maxConnsEach {
		if !d.enter("a") {
			t.Fatal(i)
		}
	}
	if d.enter("a") || !d.enter("b") {
		t.Error("one address must stop at its own share")
	}
	for range maxConns - maxConnsEach - 1 {
		d.enter("")
	}
	if d.enter("c") {
		t.Error("more than there is room for")
	}
	if d.leave("a"); !d.enter("c") {
		t.Error("no room after one left")
	}
}

// Whoever leaves makes room, once, also after a WebSocket took the connection over.
func TestTheDoorCountsRight(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	d := newDoor(ln, Config{})
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/take" {
			c, _, err := http.NewResponseController(w).Hijack()
			if err == nil {
				c.Close()
				c.Close()
			}
			return
		}
		io.WriteString(w, rand.Text())
	})}
	go srv.Serve(d)
	for range 20 {
		for _, p := range []string{"/", "/take"} {
			c := &http.Client{Transport: &http.Transport{}}
			if res, err := c.Get("http://" + ln.Addr().String() + p); err == nil {
				res.Body.Close()
			}
			c.CloseIdleConnections()
		}
	}
	srv.Close()
	for range 100 {
		d.mu.Lock()
		n := d.open
		d.mu.Unlock()
		if n == 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Errorf("%d still counted", d.open)
}
