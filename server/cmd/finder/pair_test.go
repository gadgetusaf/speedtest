package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	mrand "math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

const vectorHomeKey = "00041061050R3GG28A1C60T3GF" // from the top of server/homes.go

func TestPairVectors(t *testing.T) {
	raw, ok := readHomeKey(vectorHomeKey)
	if !ok || fmt.Sprintf("%x", raw) != "000102030405060708090a0b0c0d0e0f" || showHomeKey(raw) != vectorHomeKey {
		t.Fatalf("%v %x", ok, raw)
	}
	k, err := keysOf(raw)
	if err != nil {
		t.Fatal(err)
	}
	nonce := []byte{16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27}
	plain, _ := padded(map[string]string{"name": "Cabin"})
	for got, want := range map[string]string{
		k.id: "aff43d5e1504c65c6208b6c686c9eab6", k.drop: "3d57738b81cd8bcea8b0b3d16a927308ca44646eda78461127d16135c7077c98", k.read: "1d68b2994a69afcb8e52fd85146977c85dba64064f5a3053dde4c974ad99ba2f",
		hashOf(k.drop): "80d088700de06acea85f5144bc8894469e6f3c0df4f86a40acb88715282a6079", hashOf(k.read): "a93a9257d3be4bc7a689e5914ccaaea8e8ede62aa9362bdf664bf58010e42edf",
		fmt.Sprintf("%x", sha256.Sum256(k.sealed(nonce, "name", 7, plain))): "d7522fa67b5dfad87147243adc93efdecf444c30f12a7ab92bbc117d42d3d310",
	} {
		if got != want {
			t.Errorf("%s, not %s", got, want)
		}
	}
	for range 200 {
		key := make([]byte, 16)
		rand.Read(key)
		if back, ok := readHomeKey(showHomeKey(key)); !ok || !bytes.Equal(back, key) {
			t.Fatalf("%x comes back as %x", key, back)
		}
	}
	for _, bad := range []string{"", vectorHomeKey[1:], "8" + vectorHomeKey[1:], vectorHomeKey[1:] + "U", strings.ToLower(vectorHomeKey)} {
		if _, ok := readHomeKey(bad); ok {
			t.Errorf("%q is a key", bad)
		}
	}
}

func TestPairNames(t *testing.T) {
	for in, want := range map[string]string{" My\n\u202e  cabin ": "My cabin", "": "", "\x1b[31mred": "[31mred"} {
		if got := tidyHomeName(in); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
	if b, err := padded(map[string]string{"name": strings.Repeat("<", mostNameRunes)}); err != nil || len(b) != smallPlain {
		t.Error("the longest name doesn't fit", err)
	}
	for s, ok := range map[string]bool{
		"https://Speed.example:443/healthz?x": true, "http://192.168.1.5:8080": true, "http://127.0.0.1:1": true, "http://nas.local": true,
		"http://8.8.8.8": false, "https://a:b@speed.example": false, "ftp://x": false, "": false, "speed.example": false,
	} {
		if got, err := pairSite(s); (err == nil) != ok || ok && strings.Contains(got, "healthz") {
			t.Errorf("%s: %q %v", s, got, err)
		}
	}
	now := time.Now()
	for s, want := range map[string]time.Duration{"": 0, "x": 0, "-5": 0, "0": time.Second, "300": 5 * time.Minute, "999999": askRarely, "99999999999999999999999": askRarely, now.Add(10 * time.Minute).UTC().Format(http.TimeFormat): 10 * time.Minute, now.Add(-time.Hour).UTC().Format(http.TimeFormat): time.Second} {
		if got := retryAfter(s, now); (got - want).Abs() > time.Second {
			t.Errorf("Retry-After %q: %v", s, got)
		}
	}
}

// sealedSite answers as server/homes.go says, unless a test answers instead. It has no network,
// so that a day passes at once.
type sealedSite struct {
	mu     sync.Mutex
	have   map[string]int64
	bodies map[string][]byte
	asked  []string // with the minute since the start
	begun  time.Time
	answer func(r *http.Request, body []byte) *http.Response // nil: as usual
	fail   error
	gone   bool
}

func siteReply(status int, body string, head ...string) *http.Response {
	h := http.Header{}
	for i := 0; i+1 < len(head); i += 2 {
		h.Set(head[i], head[i+1])
	}
	return &http.Response{StatusCode: status, Header: h, Body: io.NopCloser(strings.NewReader(body))}
}

func (f *sealedSite) RoundTrip(r *http.Request) (*http.Response, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	body, _ := io.ReadAll(r.Body)
	kind := strings.TrimPrefix(r.URL.Path, "/api/home/")
	f.asked = append(f.asked, fmt.Sprintf("%.0f %s", time.Since(f.begun).Minutes(), kind))
	if f.fail != nil {
		return nil, f.fail
	}
	if f.answer != nil {
		if res := f.answer(r, body); res != nil {
			return res, nil
		}
	}
	if f.gone {
		return siteReply(404, "no such home"), nil
	}
	var v int64
	fmt.Sscan(r.Header.Get("X-Home-Version"), &v)
	if v <= f.have[kind] {
		return siteReply(409, fmt.Sprintf(`{"version":%d}`, f.have[kind])), nil
	}
	f.have[kind], f.bodies[kind] = v, body
	return siteReply(200, fmt.Sprintf(`{"now":%d,"state":%d,"results":%d,"name":%d}`, time.Now().UnixMilli(), f.have["state"], f.have["results"], f.have["name"])), nil
}

func (f *sealedSite) count(kind string) (n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, a := range f.asked {
		if strings.HasSuffix(a, " "+kind) {
			n++
		}
	}
	return n
}

func openSealed(t *testing.T, k homeKeys, kind string, version int64, b []byte) []byte {
	t.Helper()
	if len(b) < 12 {
		t.Fatalf("no %s", kind)
	}
	plain, err := k.seal.Open(nil, b[:12], b[12:], fmt.Appendf(nil, "speedtest home 1 %s %s %d", k.id, kind, version))
	if err != nil {
		t.Fatalf("%s %d doesn't open: %v", kind, version, err)
	}
	return plain
}

func (f *sealedSite) read(t *testing.T, k homeKeys, kind string, into any) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	b := openSealed(t, k, kind, f.have[kind], f.bodies[kind])
	if kind == "results" {
		z, err := gzip.NewReader(bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		b, _ = io.ReadAll(z)
	}
	if err := json.Unmarshal(b, into); err != nil {
		t.Fatal(err)
	}
}

type pairWorld struct {
	t    *testing.T
	dir  string
	site *sealedSite
	c    pairing
	k    homeKeys
	p    *pairSender
	b    *beside
	mu   sync.Mutex
	said []string
	all  results
	off  time.Duration // of the computer's clock
	stop func()
}

func newPairWorld(t *testing.T) *pairWorld {
	raw, _ := readHomeKey(vectorHomeKey)
	k, _ := keysOf(raw)
	k.write = strings.Repeat("5e", 32)
	w := &pairWorld{t: t, dir: t.TempDir(), k: k, c: pairing{Site: "https://speed.example", Key: vectorHomeKey, Name: "Cabin", Write: k.write}, site: &sealedSite{have: map[string]int64{}, bodies: map[string][]byte{}, begun: time.Now()}}
	if err := w.c.save(w.dir); err != nil {
		t.Fatal(err)
	}
	w.all = results{App: "speedtest-finder", Version: 1, ID: "X", Hours: []hour{{At: at(w.now().Truncate(time.Hour).Add(-time.Hour)), Rounds: 1800, Watched: 3.6e6}}}
	return w
}

func (w *pairWorld) now() time.Time { return time.Now().Round(0).Add(w.off) }

func (w *pairWorld) start() {
	w.b = &beside{}
	w.b.online.set(time.Now().Add(-24*time.Hour), true, netip.Addr{})
	p := newPairSender(w.dir, "https://watched.example/healthz", w.b, func(f string, a ...any) {
		w.mu.Lock()
		defer w.mu.Unlock()
		w.said = append(w.said, fmt.Sprintf(f, a...))
	}, func() float64 { return 0.5 })
	p.now, p.client = w.now, func(string) *http.Client {
		return &http.Client{Transport: w.site, CheckRedirect: pairClient("https://x").CheckRedirect}
	}
	p.load = func(now time.Time) (results, error) {
		w.mu.Lock()
		defer w.mu.Unlock()
		r := w.all
		r.Hours, r.Outages, r.Made = slices.Clone(r.Hours), slices.Clone(r.Outages), at(now)
		return r, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	var done sync.WaitGroup
	done.Go(func() { p.run(ctx) })
	w.p, w.stop = p, func() { cancel(); done.Wait() }
}

func (w *pairWorld) pass(d time.Duration) {
	w.site.mu.Lock() // so that the sender sees what the test changed
	w.site.mu.Unlock()
	const step = 10 * time.Second // the finder looks often enough to know that the internet works
	for ; d > 0; d -= step {
		time.Sleep(min(d, step))
		synctest.Wait()
		w.b.online.set(clock(), true, netip.Addr{})
	}
}

func (w *pairWorld) addHour() {
	w.mu.Lock()
	w.all.Hours = append(w.all.Hours, hour{At: w.all.Hours[len(w.all.Hours)-1].At + 3_600_000, Rounds: 1800, Watched: 3.6e6})
	w.mu.Unlock()
	w.p.more(false)
}

func (w *pairWorld) log() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return strings.Join(w.said, "\n")
}

// secrets are what may be seen nowhere but in the link.
func (w *pairWorld) secrets() []string {
	return []string{w.c.Key, showHomeKey([]byte("0123456789abcdef")), w.k.id, w.k.write, w.k.read, hashOf(w.k.write), w.k.drop, "#home="}
}

func TestPairSending(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newPairWorld(t)
		w.start()
		w.pass(time.Minute)
		var s homeState
		var r results
		var n struct{ Name string }
		w.site.read(t, w.k, "state", &s)
		w.site.read(t, w.k, "results", &r)
		w.site.read(t, w.k, "name", &n)
		if len(r.Hours) != 1 || n.Name != "Cabin" || s.Results != w.site.have["results"] || s.Made != r.Made || s.Open == nil {
			t.Errorf("%+v %+v %+v", s, r, n)
		}
		if len(w.site.bodies["state"]) != smallPlain+sealExtra {
			t.Error("the state's size tells something")
		}
		w.pass(59 * time.Minute)
		if a, b, c := w.site.count("state"), w.site.count("results"), w.site.count("name"); a < 58 || a > 64 || b != 1 || c != 1 {
			t.Errorf("in an hour: %d states, %d results, %d names", a, b, c)
		}
		for range 24 {
			w.addHour()
			w.pass(time.Hour)
		}
		if n := w.site.count("results"); n != 25 {
			t.Errorf("%d results in a day", n)
		}

		// An outage: nothing gets out, and what happened goes at once when it is over.
		o := outage{Start: at(w.now()), Fault: onLine}
		pairJournal{&notes{}, w.p}.now(hour{}, &o)
		w.site.fail = errors.New("no route")
		w.pass(30 * time.Minute)
		if strings.Contains(w.log(), "Couldn't") && w.b.online.calm(clock(), time.Hour) == false {
			t.Error("an outage is news about the site")
		}
		w.site.fail = nil
		o.End = at(w.now())
		w.mu.Lock()
		w.all.Outages = append(w.all.Outages, o)
		w.mu.Unlock()
		w.site.asked = nil
		pairJournal{&notes{}, w.p}.outage(o)
		synctest.Wait()
		if got := strings.Join(w.site.asked, ","); strings.Count(got, "state") != 2 || strings.Count(got, "results") != 1 {
			t.Errorf("right after an outage: %s", got)
		}
		r = results{}
		w.site.read(t, w.k, "results", &r)
		w.site.read(t, w.k, "state", &s)
		if len(r.Outages) != 1 || len(s.Open) != 0 || s.Results != w.site.have["results"] {
			t.Errorf("after an outage: %+v %+v", r.Outages, s)
		}

		// Another right away has to wait, as results are big.
		w.site.asked = nil
		o.Start++
		w.mu.Lock()
		w.all.Outages = append(w.all.Outages, o)
		w.mu.Unlock()
		pairJournal{&notes{}, w.p}.outage(o)
		w.pass(9 * time.Minute)
		if n := w.site.count("results"); n != 0 {
			t.Error("results twice in 10 minutes")
		}
		w.pass(3 * time.Minute)
		if n := w.site.count("results"); n != 1 {
			t.Errorf("%d results after the wait", n)
		}
		w.stop()

		// A restart sends nothing twice.
		w.site.asked = nil
		w.start()
		w.pass(30 * time.Minute)
		if w.site.count("results") != 0 || w.site.count("name") != 0 || w.site.count("state") < 28 {
			t.Errorf("after a restart: %v", w.site.asked)
		}
		w.stop()
		b, _ := os.ReadFile(filepath.Join(w.dir, pairStateName))
		for _, s := range w.secrets()[:2] {
			if strings.Contains(w.log(), s) || bytes.Contains(b, []byte(s)) {
				t.Errorf("the key is in the log or the state")
			}
		}
		for _, s := range w.secrets() {
			if strings.Contains(w.log()+pairLine(w.dir, w.now()), s) {
				t.Errorf("%q is in the log or the report", s)
			}
		}
	})
}

func TestPairStateHasOpenOutages(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newPairWorld(t)
		o := outage{Start: at(w.now()) - 1000, End: at(w.now()), Fault: lookups}
		w.all.Outages = []outage{o}
		w.start()
		j := pairJournal{&notes{}, w.p}
		j.now(hour{}, nil, &o)
		w.pass(3 * time.Minute)
		var s homeState
		var r results
		w.site.read(t, w.k, "state", &s)
		w.site.read(t, w.k, "results", &r)
		if len(s.Open) != 1 || s.Open[0] != (openOutage{Start: o.Start, Fault: lookups}) || len(r.Outages) != 0 {
			t.Errorf("%+v %+v", s, r.Outages)
		}
		w.stop()
	})
}

func TestPairLosses(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newPairWorld(t)
		w.start()
		w.pass(30 * time.Minute)
		// The site lost the results and the name, once.
		w.site.have["results"], w.site.have["name"] = 0, 0
		w.pass(13 * time.Minute)
		if w.site.count("results") != 2 || w.site.count("name") != 2 {
			t.Errorf("lost ones aren't sent again: %v", w.site.asked)
		}
		// A site that always says so gets them ever more rarely.
		w.site.asked = nil
		w.site.answer = func(r *http.Request, _ []byte) *http.Response {
			return siteReply(200, `{"now":1,"state":1,"results":0,"name":0}`)
		}
		w.pass(24 * time.Hour)
		if n := w.site.count("results"); n < 5 || n > 35 {
			t.Errorf("a forgetful site gets the results %d times a day", n)
		}
		w.stop()
	})
}

func TestPairClockSetBack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newPairWorld(t)
		w.start()
		w.pass(5 * time.Minute)
		w.stop()
		os.Remove(filepath.Join(w.dir, pairStateName)) // and what was sent is forgotten
		w.off = -48 * time.Hour
		before := w.site.have["state"]
		w.start()
		w.pass(15 * time.Minute)
		w.addHour()
		w.pass(15 * time.Minute)
		if w.site.have["state"] < before+20 || w.p.s.Trouble != "" {
			t.Errorf("states %d, then %d: %s", before, w.site.have["state"], w.p.s.Trouble)
		}
		var r results
		if w.site.read(t, w.k, "results", &r); len(r.Hours) != 2 {
			t.Errorf("%d hours", len(r.Hours))
		}
		w.stop()
	})
}

func TestPairRefusals(t *testing.T) {
	big := `{"version":` + strings.Repeat("9", 100_000)
	for _, c := range []struct {
		name        string
		answer      func() *http.Response
		fail        error
		least, most int // states in a day
		says        string
	}{
		{"404 for ever", func() *http.Response { return siteReply(404, "no such home\n") }, nil, 27, 32, "doesn't know this home"},
		{"405 for ever, as without My homes", func() *http.Response { return siteReply(405, "Method Not Allowed\n") }, nil, 27, 32, "doesn't know this home"},
		{"a proxy's 404", func() *http.Response { return siteReply(404, "<html>s3cret") }, nil, 250, 330, "error (404)"},
		{"blocked", func() *http.Response { return siteReply(403, "") }, nil, 27, 32, "blocked"},
		{"429 with a wait", func() *http.Response { return siteReply(429, "", "Retry-After", "1800") }, nil, 45, 50, "asked too often"},
		{"429 with a huge wait", func() *http.Response { return siteReply(429, "", "Retry-After", "99999999999999999999") }, nil, 23, 26, "asked too often"},
		{"503 without", func() *http.Response { return siteReply(503, "") }, nil, 250, 330, "error (503)"},
		{"redirects", func() *http.Response { return siteReply(307, "", "Location", "https://evil.example/s3cret") }, nil, 250, 330, "another address"},
		{"a page for everything", func() *http.Response { return siteReply(200, "<html>s3cret") }, nil, 250, 330, "makes no sense"},
		{"huge", func() *http.Response { return siteReply(200, big) }, nil, 250, 330, "makes no sense"},
		{"negative versions", func() *http.Response { return siteReply(200, `{"now":1,"state":1,"results":-5,"name":1}`) }, nil, 250, 330, "makes no sense"},
		{"409 with nonsense", func() *http.Response { return siteReply(409, big) }, nil, 250, 330, "makes no sense"},
		{"409 with an older one", func() *http.Response { return siteReply(409, `{"version":3}`) }, nil, 250, 330, "makes no sense"},
		{"409 with the highest", func() *http.Response { return siteReply(409, `{"version":9007199254740991}`) }, nil, 250, 330, "makes no sense"},
		{"away", nil, errors.New("dial https://speed.example s3cret"), 1200, 1600, "couldn't connect"},
	} {
		t.Run(c.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				w := newPairWorld(t)
				if w.site.fail = c.fail; c.answer != nil {
					w.site.answer = func(*http.Request, []byte) *http.Response { return c.answer() }
				}
				w.start()
				w.pass(24 * time.Hour)
				if n := w.site.count("state"); n < c.least || n > c.most {
					t.Errorf("%d tries in a day", n)
				}
				if n := len(w.said); n != 2 || !strings.Contains(w.log(), c.says) {
					t.Errorf("said %d lines: %s", n, w.log())
				}
				if line := pairLine(w.dir, w.now()); !strings.Contains(line, "hasn't heard from it yet. Now nothing gets through") || strings.Contains(line+w.log(), "s3cret") {
					t.Error(line)
				}
				// It works again: at most an hour later all is as before.
				w.site.answer, w.site.fail = nil, nil
				w.pass(62 * time.Minute)
				if w.site.have["results"] == 0 || !strings.HasSuffix(w.log(), "https://speed.example hears from this home again.") || strings.Contains(pairLine(w.dir, w.now()), "Now nothing") {
					t.Errorf("doesn't recover: %s\n%s", w.log(), pairLine(w.dir, w.now()))
				}
				w.stop()
			})
		})
	}
}

// Results that fail don't stop the states, and are tried ever more rarely.
func TestPairResultsRefused(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newPairWorld(t)
		w.site.answer = func(r *http.Request, _ []byte) *http.Response {
			if strings.HasSuffix(r.URL.Path, "results") {
				return siteReply(413, "")
			}
			return nil
		}
		w.start()
		w.pass(24 * time.Hour)
		if a, b := w.site.count("state"), w.site.count("results"); a < 1300 || b < 20 || b > 40 {
			t.Errorf("%d states, %d results", a, b)
		}
		// While the speed is tested, they wait.
		w.site.answer = nil
		w.b.turn.Lock()
		w.pass(3 * time.Hour)
		if w.site.have["results"] != 0 {
			t.Error("sent in the middle of a test")
		}
		w.b.turn.Unlock()
		w.pass(3 * time.Minute)
		if w.site.have["results"] == 0 {
			t.Error("not sent after the test")
		}
		if !w.b.ours.during(clock().Add(-3*time.Minute), clock()) {
			t.Error("the watcher isn't told that the line is used")
		}
		// Also while it is sent once more, after a higher version was there.
		var marked []bool
		w.site.have["results"] = w.now().Add(time.Hour).UnixMilli()
		w.site.answer = func(r *http.Request, _ []byte) *http.Response {
			if strings.HasSuffix(r.URL.Path, "results") {
				w.b.ours.mu.Lock()
				marked = append(marked, w.b.ours.stop != nil)
				w.b.ours.mu.Unlock()
			}
			return nil
		}
		w.addHour()
		w.pass(15 * time.Minute)
		if !slices.Equal(marked, []bool{true, true}) || w.b.ours.during(clock(), clock()) {
			t.Errorf("uploads that the watcher knows of: %v", marked)
		}
		w.stop()
	})
}

func TestPairAndUnpairWhileRunning(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newPairWorld(t)
		os.Remove(filepath.Join(w.dir, pairName))
		w.start()
		w.pass(5 * time.Minute)
		if len(w.site.asked) != 0 || loadPairState(w.dir).Watched != "https://watched.example" {
			t.Error("asks, or doesn't tell its site")
		}
		half := w.c
		half.Invite = "ABCD"
		half.save(w.dir)
		w.pass(5 * time.Minute)
		if len(w.site.asked) != 0 {
			t.Error("sends before the site said yes")
		}
		w.c.save(w.dir)
		w.pass(time.Minute)
		if w.site.have["state"] == 0 {
			t.Error("not within a minute")
		}
		w.c.Name = "Boat"
		w.c.save(w.dir)
		w.pass(12 * time.Minute)
		var n struct{ Name string }
		if w.site.read(t, w.k, "name", &n); n.Name != "Boat" {
			t.Error(n.Name)
		}
		// Unpaired: the site says 404 before the file is gone from here.
		w.site.gone = true
		os.Remove(filepath.Join(w.dir, pairName))
		w.pass(time.Minute)
		w.site.asked = nil
		w.pass(time.Hour)
		if s := loadPairState(w.dir); len(w.site.asked) != 0 || s != (pairState{Watched: "https://watched.example"}) || strings.Contains(w.log(), "doesn't know") {
			t.Errorf("after unpairing: %v %+v %s", w.site.asked, s, w.log())
		}
		os.WriteFile(filepath.Join(w.dir, pairName), []byte(`{"key":"s3cret`), 0o600)
		w.pass(10 * time.Minute)
		if strings.Count(w.log(), "Can't read") != 1 || strings.Contains(w.log(), "s3cret") {
			t.Error(w.log())
		}
		w.stop()
	})
}

func TestPack(t *testing.T) {
	random := mrand.New(mrand.NewPCG(1, 2))
	r := results{App: "speedtest-finder", Version: 1, ID: "X"}
	full := func(days int) results {
		r := r
		for i := range 24 * days {
			f := func(m float64) float64 { return math.Round(random.Float64()*m*100) / 100 }
			n := func(m int) int { return random.IntN(m) }
			r.Hours = append(r.Hours, hour{At: ms(1.7e12 + float64(i)*3.6e6), Watched: 3.6e6, Rounds: 1790 + n(10), Lost: n(9), Router: 1790 + n(10), Provider: 1790 + n(10), RouterPing: f(5), InternetPing: f(30), ProviderPing: f(20),
				Steps: tally{{1800, n(9), n(99)}, {1800, n(9), n(99)}, {1800, n(9), n(99)}}, Use: use{3600, f(999), f(99), 3600, f(999), f(99), f(9), f(9)}})
		}
		return r
	}
	usual := full(90)
	b, from, err := pack(&usual)
	if err != nil || from != 0 || len(b) > 200_000 {
		t.Errorf("90 days: %d bytes from %v, %v", len(b), from, err)
	}
	t.Logf("90 days are %d KB", len(b)/1000)
	many := full(900)
	last := many.Hours[len(many.Hours)-1].At
	many.Outages = []outage{{Start: 1, End: 2}, {Start: last, End: last + 5}}
	b, from, err = pack(&many)
	if err != nil || len(b)+sealExtra > mostSealed || len(b) < mostSealed/3 || from != many.Hours[0].At || many.Hours[len(many.Hours)-1].At != last || len(many.Outages) != 1 {
		t.Errorf("900 days: %d bytes, %d hours, %d outages, %v", len(b), len(many.Hours), len(many.Outages), err)
	}
	odd := full(1)
	odd.Hours = odd.Hours[:1]
	for i := range 200_000 {
		odd.Outages = append(odd.Outages, outage{Start: ms(i), End: ms(random.IntN(1e12)), Fault: onLine})
	}
	if b, _, err = pack(&odd); err != nil || len(b)+sealExtra > mostSealed || len(odd.Hours) != 1 || len(odd.Outages) == 0 {
		t.Errorf("too many outages: %d bytes, %v", len(b), err)
	}
	now := time.UnixMilli(7_300_000)
	r.Hours = []hour{{At: 0}, {At: 3_600_000}, {At: 7_200_000}, {At: 36_000_000}}
	if left := r.finished(now, nil); left != 10_800_000 || len(r.Hours) != 3 {
		t.Errorf("the hour under way: %v %v", left, r.Hours)
	}
}

func pairAs(w *pairWorld, c pairCommand) (pairCommand, *bytes.Buffer) {
	var out bytes.Buffer
	c.dir, c.out = w.dir, &out
	return c, &out
}

func TestPairCommands(t *testing.T) {
	w := newPairWorld(t)
	os.Remove(filepath.Join(w.dir, pairName))
	ctx := context.Background()
	var status = 201
	var body string
	hashes := map[string]int{}
	lose := false
	site, all := pretend(t, func(rw http.ResponseWriter, r *http.Request) {
		if r.Method == "POST" && r.Header.Get("X-Home-Write") != "" {
			t.Error("the secret itself is sent when pairing")
		}
		if r.Method == "POST" {
			hashes[r.Header.Get("X-Home")]++
		}
		if lose {
			panic(http.ErrAbortHandler)
		}
		if r.URL.Path == "/api/home/alive" && body == "" {
			io.WriteString(rw, `{"now":5}`)
			return
		}
		if status >= 300 && status < 400 {
			rw.Header().Set("Location", "https://evil.example/s3cret")
		}
		rw.WriteHeader(status)
		io.WriteString(rw, body)
	})
	run := func(c pairCommand) (string, error) {
		c, out := pairAs(w, c)
		err := c.pair(ctx)
		if err != nil && strings.Contains(err.Error()+out.String(), "s3cret") {
			t.Error("repeats a secret or what the site wrote: ", err)
		}
		return out.String(), err
	}
	fails := func(c pairCommand, want string, kept bool) {
		t.Helper()
		_, err := run(c)
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%+v: %v, not %q", c, err, want)
		}
		if _, err := os.Stat(filepath.Join(w.dir, pairName)); (err == nil) != kept {
			t.Errorf("%q: the key is kept: %v", want, err == nil)
		}
	}
	good := pairCommand{site: site.URL + "/healthz", invite: "s3cret-invite", name: " My  cabin"}
	fails(pairCommand{}, "needs the site", false)
	fails(pairCommand{site: site.URL}, "needs -invite", false)
	fails(pairCommand{site: "http://8.8.8.8", invite: "x"}, "https://", false)
	fails(pairCommand{site: site.URL, invite: "x", name: strings.Repeat("x", 41)}, "-name", false)
	if len(*all) != 0 {
		t.Error("something was sent")
	}
	for _, c := range []struct {
		status     int
		body, want string
		kept       bool
	}{
		{403, `{"reason":"invite"}`, "doesn't accept the invitation", false}, {503, `{"reason":"full"}`, "no room", false}, {404, "s3cret", "doesn't offer", false}, {405, "", "doesn't offer", false},
		{403, "", "blocked", false}, {302, "", "another address", false}, {200, "<html>s3cret", "doesn't offer", false}, {409, "", "error (409)", false},
	} {
		status, body = c.status, c.body
		fails(good, c.want, c.kept)
	}

	// The answer gets lost, twice. The same key asks again, with the same invitation.
	clear(hashes)
	lose = true
	fails(good, "The invitation isn't lost", true)
	fails(pairCommand{}, "The invitation isn't lost", true)
	if line := pairLine(w.dir, time.Now()); !strings.Contains(line, "isn't finished") {
		t.Error(line)
	}
	lose, status, body = false, 404, "x"
	fails(pairCommand{}, "doesn't offer", true) // it may be there from before
	status, body = 200, ""
	out, err := run(pairCommand{})
	p, _ := loadPairing(w.dir)
	if err != nil || len(hashes) != 1 || p.Invite != "" || p.Name != "My cabin" || p.Site != site.URL || !strings.Contains(out, p.Site+"/#home="+p.Key) || !strings.Contains(out, "can also delete it") || !strings.Contains(out, "█") && !strings.Contains(out, "▀") {
		t.Errorf("%v %v %+v\n%s", err, hashes, p, out)
	}
	if info, _ := os.Stat(filepath.Join(w.dir, pairName)); runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Error(info.Mode())
	}
	// Paired: it only shows the link, and takes a new name.
	n := len(*all)
	if out, err := run(pairCommand{site: strings.ToUpper(site.URL[:8]) + site.URL[8:], invite: "another", name: "Boat"}); err != nil || !strings.Contains(out, "wasn't used") || !strings.Contains(out, p.Key) || !strings.Contains(out, `"Boat"`) {
		t.Error(out, err)
	}
	fails(pairCommand{site: "https://other.example", invite: "x"}, "finder unpair", true)
	if len(*all) != n+1 || (*all)[n].path != "/api/home/alive" {
		t.Error("with an invitation it asks once if the home is still there, and only then")
	}

	unpair := func(force bool) (string, error) {
		c, out := pairAs(w, pairCommand{})
		err := c.unpair(ctx, force)
		if err != nil && strings.Contains(err.Error(), p.Key) {
			t.Error("the key is in an error")
		}
		return out.String(), err
	}
	for _, s := range []int{404, 503, 302, 200} {
		status = s
		if _, err := unpair(false); err == nil || !strings.Contains(err.Error(), "-force") {
			t.Errorf("%d: %v", s, err)
		}
	}
	lose = true
	if _, err := unpair(false); err == nil {
		t.Error("unpaired without an answer")
	}
	lose, status = false, 204
	if out, err := unpair(false); err != nil || !strings.Contains(out, "has deleted this home") {
		t.Error(out, err)
	}
	if out, err := unpair(false); err != nil || !strings.Contains(out, "isn't paired") {
		t.Error(out, err)
	}
	// Without -site, the one that the running finder watches. -force asks nobody.
	pairState{Watched: site.URL}.save(w.dir)
	status = 201
	if _, err := run(pairCommand{invite: "x"}); err != nil {
		t.Error(err)
	}
	n = len(*all)
	if out, err := unpair(true); err != nil || len(*all) != n || !strings.Contains(out, "wasn't told") {
		t.Error(out, err)
	}
	os.WriteFile(filepath.Join(w.dir, pairName), []byte(`{"key":"s3cret`), 0o600)
	fails(good, "is damaged", true)
	if _, err := unpair(false); err == nil || strings.Contains(err.Error(), "s3cret") {
		t.Error(err)
	}
	if _, err := unpair(true); err != nil {
		t.Error(err)
	}
}

// A site that is slow or never ends must not hold anything up.
func TestPairSlowSite(t *testing.T) {
	stop := make(chan struct{})
	site, _ := pretend(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow" {
			<-stop
			return
		}
		for r.Context().Err() == nil {
			w.Write(make([]byte, 64<<10))
		}
	})
	defer close(stop)
	c := pairClient(site.URL)
	defer c.CloseIdleConnections()
	begun := time.Now()
	_, err := askSite(t.Context(), c, site.URL, siteAsk{method: "GET", path: "/slow", wait: 200 * time.Millisecond}, nil)
	var lost noConnection
	if !errors.As(err, &lost) || !lost.sent || !strings.Contains(err.Error(), "didn't answer in time") {
		t.Error(err)
	}
	var v versions
	if _, err = askSite(t.Context(), c, site.URL, siteAsk{method: "GET", path: "/endless", wait: 5 * time.Second}, &v); err == nil {
		t.Error("took an endless answer")
	}
	if time.Since(begun) > 4*time.Second {
		t.Error("waited for all of it")
	}
}

// The whole way with the real server: built from this source, on this computer only.
func TestPairWithTheRealSite(t *testing.T) {
	tool, err := exec.LookPath("go")
	if err != nil {
		t.Skip("no go to build the site with")
	}
	if _, err := os.Stat("../../static/index.html"); err != nil {
		t.Skip("the page isn't built")
	}
	dir := t.TempDir()
	program := filepath.Join(dir, "site.exe")
	build := exec.Command(tool, "build", "-o", program, ".")
	build.Dir = "../.."
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	free := func() string {
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
		return ln.Addr().String()
	}
	public, private := free(), free()
	var log bytes.Buffer
	begin := func() (stop func()) {
		c := exec.Command(program, "-addr="+public, "-metrics-addr="+private, "-data-dir="+filepath.Join(dir, "data"), "-homes=2")
		c.Env = append(os.Environ(), "ADMIN_PASSWORD=finder tests only")
		c.Stderr = &log
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		for range 200 {
			if res, err := http.Get("http://" + public + "/healthz"); err == nil {
				res.Body.Close()
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		return sync.OnceFunc(func() {
			if c.Process.Signal(os.Interrupt) != nil {
				c.Process.Kill()
			}
			late := time.AfterFunc(10*time.Second, func() { c.Process.Kill() })
			c.Wait()
			late.Stop()
		})
	}
	stop := begin()
	defer func() { stop() }()

	req, _ := http.NewRequest("POST", "http://"+private+"/homes/invite", nil)
	req.SetBasicAuth("", "finder tests only")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	page, _ := io.ReadAll(res.Body)
	res.Body.Close()
	code := regexp.MustCompile(`-invite=([0-9A-Z-]{19})<`).FindSubmatch(page)
	if code == nil {
		t.Fatalf("no invitation: %s", page)
	}

	folder := filepath.Join(dir, "finder")
	var out bytes.Buffer
	pair := pairCommand{dir: folder, site: "http://" + public + "/healthz", invite: string(code[1]), name: "Cabin", out: &out}
	if err := pair.pair(t.Context()); err != nil {
		t.Fatal(err)
	}
	c, err := loadPairing(folder)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "http://"+public+"/#home="+c.Key) {
		t.Error(out.String())
	}
	// As if the last answer got lost: the used invitation still works for this key.
	c.Invite = string(code[1])
	c.save(folder)
	if err := (pairCommand{dir: folder, out: io.Discard}).pair(t.Context()); err != nil {
		t.Errorf("again with the same key: %v", err)
	}

	k, _ := c.keys()
	// view is what a browser with the link sees.
	type part struct {
		Version int64
		Data    string
	}
	type seen struct {
		Heard, Made int64
		Silent      *bool
		State, Name *part
		Results     *struct{ Version, Size int64 }
	}
	get := func(path string) *http.Response {
		req, _ := http.NewRequest("GET", "http://"+public+"/api/home"+path, nil)
		req.Header.Set("X-Home", k.id)
		req.Header.Set("X-Home-Read", k.read)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	view := func() (v seen, s homeState, name string, r results) {
		t.Helper()
		res := get("")
		defer res.Body.Close()
		if err := json.NewDecoder(res.Body).Decode(&v); res.StatusCode != 200 || err != nil || v.State == nil || v.Name == nil || v.Results == nil {
			t.Fatalf("%d %v %+v", res.StatusCode, err, v)
		}
		data := func(p *part) []byte { b, _ := base64.StdEncoding.DecodeString(p.Data); return b }
		json.Unmarshal(openSealed(t, k, "state", v.State.Version, data(v.State)), &s)
		var n struct{ Name string }
		json.Unmarshal(openSealed(t, k, "name", v.Name.Version, data(v.Name)), &n)
		all := get("/results")
		defer all.Body.Close()
		b, _ := io.ReadAll(all.Body)
		z, err := gzip.NewReader(bytes.NewReader(openSealed(t, k, "results", v.Results.Version, b)))
		if err != nil {
			t.Fatal(err)
		}
		json.NewDecoder(z).Decode(&r)
		return v, s, n.Name, r
	}

	st, unlock, err := openStore(folder, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	b := &beside{}
	p := newPairSender(folder, "", b, func(string, ...any) {}, func() float64 { return 0 })
	j := pairJournal{st, p}
	old := at(clock().Truncate(time.Hour).Add(-2 * time.Hour))
	j.hour(hour{At: old, Watched: 3.6e6, Rounds: 1800})
	j.hour(hour{At: at(clock().Truncate(time.Hour)), Watched: 1000, Rounds: 1})
	j.outage(outage{Start: old + 1000, End: old + 9000, Fault: onLine})
	going := outage{Start: at(clock()) - 5000, End: at(clock()), Fault: siteDown}
	j.now(hour{At: at(clock().Truncate(time.Hour)), Watched: 2000, Rounds: 2}, &going)
	p.tick(t.Context())
	v, s, name, r := view()
	if name != "Cabin" || len(s.Open) != 1 || s.Open[0].Fault != siteDown || s.Results != v.Results.Version || len(r.Hours) != 1 || r.Hours[0].At != old || len(r.Outages) != 1 || r.ID == "" {
		t.Errorf("a browser sees %+v %+v %q %+v", v, s, name, r)
	}

	// The site restarts, and the finder as well.
	stop()
	p.nextState = time.Time{}
	p.tick(t.Context())
	if p.s.Trouble == "" {
		t.Error("nobody was there")
	}
	stop = begin()
	p = newPairSender(folder, "", b, func(string, ...any) {}, func() float64 { return 0 })
	p.tick(t.Context()) // finds the pairing
	p.tick(t.Context())
	if v2, _, _, r2 := view(); v2.State.Version <= v.State.Version || len(r2.Hours) != 1 || len(r2.Outages) != 2 {
		// The outage that was open when the finder stopped is over for it, so it is a result now.
		t.Errorf("after a restart: state %d, then %d, results %d, then %d: %+v", v.State.Version, v2.State.Version, v.Results.Version, v2.Results.Version, r2)
	}
	if line := pairLine(folder, clock()); !strings.Contains(line, "last heard from it at") {
		t.Error(line)
	}

	out.Reset()
	if err := (pairCommand{dir: folder, out: &out}).unpair(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	if res := get(""); res.StatusCode != 404 {
		t.Errorf("after unpairing: %d", res.StatusCode)
	} else {
		res.Body.Close()
	}
	stop()
	for _, secret := range []string{c.Key, k.id, k.write, k.read, k.drop, string(code[1])} {
		if strings.Contains(log.String(), secret) {
			t.Error("the site's log has a secret")
		}
	}
}

// The site adds the home and is gone right after.
func TestPairSiteGoesAway(t *testing.T) {
	w := newPairWorld(t)
	os.Remove(filepath.Join(w.dir, pairName))
	var listener net.Listener
	site, _ := pretend(t, func(rw http.ResponseWriter, r *http.Request) {
		listener.Close()
		rw.Header().Set("Connection", "close")
		rw.WriteHeader(http.StatusCreated)
	})
	listener = site.Listener
	c, _ := pairAs(w, pairCommand{site: site.URL, invite: "x"})
	if err := c.pair(t.Context()); err == nil || !strings.Contains(err.Error(), "The invitation isn't lost") {
		t.Error(err)
	}
	if p, err := loadPairing(w.dir); err != nil || p.Invite != "x" {
		t.Error("the key is gone, and with it the invitation: ", err)
	}
}

// A proxy may say 404 while the site behind it restarts.
func TestPairStray404(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newPairWorld(t)
		w.start()
		defer w.stop()
		w.pass(5 * time.Minute)
		w.site.gone = true
		w.pass(70 * time.Second)
		w.site.gone = false
		before := w.site.count("state")
		w.pass(10 * time.Minute)
		if n := w.site.count("state") - before; n < 8 {
			t.Errorf("%d states in the 10 minutes after a 404", n)
		}
		if strings.Contains(w.log(), "doesn't know") {
			t.Errorf("said: %s", w.log())
		}
	})
}

func TestUnpairLeavesNoKey(t *testing.T) {
	dir := t.TempDir()
	c := pairing{Site: "https://speed.example", Key: vectorHomeKey, Write: strings.Repeat("5e", 32)}
	if err := c.save(dir); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(filepath.Join(dir, pairName))
	os.WriteFile(filepath.Join(dir, pairName+".new"), b, 0o600) // a crash in the middle of saving
	if err := (pairCommand{dir: dir, out: io.Discard}).unpair(t.Context(), true); err != nil {
		t.Fatal(err)
	}
	if files, _ := os.ReadDir(dir); len(files) != 0 {
		t.Errorf("left: %v", files)
	}
}

// Someone with the link deleted the home on the site, and its owner sends a new invitation.
func TestPairAgainAfterTheHomeWasDeleted(t *testing.T) {
	dir := t.TempDir()
	gone, register := "no such home\n", 201
	var registered []string
	site, all := pretend(t, func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("X-Home")
		switch {
		case r.Method == "POST":
			w.WriteHeader(register)
			if register == 201 {
				registered = append(registered, id)
			} else {
				io.WriteString(w, `{"reason":"invite"}`)
			}
		case slices.Contains(registered, id):
			io.WriteString(w, `{"now":5}`)
		default:
			w.WriteHeader(404)
			io.WriteString(w, gone)
		}
	})
	old := pairing{Site: site.URL, Key: vectorHomeKey, Write: strings.Repeat("5e", 32), Name: "Cabin"}
	old.save(dir)
	k, _ := old.keys()
	pair := func(invite string) (string, error) {
		var out bytes.Buffer
		err := (pairCommand{dir: dir, invite: invite, out: &out}).pair(t.Context())
		return out.String(), err
	}

	// Without an invitation, what the running finder found out comes before the link.
	pairState{Home: k.id, Trouble: "the site doesn't know this home"}.save(dir)
	out, err := pair("")
	if trouble, link := strings.Index(out, "doesn't know this home"), strings.Index(out, "#home="); err != nil || trouble < 0 || link < trouble || len(*all) != 0 {
		t.Errorf("%v\n%s", err, out)
	}
	pairState{Home: "another", Trouble: "x-trouble"}.save(dir)
	if out, _ := pair(""); strings.Contains(out, "x-trouble") {
		t.Error("another home's trouble")
	}

	// A proxy's 404 isn't the site's.
	gone = "<html>404"
	if out, err := pair("new"); err != nil || !strings.Contains(out, "isn't certain") || len(registered) != 0 {
		t.Errorf("%v\n%s", err, out)
	}
	gone = "no such home\n"
	// An invitation that isn't valid changes nothing.
	register = 403
	if _, err := pair("bad"); !errors.Is(err, errInvitation) {
		t.Error(err)
	}
	if p, err := loadPairing(dir); err != nil || p != old {
		t.Errorf("the old pairing is lost: %+v, %v", p, err)
	}
	register = 201
	out, err = pair("new")
	p, _ := loadPairing(dir)
	if err != nil || p.Key == old.Key || p.Write == old.Write || p.Name != "Cabin" || p.Site != old.Site || p.Invite != "" || len(registered) != 1 ||
		!strings.Contains(out, "was deleted on") || !strings.Contains(out, p.Key) || strings.Contains(out, old.Key) {
		t.Errorf("%+v, %v\n%s", p, err, out)
	}
	if out, err := pair("another"); err != nil || !strings.Contains(out, "wasn't used.\n") || len(registered) != 1 {
		t.Errorf("once it is there: %v\n%s", err, out)
	}
}
