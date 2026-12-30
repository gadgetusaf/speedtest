package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
)

const packed = "1_mjq2k1c0_94.2_18.1_22,21,30,1,0,20_41,30,80,2,0,60_n"

func TestSavedSurvivesAndNeverHalf(t *testing.T) {
	dir := t.TempDir()
	open := func() *saved[label] {
		s, err := openSaved[label](dir, "x.json")
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open()
	var wg sync.WaitGroup
	for i := range 40 {
		wg.Go(func() {
			s.change(func(m map[string]label) error { m[fmt.Sprint(i)] = label{Text: "t"}; return nil })
		})
	}
	wg.Wait()
	if n := len(open().now()); n != 40 {
		t.Errorf("%d of 40 changes were saved", n)
	}
	if err := s.change(func(m map[string]label) error { clear(m); return errors.New("no") }); err == nil || len(s.now()) != 40 {
		t.Error("a refused change was made")
	}
	os.WriteFile(s.path, []byte(`{"a":{"te`), 0o600)
	if n := len(open().now()); n != 0 {
		t.Errorf("%d read from a damaged file", n)
	}
	if _, err := os.Stat(s.path + ".damaged"); err != nil {
		t.Error("the damaged file wasn't kept")
	}
	os.RemoveAll(dir)
	if err := s.change(func(m map[string]label) error { clear(m); return nil }); err == nil || len(s.now()) != 40 {
		t.Error("a change that isn't on the disk counts")
	}
}

func TestTotalsGoOn(t *testing.T) {
	dir := t.TempDir()
	noon := time.Now().UTC().Truncate(24 * time.Hour).Add(12 * time.Hour)
	first := newRegistry(Limits{DailyBytes: 1000})
	first.restore(dir, noon)
	first.begin("a", noon)
	first.sent.Add(700)
	stop := make(chan struct{})
	close(stop)
	writeWhole(filepath.Join(dir, totalsName), first.allTotals(noon))

	again := newRegistry(Limits{DailyBytes: 1000})
	again.restore(dir, noon)
	if got := again.totals(noon); got.today != 700 || got.startedToday != 1 || got.started != 0 || got.sent != 0 {
		t.Errorf("after a restart: %+v", got)
	}
	again.sent.Add(300)
	if _, r := again.begin("a", noon); reason(r) != "daily" {
		t.Errorf("a restart let the daily limit be passed: %v", r)
	}
	all := again.allTotals(noon)
	if all.Sent != 1000 || all.Started != 1 || all.Refused != 1 || !all.Since.Equal(noon) {
		t.Errorf("since counting began: %+v", all)
	}
	tomorrow := newRegistry(Limits{DailyBytes: 1000})
	writeWhole(filepath.Join(dir, totalsName), all)
	tomorrow.restore(dir, noon.Add(24*time.Hour))
	if got := tomorrow.totals(noon.Add(24 * time.Hour)); got.today != 0 || got.startedToday != 0 {
		t.Errorf("a new day began with %+v", got)
	}
	if got := tomorrow.allTotals(noon.Add(24 * time.Hour)); got.Sent != 1000 {
		t.Errorf("a new day forgot %+v", got)
	}
	again.keepTotals(dir, time.Hour, stop) // saves once more when stopped
	var saved totalsFile
	if readWhole(filepath.Join(dir, totalsName), &saved); saved.BytesToday != 1000 {
		t.Errorf("saved %+v", saved)
	}
	os.WriteFile(filepath.Join(dir, totalsName), []byte("{"), 0o600)
	g := newRegistry(Limits{})
	if err := g.restore(dir, noon); err != nil || g.totals(noon).today != 0 {
		t.Errorf("damaged totals: %v", err)
	}
}

func TestBlockRules(t *testing.T) {
	b, err := openBlocks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	for _, bad := range []struct {
		address, reason string
		days            int
	}{{"", "", 1}, {"home", "", 1}, {"0.0.0.0/0", "", 1}, {"::/0", "", 1}, {"10.0.0.0/7", "", 1}, {"1.2.3.4", "", 0}, {"1.2.3.4", "", 366}, {"1.2.3.4", strings.Repeat("x", 201), 1}} {
		if _, err := b.add(bad.address, bad.reason, bad.days, now); err == nil {
			t.Errorf("accepted %+v", bad)
		}
	}
	b.add(" 203.0.113.7 ", "flood", 1, now)
	b.add("2001:db8:1:2:3::4/64", "", 30, now)
	for address, want := range map[string]bool{"203.0.113.7": true, "203.0.113.8": false, "2001:db8:1:2:ffff::1": true, "2001:db8:1:3::1": false} {
		if got := !b.until(netip.MustParseAddr(address), now).IsZero(); got != want {
			t.Errorf("%s blocked: %v", address, got)
		}
	}
	later := now.Add(25 * time.Hour)
	if !b.until(netip.MustParseAddr("203.0.113.7"), later).IsZero() {
		t.Error("a block outlives its end")
	}
	if b.sweep(later); len(b.now()) != 1 {
		t.Errorf("an ended block is still kept: %v", b.now())
	}
}

func TestBlockedVisitor(t *testing.T) {
	b, _ := openBlocks(t.TempDir())
	l, _ := openLinks(t.TempDir(), 5)
	tl := newLog(t, "none")
	b.add("203.0.113.0/24", "", 7, time.Now())
	c := serve(t, Config{TrustProxy: true, Blocks: b, Links: l, Log: tl}, fstest.MapFS{"index.html": {Data: []byte("home")}})
	for _, r := range [][2]string{{"POST", "/api/test"}, {"GET", "/api/monitor"}, {"POST", "/api/move/abc/wait"}, {"POST", "/api/move/abc/send"}, {"POST", "/api/move/abc/receive"}, {"POST", "/api/links"}} {
		status, _, body := c.do(r[0], r[1], nil, "X-Forwarded-For", "203.0.113.9")
		if status != http.StatusForbidden || !strings.Contains(body, `"reason":"blocked"`) {
			t.Errorf("%s: %d %s", r[1], status, body)
		}
	}
	if status, _, _ := c.do("POST", "/api/test", nil, "X-Forwarded-For", "203.0.113.9, 198.51.100.1"); status != http.StatusCreated {
		t.Errorf("someone else: %d", status)
	}
	if status, _, _ := c.do("GET", "/", nil, "X-Forwarded-For", "203.0.113.9"); status != http.StatusOK {
		t.Errorf("the page: %d", status)
	}
	if got := c.reg.totals(time.Now()).refused; got[len(got)-1] != 6 {
		t.Errorf("refused %v", got)
	}
}

func TestLinks(t *testing.T) {
	dir := t.TempDir()
	l, err := openLinks(dir, 10)
	if err != nil {
		t.Fatal(err)
	}
	c := serve(t, Config{Links: l}, nil)
	for _, bad := range []string{"", "hello", packed + "_Kitchen", "https://evil.example", "2" + packed[1:], packed + "\n", " " + packed, strings.Replace(packed, "94.2", "<b>", 1), strings.Replace(packed, "22,21", "22", 1), strings.Repeat("1", 5000), strings.Replace(packed, "_22,21,30,1,0,20_", "_n_", 1)} {
		if status, _, _ := c.do("POST", "/api/links", strings.NewReader(bad)); status != http.StatusBadRequest {
			t.Errorf("%.40q: %d", bad, status)
		}
	}
	if status, _, _ := c.do("POST", "/api/links", strings.NewReader(packed), "Sec-Fetch-Site", "cross-site"); status != http.StatusForbidden {
		t.Errorf("another site: %d", status)
	}
	status, _, body := c.do("POST", "/api/links", strings.NewReader(packed))
	var made struct {
		Code, Key string
		Until     int64
	}
	json.Unmarshal([]byte(body), &made)
	if left := time.Until(time.UnixMilli(made.Until)); status != http.StatusCreated || left < 9*24*time.Hour || left > 10*24*time.Hour {
		t.Fatalf("%d %s", status, body)
	}
	to := func(code string) string {
		status, h, _ := c.do("GET", "/r/"+code, nil)
		return fmt.Sprint(status, " ", h.Get("Location"))
	}
	if got := to(made.Code); got != "302 /#r="+packed {
		t.Error(got)
	}
	if got := to("aaaaaaaa"); got != "302 /#r=gone" {
		t.Error(got)
	}
	disk, _ := os.ReadFile(filepath.Join(dir, linksFile))
	if strings.Contains(string(disk), made.Key) || strings.Contains(string(disk), "127.0.0.1") {
		t.Errorf("the disk has the key or the address: %s", disk)
	}
	if again, _ := openLinks(dir, 10); again.now()[made.Code].Result != packed {
		t.Error("a restart lost the link")
	}
	if shorter, _ := openLinks(dir, 2); time.Until(shorter.now()[made.Code].Until) > 48*time.Hour {
		t.Error("a shorter time doesn't reach older links")
	}
	for key, want := range map[string]int{"": 403, "wrong": 403, made.Key: 204} {
		if key == made.Key {
			continue
		}
		if status, _, _ := c.do("DELETE", "/api/links/"+made.Code, nil, "X-Link-Key", key); status != want {
			t.Errorf("key %q: %d", key, status)
		}
	}
	for range 2 { // the second time it is gone already
		if status, _, _ := c.do("DELETE", "/api/links/"+made.Code, nil, "X-Link-Key", made.Key); status != http.StatusNoContent {
			t.Errorf("deleting: %d", status)
		}
	}
	if got := to(made.Code); got != "302 /#r=gone" {
		t.Error(got)
	}
	l.add(packed, time.Now().AddDate(0, 0, -11))
	if l.sweep(time.Now()); len(l.now()) != 0 {
		t.Error("an old link is still kept")
	}
	n := 0
	for ; n < 100; n++ {
		if status, _, _ := c.do("POST", "/api/links", strings.NewReader(packed)); status == http.StatusTooManyRequests {
			break
		}
	}
	if n != linksPerHour-1 {
		t.Errorf("%d more links in an hour", n)
	}
	if l.sweep(time.Now().Add(2 * time.Hour)); len(l.buckets) != 0 {
		t.Error("addresses stay in the memory")
	}
	l.change(func(m map[string]link) error {
		for i := range maxLinks {
			m[fmt.Sprint(i)] = link{Until: time.Now().Add(time.Hour)}
		}
		return nil
	})
	if _, _, _, err := l.add(packed, time.Now()); !errors.Is(err, errLinksFull) {
		t.Errorf("no limit: %v", err)
	}
	off := serve(t, Config{}, nil)
	if status, _, _ := off.do("POST", "/api/links", strings.NewReader(packed)); status == http.StatusCreated {
		t.Error("links are on without the setting")
	}
}

func TestNamesAndNotes(t *testing.T) {
	r := at(today(0), "one", "203.0.113.77")
	o := newOwner(t, r, at(today(0), "two", "203.0.113.5"), at(today(0), "three", "198.51.100.1"))
	post := func(path string, form ...string) int {
		v := url.Values{}
		for i := 0; i < len(form); i += 2 {
			v.Set(form[i], form[i+1])
		}
		return o.ask("POST", path, v.Encode()).Code
	}
	for path, form := range map[string][]string{
		"/names": {"address", "203.0.113.0/24", "name", "  The \n Office "}, "/names?": {"address", "203.0.113.77", "name", "<b>Ann</b>"}, "/tests/one/note": {"note", "=called <script>"},
	} {
		if code := post(path, form...); code != http.StatusSeeOther {
			t.Errorf("%s: %d", path, code)
		}
	}
	for _, bad := range [][]string{{"/names", "address", "home", "name", "x"}, {"/names", "address", "1.2.3.4", "name", strings.Repeat("x", 41)}, {"/names", "address", "1.2.3.4", "name", "5.6.7.8"}, {"/tests/none/note", "note", "x"}, {"/tests/one/note", "note", strings.Repeat("x", 501)}} {
		if code := post(bad[0], bad[1:]...); code != http.StatusBadRequest {
			t.Errorf("%v: %d", bad, code)
		}
	}
	body := o.ask("GET", "/tests", "").Body.String()
	if !strings.Contains(body, ">The Office</a>") || !strings.Contains(body, "&lt;b&gt;Ann&lt;/b&gt;") || strings.Contains(body, "<script") || !strings.Contains(body, "=called") {
		t.Error(body)
	}
	if n := strings.Count(o.ask("GET", "/tests.jsonl?address=the+office", "").Body.String(), "\n"); n != 2 {
		t.Errorf("found %d by name", n)
	}
	if csv := o.ask("GET", "/tests.csv", "").Body.String(); !strings.Contains(csv, "The Office") || !strings.Contains(csv, "'=called") {
		t.Error(csv)
	}
	if again, _ := openNames(o.l.dir); again.note("one") == "" {
		t.Error("a restart lost the note")
	}
	if post("/tests/delete", "address", "203.0.113.77"); o.n.note("one") != "" || o.n.namer()("203.0.113.77") != "The Office" {
		t.Errorf("deleting left %v", o.n.now())
	}
	o.n.setNote(at("2026-01-01", "old"), "x")
	if o.n.sweep("2026-01-02"); o.n.note("old") != "" || len(o.n.now()) != 1 {
		t.Errorf("an old note stays: %v", o.n.now())
	}
	if post("/names", "address", "203.0.113.0/24"); len(o.n.now()) != 0 {
		t.Error("the name wasn't deleted")
	}
}

func TestTrends(t *testing.T) {
	var rs []record
	day := time.Now().UTC().Truncate(24*time.Hour).AddDate(0, 0, -3)
	add := func(hour, n int, down float64, address string) {
		for i := range n {
			r := measured(record{V: 1, ID: fmt.Sprint(hour, address, i), Kind: kindTest, Address: address, Start: day.Add(time.Duration(hour)*time.Hour + time.Minute)}, down)
			r.Agent = "Firefox/1 Linux"
			rs = append(rs, r)
		}
	}
	add(9, 10, 100, "203.0.113.1")
	add(20, 6, 40, "203.0.113.2")
	add(3, 2, 1, "198.51.100.1") // too few to say anything
	made := measured(record{V: 1, ID: "made up", Kind: kindTest, Start: day}, 9000)
	made.Sent = 5
	rs = append(rs, made)
	o := newOwner(t, rs...)
	o.n.setName("198.51.100.1", "Home")
	get := func(q string) string {
		return strings.Join(strings.Fields(o.ask("GET", "/trends?"+q, "").Body.String()), " ")
	}
	body := get("")
	for _, want := range []string{"between 20:00 and 20:59 are the slowest: 60% below", `>203.0.113.0/24</a></th><td class="n">16</td>`, ">Home</a>", "few tests", "1 result that didn't add up is left out", "Firefox, Linux", `style="width: 100%"`, `style="width: 40%"`} {
		if !strings.Contains(body, want) {
			t.Errorf("lacks %q", want)
		}
	}
	if strings.Contains(body, "slowest day") || strings.Contains(body, "9000") {
		t.Error("says too much")
	}
	if !strings.Contains(get("zone=2"), "between 22:00 and 22:59") || !strings.Contains(get("zone=5.5"), "between 01:00 and 01:59") {
		t.Error("the time difference is ignored")
	}
	for _, bad := range []string{"zone=x", "zone=NaN", "zone=15", "from=x"} {
		if w := o.ask("GET", "/trends?"+bad, ""); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", bad, w.Code)
		}
	}
	if body := get("to=2020-01-01"); !strings.Contains(body, "There are no results") {
		t.Error("nothing to show, and it doesn't say so")
	}
}

func TestOwnersPagesWithoutALog(t *testing.T) {
	c := Config{SiteName: "x"}
	dir := t.TempDir()
	if err := c.openData(dir, 0, 500, "full", 3, ":9090", testPassword); err != nil {
		t.Fatal(err)
	}
	ask := func(method, path, form string, password bool, more ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(form))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		if password {
			r.SetBasicAuth("", testPassword)
		}
		for i := 0; i < len(more); i += 2 {
			r.Header.Set(more[i], more[i+1])
		}
		w := httptest.NewRecorder()
		ownersPages(newRegistry(Limits{}), c, testPassword).ServeHTTP(w, r)
		return w
	}
	for path, want := range map[string]int{"/": 200, "/blocks": 200, "/links": 200, "/tests": 404, "/trends": 404, "/names": 404} {
		if w := ask("GET", path, "", true); w.Code != want {
			t.Errorf("%s: %d", path, w.Code)
		}
		if w := ask("GET", path, "", false); path != "/" && w.Code != 401 {
			t.Errorf("%s without the password: %d", path, w.Code)
		}
	}
	if !strings.Contains(ask("GET", "/", "", false).Body.String(), `href="/blocks"`) {
		t.Error("the status page doesn't lead there")
	}
	form := "address=203.0.113.7&days=7&reason=%3Cscript%3E"
	if w := ask("POST", "/blocks", form, true, "Sec-Fetch-Site", "cross-site"); w.Code != 403 || len(c.Blocks.now()) != 0 {
		t.Errorf("another website: %d", w.Code)
	}
	if ask("POST", "/blocks", form, true); len(c.Blocks.now()) != 1 || strings.Contains(ask("GET", "/blocks", "", true).Body.String(), "<script") {
		t.Errorf("blocks: %v", c.Blocks.now())
	}
	// Taking the password away keeps the blocks.
	var d Config
	if d.openData(dir, 0, 500, "full", 0, "", ""); d.Blocks == nil || len(d.Blocks.now()) != 1 {
		t.Error("blocks ended with the password")
	}
	ask("POST", "/blocks/delete", "range=203.0.113.7/32", true)
	code, _, _, _ := c.Links.add(packed, time.Now())
	if w := ask("POST", "/links/delete", "link=https://x.example/r/"+code, true); w.Code != 303 || len(c.Links.now()) != 0 || len(c.Blocks.now()) != 0 {
		t.Errorf("%d, left %v %v", w.Code, c.Links.now(), c.Blocks.now())
	}
	if w := ask("POST", "/links/delete", "link=nope", true); w.Code != 404 {
		t.Errorf("no such link: %d", w.Code)
	}
}

func TestDataSettings(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	os.WriteFile(file, nil, 0o600)
	for _, tc := range []struct {
		dir            string
		log, links     int
		page, password string
		ok             bool
	}{
		{"", 0, 0, "", "", true}, {"", 0, 0, ":9", testPassword, true}, {file, 0, 0, "", "", true}, {t.TempDir(), 0, 365, "", "", true},
		{"", 5, 0, "", "", false}, {"", 0, 5, "", "", false}, {file, 0, 5, "", "", false}, {t.TempDir(), 0, 366, "", "", false}, {t.TempDir(), 0, -1, "", "", false}, {t.TempDir(), 0, 0, ":9", "short", false},
	} {
		c := Config{}
		err := c.openData(tc.dir, tc.log, 500, "full", tc.links, tc.page, tc.password)
		c.Log.close(time.Second)
		if (err == nil) != tc.ok {
			t.Errorf("%+v: %v", tc, err)
		}
	}
}

func TestPolicyOnBlocksAndLinks(t *testing.T) {
	page, err := os.ReadFile("../web/privacy.html")
	if err != nil {
		t.Fatal(err)
	}
	files := fstest.MapFS{"privacy.html": {Data: page}}
	policy := func(c Config) string {
		_, _, body := serve(t, c, files).do("GET", "/privacy", nil)
		return body
	}
	b, _ := openBlocks(t.TempDir())
	l, _ := openLinks(t.TempDir(), 1)
	const mayBlock, stores = "we may block it, so that", "It is deleted after 1 day,"
	if body := policy(Config{}); strings.Contains(body, mayBlock) || strings.Contains(body, "short link") {
		t.Error("tells of what is off")
	}
	if body := policy(Config{Blocks: b}); !strings.Contains(body, mayBlock) || !strings.Contains(body, "to a result, unless we block it") {
		t.Error("blocks aren't told")
	}
	if body := policy(Config{Links: l}); !strings.Contains(body, stores) || !strings.Contains(body, "We don't keep your test results, unless you make a short link to one.") {
		t.Error("short links aren't told")
	}
}
