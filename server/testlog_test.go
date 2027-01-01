package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
)

const goodResult = `{"ping":{"median":12.345,"min":11,"max":20,"jitter":1,"spikes":0,"count":20},"download":0.05,"upload":0.01,"downloadPing":null,"uploadPing":null,"shared":false,"crowded":false,"downloadCurve":[1,2],"uploadCurve":[]}`

func newLog(t *testing.T, form string) *testLog {
	t.Helper()
	l, err := openLog(t.TempDir(), 30, 1e8, form)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.close(time.Second) })
	return l
}

// logged closes the log and returns everything in it, oldest first.
func (l *testLog) logged(t *testing.T) (rs []record) {
	t.Helper()
	l.close(5 * time.Second)
	for _, f := range l.list() {
		if err := l.read(f.day, func(r record) bool { rs = append(rs, r); return true }); err != nil {
			t.Fatal(err)
		}
	}
	return rs
}

func (l *testLog) raw(t *testing.T) string {
	t.Helper()
	var all []byte
	for _, f := range l.list() {
		b, err := os.ReadFile(l.path(f.day))
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, b...)
	}
	return string(all)
}

func TestLogEachEnding(t *testing.T) {
	for _, tc := range []struct {
		name, want string
		end        func(c client, test string)
	}{
		{"finished", endFinished, func(c client, test string) {
			c.do("POST", test+"/upload", bytes.NewReader(make([]byte, 1<<20)))
			if status, _, body := c.do("POST", test+"/result", strings.NewReader(goodResult)); status != http.StatusOK {
				t.Errorf("result: %d %s", status, body)
			}
			if status, _, _ := c.do("POST", test+"/result", strings.NewReader(goodResult)); status != http.StatusNotFound {
				t.Errorf("a second result: %d", status)
			}
			c.do("DELETE", test, nil)
		}},
		{"an older page", endNoResult, func(c client, test string) {
			c.do("POST", test+"/upload", bytes.NewReader(make([]byte, 1000)))
			c.do("DELETE", test, nil)
		}},
		{"stopped", endStopped, func(c client, test string) {
			c.do("POST", test+"/upload", bytes.NewReader(make([]byte, 1000)))
			c.do("DELETE", test+"?stopped", nil)
			if n := c.reg.completed.Load(); n != 0 {
				t.Errorf("a stopped test counts as completed")
			}
		}},
		{"compared", endCompared, func(c client, test string) {
			c.do("GET", test+"/download?bytes=1000", nil)
			c.do("DELETE", test+"?compared", nil)
			if n := c.reg.completed.Load(); n != 1 {
				t.Errorf("a comparison that ran to its end: %d completed", n)
			}
		}},
		{"failed", endFailed, func(c client, test string) { c.do("DELETE", test+"?failed", nil) }},
		{"lost", endLost, func(c client, _ string) {
			c.reg.sweep(time.Now().Add(testLife + time.Second))
			c.reg.sweep(time.Now().Add(2 * testLife))
		}},
		{"restart", endRestart, func(c client, test string) {
			c.reg.stop()
			c.do("DELETE", test, nil)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			l := newLog(t, "full")
			c := serve(t, Config{Log: l, TrustProxy: true}, nil)
			_, _, body := c.do("POST", "/api/test", nil, "X-Forwarded-For", "203.0.113.77", "User-Agent", "Checker/1")
			var v struct{ ID string }
			json.Unmarshal([]byte(body), &v)
			tc.end(c, "/api/test/"+v.ID)
			rs := l.logged(t)
			if len(rs) != 1 || rs[0].End != tc.want || rs[0].Address != "203.0.113.77" || rs[0].Agent != "Checker/1" || rs[0].Kind != kindTest {
				t.Fatalf("got %+v", rs)
			}
			if (rs[0].Result != nil) != (tc.want == endFinished) {
				t.Errorf("result: %+v", rs[0].Result)
			}
			if tc.want == endFinished && (rs[0].Result.Ping.Median != 12.35 || rs[0].Received != 1<<20 || rs[0].Doubtful()) {
				t.Errorf("got %+v, %+v", rs[0], rs[0].Result.Ping)
			}
			if tc.want == endLost && rs[0].Seconds > 5 {
				t.Errorf("a lost test lasted %v s, though it was gone at once", rs[0].Seconds)
			}
			if strings.Contains(l.raw(t), v.ID) {
				t.Error("the test's own number was written down")
			}
		})
	}
}

func TestLogEndsOnceUnderPressure(t *testing.T) {
	l := newLog(t, "full")
	g := newRegistry(Limits{})
	g.log = l
	var wg sync.WaitGroup
	for range 50 {
		id, _ := g.begin("x", time.Now())
		for _, end := range []func(){func() { g.finish(id) }, func() { g.finishAs(id, endStopped, nil) }, func() { g.sweep(time.Now().Add(testLife)) }} {
			wg.Go(end)
		}
	}
	wg.Wait()
	if rs := l.logged(t); len(rs) != 50 {
		t.Errorf("%d records of 50 tests", len(rs))
	}
}

func TestLogOffChangesNothing(t *testing.T) {
	c := serve(t, Config{}, nil)
	test := c.begin()
	if status, _, _ := c.do("POST", test+"/result", strings.NewReader(goodResult)); status < 400 {
		t.Errorf("a result was accepted: %d", status)
	}
	if status, _, _ := c.do("GET", test, nil); status != http.StatusOK {
		t.Error("and it ended the test")
	}
}

// The page shows the number, so it must be the record's, and open nothing in public.
func TestLogTellsTheRecordsNumber(t *testing.T) {
	l := newLog(t, "none")
	c := serve(t, Config{Log: l}, nil)
	test := c.begin()
	c.do("POST", test+"/upload", bytes.NewReader(make([]byte, 1000)))
	status, _, body := c.do("POST", test+"/result", strings.NewReader(goodResult))
	var v struct{ Record string }
	if err := json.Unmarshal([]byte(body), &v); err != nil || status != http.StatusOK || !recordNumber.MatchString(v.Record) {
		t.Fatalf("%d %q: %v", status, body, err)
	}
	if strings.Contains(test, v.Record) {
		t.Error("it is the key of the test")
	}
	for _, path := range []string{"/tests/", "/tests/find?number=", "/api/test/", "/api/test/x/result?record=", "/r/", "/"} {
		for _, method := range []string{"GET", "POST", "DELETE"} {
			if status, _, _ := c.do(method, path+v.Record, nil); status < 400 && !(method == "DELETE" && path == "/api/test/") {
				t.Errorf("%s %s: %d", method, path, status) // ending an unknown test always says it is done
			}
		}
	}
	if rs := l.logged(t); len(rs) != 1 || rs[0].ID != v.Record {
		t.Errorf("%q isn't the record's: %+v", v.Record, rs)
	}
}

func TestLogWithoutRoomTellsNoNumber(t *testing.T) {
	full := &testLog{form: "full", queue: make(chan record), monitors: map[*record]struct{}{}, refused: map[refusedKey]*record{}}
	c := serve(t, Config{Log: full}, nil)
	status, _, body := c.do("POST", c.begin()+"/result", strings.NewReader(goodResult))
	if status != http.StatusNoContent || body != "" {
		t.Errorf("%d %q", status, body)
	}
	if full.dropped.Load() != 1 {
		t.Error("it isn't counted as missing")
	}
	// A restart already logged this test, without its result.
	g := newRegistry(Limits{})
	g.log = newLog(t, "full")
	id, _ := g.begin("x", time.Now())
	g.stop()
	if number, ok := g.finishAs(id, "", nil); number != "" || !ok {
		t.Errorf("%q, %v", number, ok)
	}
}

func TestLogRefusals(t *testing.T) {
	l := newLog(t, "full")
	c := serve(t, Config{Limits: Limits{MaxTests: 1}, Log: l, TrustProxy: true}, nil)
	c.begin()
	for range 7 {
		c.do("POST", "/api/test", nil, "X-Forwarded-For", "2001:db8::5")
	}
	var refused []record
	for _, r := range l.logged(t) {
		if r.Kind == kindRefused {
			refused = append(refused, r)
		}
	}
	if len(refused) != 1 || refused[0].Count != 7 || refused[0].Reason != "busy" || refused[0].Address != "2001:db8::5" {
		t.Errorf("got %+v", refused)
	}
}

func TestLogRefusalsAreBounded(t *testing.T) {
	l := newLog(t, "full")
	now := time.Now()
	for i := range maxRefusedKeys + 500 {
		l.addRefused(visitor{address: netip.AddrFrom4([4]byte{10, byte(i >> 16), byte(i >> 8), byte(i)}).String()}, "busy", now)
	}
	if n := len(l.refused); n > maxRefusedKeys+1 {
		t.Errorf("%d kept", n)
	}
	total := int64(0)
	for _, r := range l.logged(t) {
		total += r.Count
	}
	if total != maxRefusedKeys+500 {
		t.Errorf("%d refusals counted", total)
	}
}

func TestLogMonitors(t *testing.T) {
	l := newLog(t, "full")
	now := time.Now()
	who := visitor{address: "203.0.113.7"}
	l.monitorClosed(l.monitorOpened(who, now), now.Add(9*time.Second)) // too short
	long := l.monitorOpened(who, now)
	l.monitorClosed(long, now.Add(time.Minute))
	l.monitorClosed(long, now.Add(time.Hour))   // once is enough
	l.monitorOpened(who, now.Add(-time.Minute)) // still open when the server stops
	if rs := l.logged(t); len(rs) != 2 || rs[0].Kind != kindMonitor || rs[0].Seconds != 60 && rs[1].Seconds != 60 {
		t.Errorf("got %+v", rs)
	}
}

func TestLogAddressForms(t *testing.T) {
	for _, tc := range [][4]string{ // sent, full, short, limit's key
		{"203.0.113.77", "203.0.113.77", "203.0.113.0/24", "203.0.113.77"},
		{"2001:db8:1:2:3:4:5:6", "2001:db8:1:2:3:4:5:6", "2001:db8:1::/48", "2001:db8:1:2::/64"},
		{"::ffff:198.51.100.9", "198.51.100.9", "198.51.100.0/24", "198.51.100.9"},
		{"<script>=evil", "unknown", "unknown", "<script>=evil"},
	} {
		r, _ := http.NewRequest("GET", "/", nil)
		r.Header.Set("X-Forwarded-For", "9.9.9.9, "+tc[0])
		for form, want := range map[string]string{"full": tc[1], "short": tc[2], "none": ""} {
			a := &api{registry: newRegistry(Limits{}), trustProxy: true}
			a.log = &testLog{form: form}
			if v := a.visitor(r); v.address != want || v.key != tc[3] {
				t.Errorf("%s, %s: got %+v", tc[0], form, v)
			}
		}
	}
	// Whatever isn't to be kept must be nowhere in the files.
	for _, form := range []string{"short", "none"} {
		l := newLog(t, form)
		c := serve(t, Config{Log: l, TrustProxy: true, Limits: Limits{MaxTests: 1}}, nil)
		for range 2 {
			c.do("POST", "/api/test", nil, "X-Forwarded-For", "203.0.113.77")
		}
		c.reg.stop()
		if l.logged(t); strings.Contains(l.raw(t), "113.77") || l.raw(t) == "" {
			t.Errorf("%s: %s", form, l.raw(t))
		}
	}
}

func TestReadResult(t *testing.T) {
	if _, err := readResult(strings.NewReader(goodResult)); err != nil {
		t.Fatal(err)
	}
	swap := func(a, b string) string {
		if !strings.Contains(goodResult, a) {
			t.Fatalf("no %s", a)
		}
		return strings.Replace(goodResult, a, b, 1)
	}
	for name, bad := range map[string]string{
		"nothing": "", "null": "null", "a list": "[]", "empty": "{}", "two": goodResult + goodResult, "half": goodResult[:80],
		"negative": swap(`"download":0.05`, `"download":-1`), "huge": swap(`"download":0.05`, `"download":1e7`), "text": swap(`"download":0.05`, `"download":"5"`),
		"no speed": swap(`"download":0.05,`, ``), "null speed": swap(`"upload":0.01`, `"upload":null`), "extra": swap(`"shared"`, `"evil":1,"shared"`),
		"no ping": swap(`"min":11`, `"min":13`), "no pings": swap(`"count":20`, `"count":0`), "spikes": swap(`"spikes":0`, `"spikes":21`),
		"bad curve": swap(`[1,2]`, `[1,-2]`), "long curve": swap(`[1,2]`, "[1"+strings.Repeat(",1", maxCurve)+"]"),
	} {
		if r, err := readResult(strings.NewReader(bad)); err == nil {
			t.Errorf("%s: accepted %+v", name, r)
		}
	}
	l := newLog(t, "full")
	c := serve(t, Config{Log: l}, nil)
	test := c.begin()
	if status, _, _ := c.do("POST", test+"/result", strings.NewReader(strings.Repeat(" ", maxResult)+goodResult)); status != http.StatusBadRequest {
		t.Errorf("too large: %d", status)
	}
	if status, _, _ := c.do("POST", test+"/result", strings.NewReader(goodResult), "Sec-Fetch-Site", "cross-site"); status != http.StatusForbidden {
		t.Errorf("from another site: %d", status)
	}
}

func FuzzReadResult(f *testing.F) {
	f.Add(goodResult)
	f.Fuzz(func(t *testing.T, s string) {
		if r, err := readResult(strings.NewReader(s)); err == nil {
			if _, err := json.Marshal(r); err != nil {
				t.Fatal(err)
			}
			record{Result: r}.Doubtful()
		}
	})
}

func at(day string, more ...string) record {
	start, _ := time.Parse(time.DateOnly, day)
	r := record{V: 1, ID: "id-" + day, Kind: kindTest, Start: start.Add(12 * time.Hour)}
	if len(more) > 0 {
		r.ID = more[0]
	}
	if len(more) > 1 {
		r.Address = more[1]
	}
	return r
}

func (l *testLog) dayNames() (days []string) {
	for _, f := range l.list() {
		days = append(days, f.day)
	}
	return
}

func TestLogExpires(t *testing.T) {
	l := newLog(t, "full")
	l.days = 3
	now := time.Date(2026, 3, 10, 0, 0, 1, 0, time.UTC)
	other := filepath.Join(l.dir, "tests-notes.txt")
	os.WriteFile(other, nil, 0o600)
	l.write([]record{at("2026-03-07"), at("2026-03-08"), at("2026-03-09"), at("2026-03-10")}, now)
	if got := strings.Join(l.dayNames(), " "); got != "2026-03-08 2026-03-09 2026-03-10" {
		t.Errorf("wrote %s", got)
	}
	l.expire(now.AddDate(0, 0, 1))
	if got := strings.Join(l.dayNames(), " "); got != "2026-03-09 2026-03-10" {
		t.Errorf("kept %s", got)
	}
	if _, err := os.Stat(other); err != nil {
		t.Error("deleted a file that isn't the log's")
	}
}

func TestLogMaximumSize(t *testing.T) {
	l := newLog(t, "full")
	now := time.Date(2026, 3, 10, 13, 0, 0, 0, time.UTC)
	l.write([]record{at("2026-03-08"), at("2026-03-09")}, now)
	l.maxBytes = l.list()[0].size * 5 / 2
	l.write([]record{at("2026-03-10")}, now)
	if got := strings.Join(l.dayNames(), " "); got != "2026-03-09 2026-03-10" {
		t.Errorf("kept %s", got)
	}
	l.write([]record{at("2026-03-10"), at("2026-03-10")}, now) // today alone would be too much
	if n := strings.Count(l.raw(t), "id-2026-03-10"); n != 1 || l.dropped.Load() != 2 {
		t.Errorf("%d records of today, %d dropped", n, l.dropped.Load())
	}
}

func TestLogSurvivesDamage(t *testing.T) {
	l := newLog(t, "full")
	now := time.Date(2026, 3, 10, 13, 0, 0, 0, time.UTC)
	newer := `{"v":9,"id":"newer","kind":"test","start":"2026-03-10T01:00:00Z","address":"10.0.0.1","colour":"blue"}`
	os.WriteFile(l.path("2026-03-10"), []byte("\x00\xff\n"+newer+"\n"+strings.Repeat("x", 3*maxLine)+"\n"+`{"v":1,"id":"half`), 0o600)
	l.write([]record{at("2026-03-10", "after", "10.0.0.2")}, now)
	var ids []string
	read := func() string {
		ids = nil
		l.read("2026-03-10", func(r record) bool { ids = append(ids, r.ID); return true })
		return strings.Join(ids, " ")
	}
	if got := read(); got != "newer after" {
		t.Errorf("read %q", got)
	}
	if n, err := l.remove(func(r record) bool { return r.Address == "10.0.0.2" }); n != 1 || err != nil || read() != "newer" {
		t.Errorf("removed %d, %v; left %q", n, err, ids)
	}
	if !strings.Contains(l.raw(t), `"colour":"blue"`) {
		t.Error("deleting one record changed another")
	}
	if left, _ := filepath.Glob(filepath.Join(l.dir, "*.new")); len(left) > 0 {
		t.Errorf("left behind %v", left)
	}
}

func TestLogDeletesWhileWriting(t *testing.T) {
	l := newLog(t, "full")
	now := time.Now()
	today := now.UTC().Format(time.DateOnly)
	var wg sync.WaitGroup
	wg.Go(func() {
		for range 100 {
			l.write([]record{at(today, "keep", "10.0.0.1"), at(today, "drop", "10.0.0.2")}, now)
		}
	})
	wg.Go(func() {
		for range 30 {
			l.remove(func(r record) bool { return r.ID == "drop" })
		}
	})
	wg.Wait()
	l.remove(func(r record) bool { return r.ID == "drop" })
	if raw := l.raw(t); strings.Count(raw, `"keep"`) != 100 || strings.Contains(raw, `"drop"`) {
		t.Errorf("%d kept, %d not dropped", strings.Count(raw, `"keep"`), strings.Count(raw, `"drop"`))
	}
}

func TestLogTroubleNeverHoldsUpATest(t *testing.T) {
	l := newLog(t, "full")
	c := serve(t, Config{Log: l}, nil)
	l.files.Lock() // as if the disk hangs
	begun := time.Now()
	for range 2*logQueue + 50 { // one queue full may be on its way to the disk already
		l.add(record{Kind: kindTest, Start: begun})
	}
	c.do("DELETE", c.begin()+"?stopped", nil)
	if took := time.Since(begun); took > 3*time.Second {
		t.Errorf("took %v", took)
	}
	l.files.Unlock()
	if l.dropped.Load() == 0 {
		t.Error("nothing was counted as dropped")
	}
	// A folder that is gone.
	l.close(5 * time.Second)
	os.RemoveAll(l.dir)
	before := l.dropped.Load()
	l.write([]record{at(begun.UTC().Format(time.DateOnly))}, begun)
	if l.dropped.Load() != before+1 {
		t.Error("a failed write wasn't counted")
	}
}

func TestLogSettings(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	os.WriteFile(file, nil, 0o600)
	for _, tc := range []struct {
		dir  string
		days int
		max  int64
		form string
	}{{t.TempDir(), 0, 1e8, "full"}, {t.TempDir(), 401, 1e8, "full"}, {t.TempDir(), -1, 1e8, "full"}, {t.TempDir(), 9, 0, "full"}, {t.TempDir(), 9, 1e8, "Full"}, {file, 9, 1e8, "full"}} {
		if l, err := openLog(tc.dir, tc.days, tc.max, tc.form); err == nil {
			l.close(time.Second)
			t.Errorf("accepted %+v", tc)
		}
	}
	known := Config{Operator: "Ann", Contact: "a@example.com"}
	for _, tc := range []struct {
		c              Config
		page, password string
		ok             bool
	}{{known, ":9090", "long enough 1", true}, {known, "", "", true}, {known, ":9090", "", false}, {known, ":9090", "short", false}, {Config{Operator: "Ann"}, "", "", false}, {Config{Contact: "x"}, "", "", false}} {
		if err := logAllowed(tc.c, tc.page, tc.password); (err == nil) != tc.ok {
			t.Errorf("%+v: %v", tc, err)
		}
	}
}

// Whatever the settings, the page and the policy must tell visitors the truth.
func TestLogIsTold(t *testing.T) {
	files := fstest.MapFS{}
	for _, name := range []string{"index.html", "privacy.html"} {
		b, err := os.ReadFile("../web/" + name)
		if err != nil {
			t.Fatal(err)
		}
		files[name] = &fstest.MapFile{Data: b}
	}
	promises := []string{"We don't keep your test results", "never writes your address to disk", "never write your address to disk", "forget your address when it closes", "They aren't sent to us", "because we never had it"}
	addresses := map[string]string{"full": "Your full IP address is saved", "short": "The first part of your IP address is saved", "none": "Your IP address isn't saved with it"}
	for _, proxied := range []bool{true, false} {
		c := serve(t, Config{TrustProxy: proxied}, files)
		_, _, page := c.do("GET", "/", nil)
		_, _, policy := c.do("GET", "/privacy", nil)
		if !strings.Contains(page, `name="test-log" content=""`) || strings.Contains(policy, "The record of your test") {
			t.Error("without a log, visitors are told of one")
		}
		if strings.Contains(policy, "number of each record") || strings.Contains(policy, "numbers of their records") || strings.Contains(policy, "its number") {
			t.Error("without a log, the policy speaks of record numbers")
		}
		for i, p := range promises {
			if (i == 1 && !proxied) || (i == 2 && proxied) {
				continue
			}
			if !strings.Contains(policy, p) {
				t.Errorf("without a log, the policy lacks %q", p)
			}
		}
		for form, says := range addresses {
			c := serve(t, Config{TrustProxy: proxied, Log: newLog(t, form)}, files)
			_, _, page := c.do("GET", "/", nil)
			_, _, policy := c.do("GET", "/privacy", nil)
			if !strings.Contains(page, `name="test-log" content="`+form+`"`) {
				t.Errorf("%s: the page isn't told", form)
			}
			if !strings.Contains(policy, "contact us with the number of each record") || !strings.Contains(policy, "the page shows its number") ||
				strings.Contains(policy, "contact us with the IP address") != (form == "full") {
				t.Errorf("%s: the policy is wrong about record numbers", form)
			}
			if !strings.Contains(policy, says) || !strings.Contains(policy, "deleted after 30 days at the latest") {
				t.Errorf("%s: the policy doesn't say so", form)
			}
			for _, p := range promises {
				if strings.Contains(policy, p) {
					t.Errorf("%s: the policy still promises %q", form, p)
				}
			}
		}
	}
}

func TestDoubtfulKnowsShortTests(t *testing.T) {
	const mbps = 1000.0
	for _, tc := range []struct {
		name   string
		points int
		moved  int64
		want   bool
	}{
		{"whole test, enough data", 21, 1_000_000_000, false},
		{"whole test, too little", 21, 625_000_000, true},
		{"settled after 5 seconds, enough data", 11, 625_000_000, false},
		{"settled after 5 seconds, too little", 11, 300_000_000, true},
		{"a curve too short to be true counts as 3 seconds", 1, 300_000_000, true},
		{"no curve counts as a whole test", 0, 625_000_000, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			speed, curve := mbps, make([]float64, tc.points)
			r := record{Result: &result{Download: &speed, Upload: &speed, DownloadCurve: curve, UploadCurve: curve}, Sent: tc.moved, Received: tc.moved}
			if got := r.Doubtful(); got != tc.want {
				t.Errorf("got %v, want %v", got, tc.want)
			}
		})
	}
}
