package main

import (
	"bytes"
	"compress/gzip"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// homeKeys is a finder's side of the protocol, written only from the comment in homes.go.
type homeKeys struct {
	id, write, read, drop string
	seal                  []byte
}

func keysOf(key []byte) (k homeKeys) {
	get := func(what string, n int) []byte {
		b, err := hkdf.Key(sha256.New, key, nil, "speedtest home 1 "+what, n)
		if err != nil {
			panic(err)
		}
		return b
	}
	write := make([]byte, 32)
	rand.Read(write)
	return homeKeys{hex.EncodeToString(get("id", 16)), hex.EncodeToString(write), hex.EncodeToString(get("read", 32)), hex.EncodeToString(get("delete", 32)), get("seal", 32)}
}

func hashOf(secret string) string {
	b, _ := hex.DecodeString(secret)
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func (k homeKeys) aead() cipher.AEAD {
	b, err := aes.NewCipher(k.seal)
	if err != nil {
		panic(err)
	}
	g, err := cipher.NewGCM(b)
	if err != nil {
		panic(err)
	}
	return g
}

func (k homeKeys) sealWith(nonce []byte, kind string, version int64, plain []byte) []byte {
	return k.aead().Seal(bytes.Clone(nonce), nonce, plain, fmt.Appendf(nil, "speedtest home 1 %s %s %d", k.id, kind, version))
}

func (k homeKeys) sealed(kind string, version int64, plain []byte) []byte {
	nonce := make([]byte, 12)
	rand.Read(nonce)
	return k.sealWith(nonce, kind, version, plain)
}

func (k homeKeys) open(kind string, version int64, b []byte) ([]byte, error) {
	return k.aead().Open(nil, b[:12], b[12:], fmt.Appendf(nil, "speedtest home 1 %s %s %d", k.id, kind, version))
}

func padded(v any) []byte {
	b, _ := json.Marshal(v)
	return append(b, bytes.Repeat([]byte(" "), 1024-len(b))...)
}

func showKey(key []byte) string {
	n, five := new(big.Int).SetBytes(key), big.NewInt(32)
	out := make([]byte, 26)
	for i := len(out) - 1; i >= 0; i-- {
		var digit big.Int
		n.DivMod(n, five, &digit)
		out[i] = inviteLetters[digit.Int64()]
	}
	return string(out)
}

func vectorKey() []byte {
	key := make([]byte, 16)
	for i := range key {
		key[i] = byte(i)
	}
	return key
}

func TestHomeVectors(t *testing.T) {
	k := keysOf(vectorKey())
	nonce, _ := hex.DecodeString("101112131415161718191a1b")
	box := k.sealWith(nonce, "name", 7, padded(map[string]string{"name": "Cabin"}))
	if len(box) != smallSealed {
		t.Errorf("a sealed name has %d bytes", len(box))
	}
	doc, _ := os.ReadFile("homes.go")
	for what, v := range map[string]string{"key": showKey(vectorKey()), "number": k.id, "seal key": hex.EncodeToString(k.seal), "delete": k.drop, "delete hash": hashOf(k.drop), "read": k.read, "read hash": hashOf(k.read), "sealed": fmt.Sprintf("%x", sha256.Sum256(box))} {
		if strings.Count(string(doc), v) != 1 {
			t.Errorf("the comment lacks the vector %s = %s", what, v)
		}
	}
}

// homeSite is a server with homes, whose clock the test moves.
type homeSite struct {
	t   *testing.T
	dir string
	at  time.Time
	h   *homes
	client
	pushed []string // what the push services got
	answer func(endpoint string) (int, error)
	mu     sync.Mutex
}

func newHomeSite(t *testing.T, most int) *homeSite {
	s := &homeSite{t: t, dir: t.TempDir(), at: time.Now().Round(0)}
	s.start(most)
	return s
}

func (s *homeSite) RoundTrip(r *http.Request) (*http.Response, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pushed = append(s.pushed, r.URL.String())
	status := http.StatusCreated
	if s.answer != nil {
		var err error
		if status, err = s.answer(r.URL.String()); err != nil {
			return nil, err
		}
	}
	return &http.Response{StatusCode: status, Body: http.NoBody, Header: http.Header{}, Request: r}, nil
}

// start also restarts: what isn't on the disk is lost.
func (s *homeSite) start(most int) {
	s.t.Helper()
	h, err := openHomes(s.dir, most, "ann@example.com", s.at)
	if err != nil {
		s.t.Fatal(err)
	}
	h.clock = func() time.Time { return s.at }
	h.push.client.Transport = s
	s.h, s.client = h, serve(s.t, Config{Homes: h, TrustProxy: true}, nil)
}

// pass lets time go by as it does while the server runs.
func (s *homeSite) pass(d time.Duration) {
	for d > 0 {
		step := min(d, homeTick)
		s.at, d = s.at.Add(step), d-step
		s.h.tick(s.at)
		s.deliver()
	}
}

func (s *homeSite) deliver() {
	for {
		select {
		case m := <-s.h.out:
			s.h.deliver(m)
		default:
			return
		}
	}
}

// testFinder is a whole finder, as far as this server can tell.
type testFinder struct {
	s *homeSite
	homeKeys
	last map[string]int64
	sent versions
}

func (s *homeSite) finder() *testFinder {
	key := make([]byte, 16)
	rand.Read(key)
	return &testFinder{s: s, homeKeys: keysOf(key), last: map[string]int64{}}
}

func (f *testFinder) pair(invite string) int {
	b, _ := json.Marshal(map[string]string{"invite": invite, "write": hashOf(f.write), "read": hashOf(f.read), "delete": hashOf(f.drop)})
	status, _, _ := f.s.do("POST", "/api/home", bytes.NewReader(b), "X-Home", f.id)
	return status
}

func (f *testFinder) put(kind string, plain []byte) (int, http.Header) {
	v := max(f.last[kind]+1, f.s.at.UnixMilli())
	status, h, body := f.s.do("PUT", "/api/home/"+kind, bytes.NewReader(f.sealed(kind, v, plain)), "X-Home", f.id, "X-Home-Write", f.write, "X-Home-Version", fmt.Sprint(v))
	switch status {
	case http.StatusOK:
		f.last[kind] = v
		json.Unmarshal([]byte(body), &f.sent)
	case http.StatusConflict:
		var no struct{ Version int64 }
		json.Unmarshal([]byte(body), &no)
		f.last[kind] = no.Version
	}
	return status, h
}

func (f *testFinder) state(open ...any) int {
	if open == nil {
		open = []any{}
	}
	status, _ := f.put("state", padded(map[string]any{"at": f.s.at.UnixMilli(), "open": open, "results": f.last["results"]}))
	return status
}

type homeView struct {
	Now, Made, Heard int64
	Silent           *bool
	Away             []int64
	Push             string
	State, Name      *sealed
	Results          *struct{ Version, Size int64 }
}

func (f *testFinder) look() (v homeView) {
	f.s.t.Helper()
	status, _, body := f.s.do("GET", "/api/home", nil, "X-Home", f.id, "X-Home-Read", f.read)
	if status != http.StatusOK || json.Unmarshal([]byte(body), &v) != nil {
		f.s.t.Fatalf("looking: %d %s", status, body)
	}
	return v
}

func (v homeView) mood() string {
	if v.Silent == nil {
		return "can't tell"
	}
	return map[bool]string{true: "silent", false: "here"}[*v.Silent]
}

func (f *testFinder) want(when, mood string) {
	f.s.t.Helper()
	if got := f.look().mood(); got != mood {
		f.s.t.Errorf("%s: %s, not %s", when, got, mood)
	}
}

func (f *testFinder) messages(endpoint string, on bool) int {
	b, _ := json.Marshal(map[string]any{"endpoint": endpoint, "on": on})
	status, _, _ := f.s.do("POST", "/api/home/push", bytes.NewReader(b), "X-Home", f.id, "X-Home-Read", f.read)
	return status
}

func (s *homeSite) invite() string {
	s.t.Helper()
	code, err := s.h.invite(s.at)
	if err != nil {
		s.t.Fatal(err)
	}
	return code
}

func (s *homeSite) paired() *testFinder {
	s.t.Helper()
	f := s.finder()
	if status := f.pair(s.invite()); status != http.StatusCreated {
		s.t.Fatalf("pairing: %d", status)
	}
	return f
}

func zipped(s string) []byte {
	var b bytes.Buffer
	z := gzip.NewWriter(&b)
	io.WriteString(z, s)
	z.Close()
	return b.Bytes()
}

const aPhone, aLaptop = "https://web.push.apple.com/QGx-secret-1", "https://updates.push.services.mozilla.com/wpush/v2/secret-2"

// A home from its first day to its last.
func TestHomeLife(t *testing.T) {
	var logged bytes.Buffer
	log.SetOutput(&logged)
	defer log.SetOutput(os.Stderr)
	s := newHomeSite(t, 3)
	f := s.finder()
	code := s.invite()
	if status := f.pair(strings.ToLower(strings.ReplaceAll(code, "-", " "))); status != http.StatusCreated {
		t.Fatalf("pairing: %d", status)
	}
	if status := f.pair(code); status != http.StatusOK { // the answer got lost
		t.Errorf("pairing again: %d", status)
	}
	name := padded(map[string]string{"name": "Cabin"})
	if status, _ := f.put("name", name); status != http.StatusOK {
		t.Fatalf("name: %d", status)
	}
	if v := f.look(); v.State != nil || v.Results != nil || v.mood() != "here" || v.Push == "" {
		t.Errorf("at first: %+v", v)
	}
	f.state()
	const export = `{"app":"speedtest-finder","outages":["at 19:02"]}`
	if status, _ := f.put("results", zipped(export)); status != http.StatusOK || f.sent.Results != f.last["results"] || f.sent.Name != f.last["name"] {
		t.Fatalf("results: %d %+v", status, f.sent)
	}
	f.state(map[string]any{"start": 5, "fault": "line"})

	read := func() string {
		status, h, body := s.do("GET", "/api/home/results", nil, "X-Home", f.id, "X-Home-Read", f.read)
		if status != http.StatusOK || h.Get("X-Home-Version") != fmt.Sprint(f.last["results"]) {
			t.Fatalf("results: %d %v", status, h)
		}
		b, err := f.open("results", f.last["results"], []byte(body))
		if err != nil {
			t.Fatal(err)
		}
		z, _ := gzip.NewReader(bytes.NewReader(b))
		b, _ = io.ReadAll(z)
		return string(b)
	}
	if got := read(); got != export {
		t.Errorf("read %q", got)
	}
	v := f.look()
	if b, err := f.open("name", v.Name.Version, v.Name.Data); err != nil || !bytes.Equal(b, name) {
		t.Errorf("name: %v", err)
	}
	if b, err := f.open("state", v.State.Version, v.State.Data); err != nil || !bytes.Contains(b, []byte(`"line"`)) {
		t.Errorf("state: %v", err)
	}
	// Neither swapped, nor an old one under a new number.
	if _, err := f.open("state", v.Name.Version, v.Name.Data); err == nil {
		t.Error("a name opens as a state")
	}
	if _, err := f.open("state", v.State.Version+1, v.State.Data); err == nil {
		t.Error("a state opens under another version")
	}

	for _, e := range []string{aPhone, aLaptop, aPhone} {
		if status := f.messages(e, true); status != http.StatusNoContent {
			t.Errorf("messages: %d", status)
		}
	}
	for range 30 {
		s.pass(time.Minute)
		if status := f.state(); status != http.StatusOK {
			t.Fatalf("state: %d", status)
		}
	}
	if len(s.pushed) != 0 {
		t.Errorf("messages about a home that is there: %v", s.pushed)
	}
	last := s.at
	s.pass(silentAfter - homeTick)
	f.want("before 5 minutes", "here")
	s.pass(homeTick)
	f.want("after 5 minutes", "silent")
	if len(s.pushed) != 2 {
		t.Errorf("messages about the silence: %v", s.pushed)
	}

	// A restart while it is silent: we can't tell for a while, and nobody is told twice.
	s.h.close()
	s.start(3)
	f.want("after a restart", "can't tell")
	s.pass(settling - homeTick)
	f.want("9:45 after a restart", "can't tell")
	s.pass(homeTick)
	f.want("10 minutes after a restart", "silent")
	if len(s.pushed) != 2 {
		t.Errorf("told again after a restart: %v", s.pushed)
	}
	if read() != export {
		t.Error("a restart lost the results")
	}
	s.pass(time.Hour)
	if status := f.state(); status != http.StatusOK {
		t.Errorf("coming back: %d", status)
	}
	s.deliver()
	f.want("back", "here")
	if v := f.look(); len(v.Away) != 2 || v.Away[0] != last.UnixMilli() || v.Away[1] != s.at.UnixMilli() {
		t.Errorf("away %v, not from %d to %d", v.Away, last.UnixMilli(), s.at.UnixMilli())
	}
	if len(s.pushed) != 4 {
		t.Errorf("messages about the return: %v", s.pushed)
	}

	// What is on the disk, and in the log, says nothing.
	filepath.WalkDir(s.dir, func(p string, d os.DirEntry, _ error) error {
		info, _ := d.Info()
		if want := map[bool]os.FileMode{true: 0o700, false: 0o600}[d.IsDir()]; p != s.dir && info.Mode().Perm() != want {
			t.Errorf("%s has the mode %v", p, info.Mode())
		}
		b, _ := os.ReadFile(p)
		for _, secret := range []string{"Cabin", "19:02", "line", "127.0.0.1", f.write, f.read, f.drop, code, hex.EncodeToString(f.seal), base64.StdEncoding.EncodeToString(f.seal)} {
			if bytes.Contains(b, []byte(secret)) {
				t.Errorf("%s holds %q", p, secret)
			}
		}
		return nil
	})
	if status, _, _ := s.do("DELETE", "/api/home", nil, "X-Home", f.id, "X-Home-Write", f.write, "X-Home-Read", f.read, "X-Home-Delete", f.read); status != http.StatusNotFound {
		t.Errorf("a reader's secret deletes: %d", status)
	}
	for range 2 {
		if status, _, _ := s.do("DELETE", "/api/home", nil, "X-Home", f.id, "X-Home-Delete", f.drop); status != http.StatusNoContent {
			t.Errorf("deleting: %d", status)
		}
	}
	if left, _ := filepath.Glob(filepath.Join(s.dir, homesFolder, f.id+"*")); len(left) != 0 {
		t.Errorf("left on the disk: %v", left)
	}
	if status := f.state(); status != http.StatusNotFound {
		t.Errorf("a deleted home sends: %d", status)
	}
	s.pass(homeSave)
	s.start(3)
	if len(s.h.all) != 0 {
		t.Error("a deleted home came back")
	}
	for _, secret := range []string{"secret-1", "secret-2", f.id, f.write, code, "127.0.0.1"} {
		if strings.Contains(logged.String(), secret) {
			t.Errorf("the log has %q: %s", secret, logged.String())
		}
	}
}

func TestInvitations(t *testing.T) {
	s := newHomeSite(t, 5)
	code := s.invite()
	if disk, _ := os.ReadFile(filepath.Join(s.dir, homesFolder, invitesFile)); bytes.Contains(disk, []byte(code[:4])) || !bytes.Contains(disk, []byte(fingerprint(readInvite(code)))) {
		t.Errorf("the disk has the invitation itself: %s", disk)
	}
	var added sync.Map
	var all sync.WaitGroup
	for i := range 15 {
		f := s.finder()
		all.Go(func() { added.Store(i, f.pair(code)) })
	}
	all.Wait()
	counts := map[int]int{}
	added.Range(func(_, status any) bool { counts[status.(int)]++; return true })
	if counts[201] != 1 || counts[403] != 14 {
		t.Errorf("15 at once with one invitation: %v", counts)
	}
	s.start(5) // also: nobody's hourly count is left
	if status := s.finder().pair(code); status != http.StatusForbidden {
		t.Errorf("used before a restart: %d", status)
	}
	for _, bad := range []string{"", "ABCD", "0000-0000-0000-0000", strings.Repeat("A", 200)} {
		if status := s.finder().pair(bad); status != http.StatusForbidden {
			t.Errorf("%q: %d", bad, status)
		}
	}
	old := s.invite()
	s.at = s.at.Add(inviteLife)
	if status := s.finder().pair(old); status != http.StatusForbidden {
		t.Errorf("after 7 days: %d", status)
	}
	s.h.sweep(s.at)
	if n := len(s.h.invites.now()); n != 0 {
		t.Errorf("%d old invitations are kept", n)
	}

	// A full house keeps the invitation, and only tells those who have one.
	late := s.invite()
	for len(s.h.all) < 5 {
		s.paired()
	}
	if status := s.finder().pair(late); status != http.StatusServiceUnavailable {
		t.Errorf("full: %d", status)
	}
	if status := s.finder().pair("nope"); status != http.StatusForbidden {
		t.Errorf("full, without an invitation: %d", status)
	}
	if _, err := s.h.invite(s.at); err == nil {
		t.Error("an invitation to a full house")
	}
	for id := range s.h.all {
		s.h.remove(id)
		break
	}
	if status := s.finder().pair(late); status != http.StatusCreated {
		t.Errorf("once there is room: %d", status)
	}
	n := 0
	for ; n < 100 && s.finder().pair("nope") == http.StatusForbidden; n++ {
	}
	if n > registersPerHour {
		t.Errorf("%d tries in an hour", n)
	}
}

func TestHomeRefusals(t *testing.T) {
	s := newHomeSite(t, 5)
	f, other := s.paired(), s.paired()
	f.state()
	good := f.sealed("state", 1<<50, padded(map[string]any{}))
	head := func(more ...string) []string {
		h := map[string]string{"X-Home": f.id, "X-Home-Write": f.write, "X-Home-Read": f.read, "X-Home-Version": fmt.Sprint(int64(1 << 50))}
		for i := 0; i < len(more); i += 2 {
			h[more[i]] = more[i+1]
		}
		var out []string
		for k, v := range h {
			if v != "" {
				out = append(out, k, v)
			}
		}
		return out
	}
	routes := [][2]string{{"POST", ""}, {"PUT", "/state"}, {"PUT", "/name"}, {"PUT", "/results"}, {"GET", ""}, {"GET", "/results"}, {"GET", "/alive"}, {"POST", "/push"}, {"DELETE", ""}}
	for _, r := range routes {
		for _, from := range [][]string{{"Sec-Fetch-Site", "cross-site"}, {"Sec-Fetch-Site", "same-site"}, {"Sec-Fetch-Site", "none"}, {"Origin", "https://evil.example"}, {"Origin", "null"}} {
			if status, h, _ := s.do(r[0], "/api/home"+r[1], bytes.NewReader(good), head(from...)...); status != http.StatusForbidden || h.Get("Access-Control-Allow-Origin") != "" {
				t.Errorf("%s %s from %v: %d", r[0], r[1], from, status)
			}
		}
		if status, h, _ := s.do("OPTIONS", "/api/home"+r[1], nil, "Origin", "https://evil.example", "Access-Control-Request-Headers", "x-home"); status < 400 || h.Get("Access-Control-Allow-Headers") != "" {
			t.Errorf("asking first for %s: %d", r[1], status)
		}
		if r[0] == "POST" && r[1] == "" {
			continue
		}
		for what, h := range map[string][]string{
			"no secrets": head("X-Home-Write", "", "X-Home-Read", ""), "another's": head("X-Home-Write", other.write, "X-Home-Read", other.read), "hashes": head("X-Home-Write", hashOf(f.write), "X-Home-Read", hashOf(f.read)),
			"swapped": head("X-Home-Write", f.read, "X-Home-Read", f.write), "capitals": head("X-Home-Write", strings.ToUpper(f.write), "X-Home-Read", strings.ToUpper(f.read)), "unknown home": head("X-Home", strings.Repeat("0", 32)),
			"too long": head("X-Home-Write", f.write+"00", "X-Home-Read", f.read+"00"),
		} {
			want := http.StatusNotFound
			if r[0] == "DELETE" && what == "unknown home" {
				want = http.StatusNoContent
			}
			if status, _, _ := s.do(r[0], "/api/home"+r[1], bytes.NewReader(good), h...); status != want {
				t.Errorf("%s %s with %s: %d", r[0], r[1], what, status)
			}
		}
		for _, id := range []string{"", "..", "../../etc/passwd", f.id + "0", strings.ToUpper(f.id[:31]) + "G", "0"} {
			if status, _, _ := s.do(r[0], "/api/home"+r[1], bytes.NewReader(good), head("X-Home", id)...); status != http.StatusBadRequest {
				t.Errorf("%s %s with the number %q: %d", r[0], r[1], id, status)
			}
		}
	}
	for _, v := range []string{"", "0", "-1", "x", "1.5", "9007199254740992", "99999999999999999999"} {
		if status, _, _ := s.do("PUT", "/api/home/state", bytes.NewReader(good), head("X-Home-Version", v)...); status != http.StatusBadRequest {
			t.Errorf("version %q: %d", v, status)
		}
	}
	for _, n := range []int{0, 1, smallSealed - 1, smallSealed + 1, 1 << 20} {
		if status, _, _ := s.do("PUT", "/api/home/state", bytes.NewReader(make([]byte, n)), head()...); status != http.StatusBadRequest {
			t.Errorf("a state of %d bytes: %d", n, status)
		}
	}
	for n, want := range map[int]int{0: 400, 28: 400, maxResults + 1: 413} {
		for _, body := range []io.Reader{bytes.NewReader(make([]byte, n)), io.MultiReader(bytes.NewReader(make([]byte, n)))} { // the second is of unknown size
			if status, _, _ := s.do("PUT", "/api/home/results", body, head()...); status != want {
				t.Errorf("results of %d bytes: %d", n, status)
			}
		}
	}
	if status, _, _ := s.do("PUT", "/api/home/results", bytes.NewReader(make([]byte, maxResults)), head()...); status != http.StatusOK {
		t.Errorf("results of the most bytes: %d", status)
	}
	if status, h, _ := s.do("PUT", "/api/home/results", bytes.NewReader(make([]byte, 100)), head("X-Home-Version", fmt.Sprint(int64(1<<50+1)))...); status != http.StatusTooManyRequests || h.Get("Retry-After") != "300" {
		t.Errorf("results again at once: %d %v", status, h)
	}
	if status, _, body := s.do("PUT", "/api/home/results", bytes.NewReader(make([]byte, 100)), head()...); status != http.StatusConflict || strings.TrimSpace(body) != `{"version":1125899906842624}` {
		t.Errorf("the same version again: %d %s", status, body)
	}
	// Versions only go up, also with several at once.
	var all sync.WaitGroup
	for i := range 20 {
		all.Go(func() {
			v := int64(1<<50 + 1 + i)
			s.do("PUT", "/api/home/name", bytes.NewReader(f.sealed("name", v, padded(map[string]any{"i": i}))), head("X-Home-Version", fmt.Sprint(v))...)
		})
	}
	all.Wait()
	if got := f.look().Name.Version; got != 1<<50+20 {
		t.Errorf("the last name is %d", got-1<<50)
	}
	if _, err := f.open("name", f.look().Name.Version, f.look().Name.Data); err != nil {
		t.Error(err)
	}
	var d homeFile
	b, _ := os.ReadFile(s.h.path(f.id))
	if json.Unmarshal(b, &d); d.Name == nil || d.Name.Version != 1<<50+20 {
		t.Errorf("the disk has another name: %+v", d.Name)
	}
	for _, body := range []string{"", "{", `{"invite":5}`, `{"invite":"x","write":"y","read":"z","delete":"a"}`, fmt.Sprintf(`{"invite":%q,"write":%q,"read":%[2]q,"delete":%q}`, s.invite(), hashOf(f.write), hashOf(f.drop)), fmt.Sprintf(`{"invite":%q,"write":%q,"read":%q}`, s.invite(), hashOf(f.write), hashOf(f.read)), fmt.Sprintf(`{"invite":%q,"write":%q,"read":%q,"delete":%[2]q}`, s.invite(), hashOf(f.write), hashOf(f.read)), `{"invite":"` + strings.Repeat("x", 5000) + `"}`} {
		if status, _, _ := s.do("POST", "/api/home", strings.NewReader(body), "X-Home", strings.Repeat("a", 32)); status != http.StatusBadRequest {
			t.Errorf("%.40q: %d", body, status)
		}
	}
	// Someone else can't take a number.
	thief := s.finder()
	thief.id = f.id
	if status := thief.pair(s.invite()); status != http.StatusConflict {
		t.Errorf("taking a number: %d", status)
	}
	f.want("after all that", "here")
}

func TestHomeLimits(t *testing.T) {
	s := newHomeSite(t, 5)
	f, other := s.paired(), s.paired()
	n := 0
	for ; n < 1000 && f.state() == http.StatusOK; n++ {
	}
	if n != writesPerHour {
		t.Errorf("%d states in an hour", n)
	}
	if other.state() != http.StatusOK || f.look().State == nil {
		t.Error("one home's limit stops others, or its readers")
	}
	s.at = s.at.Add(time.Minute)
	if f.state() != http.StatusOK {
		t.Error("a home that slows down is still refused")
	}
	n = 0
	for ; n < 10_000; n++ {
		if status, _, _ := s.do("GET", "/api/home/alive", nil, "X-Forwarded-For", "203.0.113.9", "X-Home", f.id); status == http.StatusTooManyRequests {
			break
		}
	}
	if n != homeAsksPerHour {
		t.Errorf("%d guesses in an hour", n)
	}
	if f.state() != http.StatusOK {
		t.Error("guessing from elsewhere stops the finder")
	}
	s.pass(2 * time.Hour)
	if n := len(s.h.clients) + len(s.h.joins) + len(s.h.writes) + len(s.h.reads); n != 0 {
		t.Errorf("%d counts, some with addresses, stay in the memory", n)
	}

	b, _ := openBlocks(t.TempDir())
	b.add("203.0.113.0/24", "", 7, time.Now())
	c := serve(t, Config{Homes: s.h, Blocks: b, TrustProxy: true}, nil)
	for r, want := range map[string]int{"PUT /api/home/state": 403, "GET /api/home": 403, "POST /api/home": 403, "GET /api/home/alive": 403, "POST /api/home/push": 403, "DELETE /api/home": 204} {
		method, path, _ := strings.Cut(r, " ")
		if status, _, _ := c.do(method, path, nil, "X-Forwarded-For", "203.0.113.9", "X-Home", f.id, "X-Home-Write", f.write, "X-Home-Read", f.read, "X-Home-Delete", f.drop); status != want {
			t.Errorf("%s while blocked: %d", r, status)
		}
	}
}

func TestHomesOff(t *testing.T) {
	files := realPage(t)
	off := serve(t, Config{}, files)
	for _, r := range []string{"POST /api/home", "PUT /api/home/state", "GET /api/home", "GET /api/home/alive", "GET /api/home/results", "POST /api/home/push", "DELETE /api/home"} {
		method, path, _ := strings.Cut(r, " ")
		status, _, _ := off.do(method, path, nil, "X-Home", strings.Repeat("0", 32))
		if status != http.StatusNotFound && status != http.StatusMethodNotAllowed {
			t.Errorf("%s: %d", r, status)
		}
	}
	policy := func(c client) string { _, _, body := c.do("GET", "/privacy", nil); return strings.ToLower(body) }
	if _, _, page := off.do("GET", "/", nil); !strings.Contains(page, homesTag) {
		t.Error("the page is told of homes")
	}
	for _, word := range []string{"my homes", "pair", "push service"} {
		if strings.Contains(policy(off), word) {
			t.Errorf("the policy says %q", word)
		}
	}
	s := newHomeSite(t, 1)
	on := serve(t, Config{Homes: s.h}, files)
	if _, _, page := on.do("GET", "/", nil); !strings.Contains(page, `name="homes" content="on"`) {
		t.Error("the page isn't told of homes")
	}
	for _, words := range []string{"<h2>my homes</h2>", "90 days", "push service", "ip address isn't stored"} {
		if !strings.Contains(policy(on), words) {
			t.Errorf("the policy doesn't say %q", words)
		}
	}
	silent, err := openHomes(t.TempDir(), 1, "", time.Now())
	if err != nil || silent.push != nil {
		t.Fatalf("without a contact: %v", err)
	}
	if strings.Contains(policy(serve(t, Config{Homes: silent}, files)), "push service") {
		t.Error("the policy tells of messages that this site can't send")
	}
}

func TestHomeSettings(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	os.WriteFile(file, nil, 0o600)
	for _, tc := range []struct {
		dir, password string
		most          int
		want          string
	}{
		{"", testPassword, 5, "set -data-dir"}, {t.TempDir(), "", 5, "ADMIN_PASSWORD"}, {t.TempDir(), "short", 5, "ADMIN_PASSWORD"}, {t.TempDir(), testPassword, 101, "from 0 to 100"}, {t.TempDir(), testPassword, -1, "from 0 to 100"},
		{file, testPassword, 5, "can't be written"}, {t.TempDir(), testPassword, 100, ""}, {t.TempDir(), "", 0, ""}, {"", "", 0, ""},
	} {
		c := Config{MaxHomes: tc.most}
		err := c.openData(tc.dir, 0, 500, "full", 0, "", tc.password)
		if tc.want == "" && err != nil || tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want)) {
			t.Errorf("%+v: %v", tc, err)
		}
		if (c.Homes != nil) != (tc.want == "" && tc.most > 0) {
			t.Errorf("%+v: homes %v", tc, c.Homes)
		}
		if made, _ := filepath.Glob(filepath.Join(tc.dir, homesFolder)); tc.dir != "" && tc.most == 0 && len(made) != 0 {
			t.Error("a folder for homes, though they are off")
		}
	}
}

// What we didn't see ourselves says nothing about a home.
func TestSilenceNeedsUsThere(t *testing.T) {
	s := newHomeSite(t, 5)
	f := s.paired()
	f.state()
	f.messages(aPhone, true)
	s.pass(silentAfter)
	f.want("5 minutes after the start", "can't tell")
	f.state()
	s.pass(settling)
	f.want("later", "silent")
	f.state()
	s.deliver()
	s.pushed = nil

	s.pass(time.Minute)
	f.state()
	s.at = s.at.Add(8 * time.Hour) // asleep; someone asks before the next tick
	f.want("just awake", "can't tell")
	s.pass(settling - homeTick)
	f.want("not awake for long", "can't tell")
	if len(s.pushed) != 0 {
		t.Errorf("messages about our own sleep: %v", s.pushed)
	}
	s.pass(homeTick)
	f.want("awake for a while", "silent")

	// The clock is set back, then right again.
	f.state()
	s.at = s.at.Add(-24 * time.Hour)
	f.want("a day back", "here")
	s.at = s.at.Add(24 * time.Hour)
	f.want("a day on, as if the clock had never been wrong", "here")

	// With several homes, all silent at once means that it was us.
	g := s.paired()
	for range 12 {
		s.pass(time.Minute)
		f.state()
		g.state()
	}
	s.pass(silentAfter + time.Minute)
	g.want("both silent", "silent")
	f.state()
	g.want("one is back, and so are we", "can't tell")

	// One that reports rarely says nothing about another that was silent before.
	s = newHomeSite(t, 5)
	f, g = s.paired(), s.paired()
	f.messages(aPhone, true)
	f.state()
	s.pass(settling)
	f.state()
	g.state()
	s.deliver()
	s.pushed = nil
	for range 6 {
		s.pass(6 * time.Minute)
		g.state()
	}
	f.want("the other reports every 6 minutes", "silent")
	if s.deliver(); len(s.pushed) != 1 {
		t.Errorf("messages: %v", s.pushed)
	}

	// Nor does an address that never works.
	s = newHomeSite(t, 5)
	f, g = s.paired(), s.paired()
	bad := "https://nosuch.push.apple.com/x"
	s.answer = func(e string) (int, error) {
		if e == bad {
			return 0, errors.New("no such host")
		}
		return 201, nil
	}
	f.messages(bad, true)
	g.messages(aPhone, true)
	alive := s.paired()
	for range 40 {
		s.pass(time.Minute)
		s.deliver()
		alive.state()
	}
	g.want("another home's address is bad", "silent")
	alive.want("reports", "here")
	if s.h.trusted.After(s.at.Add(-30 * time.Minute)) {
		t.Error("a bad address keeps homes from ever counting as abandoned")
	}

	// With one home, a message that can't leave says the same.
	s = newHomeSite(t, 1)
	f = s.paired()
	f.messages(aPhone, true)
	s.pass(settling - time.Minute)
	f.state()
	s.answer = func(string) (int, error) { return 0, errors.New("no route to host") }
	s.pass(silentAfter)
	if len(s.pushed) != 1 {
		t.Errorf("%d tries", len(s.pushed))
	}
	f.want("we are offline", "can't tell")
	s.answer = nil
	f.state()
	s.pass(time.Minute)
	s.deliver()
	if len(s.pushed) != 1 || f.look().Away != nil {
		t.Errorf("a message about our own trouble: %v", s.pushed)
	}
}

func TestMessageLimits(t *testing.T) {
	s := newHomeSite(t, 2)
	f := s.paired()
	f.messages(aPhone, true)
	s.pass(settling)
	s.pushed = nil
	f.state()
	s.deliver()
	n := len(s.pushed)
	for range 9 { // gone for 6 minutes and back, all day
		s.pass(6 * time.Minute)
		f.state()
		s.deliver()
	}
	if got := len(s.pushed) - n; got < 4 || got > messagesPerHr+messagesPerHr {
		t.Errorf("%d messages in about an hour", got)
	}
	if s.h.all[f.id].Told {
		t.Error("the last message says it is silent, but it is back")
	}

	// Devices that are gone are forgotten; those that are busy are asked again, twice.
	s.pass(3 * time.Hour)
	f.state()
	s.deliver()
	s.pass(3 * time.Hour)
	f.messages(aLaptop, true)
	s.pushed = nil
	s.answer = func(e string) (int, error) {
		if e == aPhone {
			return http.StatusGone, nil
		}
		return http.StatusServiceUnavailable, nil
	}
	f.state()
	s.deliver()
	s.pass(2 * time.Minute)
	if len(s.pushed) != 4 {
		t.Errorf("tried %v", s.pushed)
	}
	if got := s.h.list(s.at)[0].Devices; got != 1 {
		t.Errorf("%d devices left", got)
	}
	s.start(2)
	if got := s.h.all[f.id].Push; len(got) != 1 || got[0] != aLaptop {
		t.Error("a device that is gone came back with a restart")
	}
	if status := f.messages(aLaptop, false); status != http.StatusNoContent || len(s.h.all[f.id].Push) != 0 {
		t.Errorf("turning off: %d", status)
	}
	for i := range maxDevices + 1 {
		want := http.StatusNoContent
		if i == maxDevices {
			want = http.StatusConflict
		}
		if status := f.messages(fmt.Sprint(aPhone, i), true); status != want {
			t.Errorf("device %d: %d", i, status)
		}
	}
}

func TestPushServices(t *testing.T) {
	for e, want := range map[string]bool{
		aPhone: true, aLaptop: true, "https://fcm.googleapis.com/fcm/send/abc:def-_": true, "https://wns2-am3p.notify.windows.com/w/?token=a%2fb": true,
		"http://fcm.googleapis.com/fcm/send/a": false, "https://fcm.googleapis.com:444/a": false, "https://fcm.googleapis.com:/a": false, "https://fcm.googleapis.com": false, "https://fcm.googleapis.com/": false,
		"https://evilfcm.googleapis.com/a": false, "https://x.fcm.googleapis.com/a": false, "https://fcm.googleapis.com.evil.example/a": false, "https://evil.example/fcm.googleapis.com": false, "https://.push.apple.com/a": false, "https://push.apple.com/a": false,
		"https://user@fcm.googleapis.com/a": false, "https://fcm.googleapis.com@evil.example/a": false, "https://fcm.googleapis.com\\@evil.example/a": false, "https://fcm.googleapis.com/a#b": false, "https://fcm.googleapis.com/a b": false, "https://fcm.googleapis.com/a\r\nX: y": false,
		"https://127.0.0.1/a": false, "https://[::1]/a": false, "": false, "x": false, "https://FCM.googleapis.com/é": false, "https://fcm.googleapis.com/" + strings.Repeat("a", maxEndpoint): false,
	} {
		if knownPushService(e) != want {
			t.Errorf("%.80q: %v", e, !want)
		}
	}
	for ip, want := range map[string]bool{"142.250.1.1": true, "2a00:1450:4001::5f": true, "127.0.0.1": false, "10.0.0.1": false, "192.168.1.1": false, "172.16.0.1": false, "169.254.169.254": false, "100.64.0.1": false, "0.0.0.0": false, "224.0.0.1": false, "255.255.255.255": false, "::1": false, "::": false, "fe80::1": false, "fd00::1": false, "::ffff:10.0.0.1": false, "64:ff9b::a00:1": false, "64:ff9b::8efa:101": true} {
		if publicAddress(netip.MustParseAddr(ip)) != want {
			t.Errorf("%s public: %v", ip, !want)
		}
	}
	// A name of a known service that leads to this computer gets nothing.
	asked := false
	here := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { asked = true }))
	defer here.Close()
	if _, err := pushClient().Get(here.URL); err == nil || asked || !strings.Contains(err.Error(), "not a public address") {
		t.Errorf("reached 127.0.0.1: %v", err)
	}
	if err := pushClient().CheckRedirect(nil, nil); err != http.ErrUseLastResponse {
		t.Error("follows redirects")
	}
}

func TestPushSignature(t *testing.T) {
	dir := t.TempDir()
	for contact, want := range map[string]string{"ann@example.com": "mailto:ann@example.com", " https://example.com/me ": "https://example.com/me", "": "", "Ann": "", "http://example.com": "", "ann@localhost": "", "Ann <ann@example.com>": ""} {
		if got := contactLink(contact); got != want {
			t.Errorf("%q: %q", contact, got)
		}
	}
	p, fresh, err := openPusher(dir, "ann@example.com")
	if err != nil || !fresh {
		t.Fatal(fresh, err)
	}
	var got *http.Request
	p.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		got = r
		return &http.Response{StatusCode: 201, Body: http.NoBody}, nil
	})
	now := time.Now()
	if how, _ := p.send(aPhone, "topic", now); how != delivered {
		t.Fatal(how)
	}
	if got.Method != "POST" || got.ContentLength != 0 || got.Header.Get("Content-Encoding") != "" || got.Header.Get("TTL") != "86400" || got.Header.Get("Topic") != "topic" {
		t.Errorf("sent %+v", got)
	}
	signed, public, ok := strings.Cut(strings.TrimPrefix(got.Header.Get("Authorization"), "vapid t="), ", k=")
	parts := strings.Split(signed, ".")
	if !ok || public != p.public || len(parts) != 3 {
		t.Fatalf("signed %q", got.Header.Get("Authorization"))
	}
	raw := func(s string) []byte {
		b, err := base64.RawURLEncoding.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	point, sig := raw(public), raw(parts[2])
	key, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), point)
	if err != nil || len(sig) != 64 {
		t.Fatal(err, len(sig))
	}
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if !ecdsa.Verify(key, sum[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Error("the signature is wrong")
	}
	var claims struct {
		Aud, Sub string
		Exp      int64
	}
	json.Unmarshal(raw(parts[1]), &claims)
	if left := time.Unix(claims.Exp, 0).Sub(now); string(raw(parts[0])) != `{"typ":"JWT","alg":"ES256"}` || claims.Aud != "https://web.push.apple.com" || claims.Sub != "mailto:ann@example.com" || left <= 0 || left > 24*time.Hour {
		t.Errorf("claims %+v", claims)
	}
	again, fresh, err := openPusher(dir, "ann@example.com")
	if err != nil || fresh || again.public != p.public {
		t.Error("a restart changed the key", err)
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestHomeCrash(t *testing.T) {
	s := newHomeSite(t, 5)
	f := s.paired()
	f.state()
	s.pass(homeSave)
	f.state()
	f.put("results", []byte("newest"))
	saved := f.look()
	s.pass(time.Minute)
	f.state()
	s.start(5) // without close
	v := f.look()
	if v.State == nil || v.State.Version >= f.last["state"] || v.Results == nil || v.Results.Version != saved.Results.Version {
		t.Errorf("after a crash: %+v", v)
	}
	if f.state() != http.StatusOK || f.look().State.Version != f.last["state"] {
		t.Error("the finder can't go on after a crash")
	}

	// Damaged files stop neither the start nor the others.
	g, k := s.paired(), s.paired()
	g.state()
	g.put("results", []byte("results"))
	k.state()
	k.put("results", []byte("results"))
	g.messages(aPhone, true)
	s.h.close()
	os.WriteFile(s.h.path(f.id), []byte(`{"write":"`), 0o600)
	os.WriteFile(s.h.resultsPath(k.id), []byte("abc"), 0o600)
	os.WriteFile(filepath.Join(s.dir, homesFolder, strings.Repeat("a", 32)+".json"), []byte(`{"write":"../..","push":["https://evil.example/"]}`), 0o600)
	os.WriteFile(filepath.Join(s.dir, homesFolder, "notes.json"), []byte("?"), 0o600)
	s.start(5)
	if len(s.h.all) != 2 || s.h.damaged != 2 {
		t.Errorf("%d homes, %d damaged", len(s.h.all), s.h.damaged)
	}
	if v := g.look(); v.State == nil || v.Results == nil {
		t.Errorf("a whole home lost something: %+v", v)
	}
	if v := k.look(); v.State == nil || v.Results != nil {
		t.Errorf("with damaged results: %+v", v)
	}
	if k.state() != http.StatusOK || k.sent.Results != 0 {
		t.Error("the finder isn't told that its results are gone")
	}
	if f.state() != http.StatusNotFound {
		t.Error("a damaged home answers")
	}
	if status := f.pair(s.invite()); status != http.StatusCreated || f.state() != http.StatusOK {
		t.Errorf("pairing the same home again: %d", status)
	}
	// Without its key, the devices would refuse every message.
	os.WriteFile(filepath.Join(s.dir, homesFolder, pushKeyFile), []byte("?"), 0o600)
	public := g.look().Push
	s.start(5)
	if g.look().Push == public || len(s.h.all[g.id].Push) != 0 {
		t.Error("devices are kept without their key")
	}

	// A disk that takes nothing: said once, and nothing counts that must be kept.
	dir := s.h.dir
	s.h.dir = filepath.Join(dir, "gone")
	if f.state() != http.StatusOK {
		t.Error("a full disk stops states")
	}
	if status := g.messages(aPhone, true); status != http.StatusServiceUnavailable || len(s.h.all[g.id].Push) != 0 {
		t.Errorf("messages with a full disk: %d", status)
	}
	s.at = s.at.Add(resultsGap)
	if status, _ := g.put("results", []byte("new results")); status != http.StatusServiceUnavailable {
		t.Errorf("results with a full disk: %d", status)
	}
	s.h.dir = dir
	if status, _ := g.put("results", []byte("new results")); status != http.StatusOK {
		t.Errorf("results once there is room: %d", status)
	}
}

func TestAbandonedHomes(t *testing.T) {
	s := newHomeSite(t, 5)
	f, g := s.paired(), s.paired()
	f.state()
	f.put("results", []byte("results"))
	left := filepath.Join(s.dir, homesFolder, strings.Repeat("b", 32)+".json.damaged")
	os.WriteFile(left, nil, 0o600)
	s.h.close()
	s.at = s.at.Add(homeKept + time.Hour)
	s.start(5) // after a long break of our own
	s.pass(30 * time.Minute)
	if len(s.h.all) != 2 {
		t.Fatal("deleted before they could call")
	}
	g.state()
	s.pass(time.Hour)
	if files, _ := filepath.Glob(filepath.Join(s.dir, homesFolder, f.id+"*")); len(s.h.all) != 1 || s.h.all[g.id] == nil || len(files) != 0 {
		t.Errorf("%d homes, files %v", len(s.h.all), files)
	}
	if _, err := os.Stat(left); err == nil {
		t.Error("what is left of a damaged home stays forever")
	}
}

// Many things at once, for the race detector.
func TestHomesAtOnce(t *testing.T) {
	s := newHomeSite(t, 5)
	fs := []*testFinder{s.paired(), s.paired(), s.paired()}
	var all sync.WaitGroup
	for i, f := range fs {
		all.Go(func() {
			for range 20 {
				f.state()
				f.put("results", []byte("results"))
			}
		})
		all.Go(func() {
			for n := range 20 {
				f.messages(fmt.Sprint(aPhone, n), n%3 > 0)
				s.do("GET", "/api/home", nil, "X-Home", f.id, "X-Home-Read", f.read)
			}
			if i == 0 {
				s.do("DELETE", "/api/home", nil, "X-Home", f.id, "X-Home-Delete", f.drop)
			}
		})
	}
	all.Go(func() {
		for range 50 {
			s.h.tick(s.at)
			s.h.flush()
			s.h.list(s.at)
		}
	})
	all.Wait()
	s.h.close()
	s.start(5)
	if len(s.h.all) != 2 {
		t.Errorf("%d homes after deleting one of three", len(s.h.all))
	}
}

func TestOwnersHomes(t *testing.T) {
	s := newHomeSite(t, 2)
	f := s.paired()
	f.state()
	f.messages(aPhone, true)
	pages := ownersPages(newRegistry(Limits{}), Config{Homes: s.h, SiteName: "x"}, testPassword)
	ask := func(method, path string, form url.Values, more ...string) (int, string) {
		r := httptest.NewRequest(method, path, strings.NewReader(form.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r.SetBasicAuth("", testPassword)
		for i := 0; i < len(more); i += 2 {
			r.Header.Set(more[i], more[i+1])
		}
		w := httptest.NewRecorder()
		pages.ServeHTTP(w, r)
		return w.Code, w.Body.String()
	}
	for _, r := range [][2]string{{"GET", "/homes"}, {"POST", "/homes/invite"}, {"POST", "/homes/uninvite"}, {"POST", "/homes/delete"}} {
		if status, _ := ask(r[0], r[1], nil, "Authorization", ""); status != http.StatusUnauthorized {
			t.Errorf("%s without the password: %d", r[1], status)
		}
		if status, _ := ask(r[0], r[1], nil, "Sec-Fetch-Site", "cross-site"); r[0] == "POST" && status != http.StatusForbidden {
			t.Errorf("%s from another website: %d", r[1], status)
		}
		if status, _, _ := s.do(r[0], r[1], nil); status < 400 {
			t.Errorf("%s on the public address: %d", r[1], status)
		}
	}
	_, body := ask("GET", "/homes", nil)
	if !strings.Contains(body, f.id[:4]+" "+f.id[4:8]) || !strings.Contains(body, "1 of at most 2") || strings.Contains(body, "secret-1") || strings.Contains(body, hashOf(f.read)) {
		t.Error(body)
	}
	status, body := ask("POST", "/homes/invite", nil)
	_, code, _ := strings.Cut(body, "-invite=")
	code, _, _ = strings.Cut(code, "<")
	if status != http.StatusOK || len(code) != 19 {
		t.Fatalf("%d %s", status, body)
	}
	if _, body := ask("GET", "/homes", nil); strings.Contains(body, code) || !strings.Contains(body, "1 unused invitation.") {
		t.Error("the invitation is shown again, or not counted")
	}
	if status := s.finder().pair(code); status != http.StatusCreated {
		t.Errorf("the invitation: %d", status)
	}
	if status, body := ask("POST", "/homes/invite", nil); status != http.StatusBadRequest || strings.Contains(body, "-invite=") {
		t.Errorf("one too many: %d", status)
	}
	if status, body := ask("POST", "/homes/delete", url.Values{"home": {f.id}}); status != http.StatusOK || !strings.Contains(body, "can't be undone") || len(s.h.all) != 2 {
		t.Errorf("deletes without asking: %d", status)
	}
	if status, _ := ask("POST", "/homes/delete", url.Values{"home": {f.id}, "sure": {"yes"}}); status != http.StatusSeeOther || len(s.h.all) != 1 {
		t.Errorf("deleting: %d", status)
	}
	if status, _ := ask("POST", "/homes/delete", url.Values{"home": {"../x"}, "sure": {"yes"}}); status != http.StatusNotFound {
		t.Errorf("no such home: %d", status)
	}
	s.invite()
	if ask("POST", "/homes/uninvite", nil); len(s.h.invites.now()) != 0 {
		t.Error("invitations stay")
	}
}

// Everyone with the link has its secrets, but not the finder's.
func TestLinkCannotWrite(t *testing.T) {
	s := newHomeSite(t, 5)
	f := s.paired()
	f.state()
	for _, secret := range []string{f.read, f.drop, hashOf(f.write)} {
		v := fmt.Sprint(int64(maxVersion))
		if status, _, _ := s.do("PUT", "/api/home/state", bytes.NewReader(f.sealed("state", maxVersion, padded(map[string]any{"at": 1, "open": []any{}}))), "X-Home", f.id, "X-Home-Write", secret, "X-Home-Read", f.read, "X-Home-Delete", f.drop, "X-Home-Version", v); status != http.StatusNotFound {
			t.Errorf("wrote with another secret: %d", status)
		}
	}
	if status := f.state(); status != http.StatusOK {
		t.Errorf("the finder itself: %d", status)
	}
	if status, _, _ := s.do("DELETE", "/api/home", nil, "X-Home", f.id, "X-Home-Write", f.write); status != http.StatusNotFound {
		t.Errorf("deleted with the secret for writing: %d", status)
	}
}

func TestPushTopics(t *testing.T) {
	a := &pusher{secret: []byte("a")}
	one := a.topic("home", "https://x/1")
	if len(one) != 32 || one != a.topic("home", "https://x/1") {
		t.Errorf("topic %q", one)
	}
	for what, other := range map[string]string{"device": a.topic("home", "https://x/2"), "home": a.topic("other", "https://x/1"), "site": (&pusher{secret: []byte("b")}).topic("home", "https://x/1")} {
		if one == other {
			t.Errorf("another %s has the same topic", what)
		}
	}
}
