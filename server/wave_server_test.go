package main

import (
	"bytes"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// said catches what the server's own log says.
type said struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *said) Write(b []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(b)
}

func (s *said) count(text string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return strings.Count(s.b.String(), text)
}

func listen4(t *testing.T) *said {
	s := &said{}
	old := log.Writer()
	log.SetOutput(s)
	t.Cleanup(func() { log.SetOutput(old) })
	return s
}

func lastUsed(t *testing.T, dir string, at time.Time) {
	t.Helper()
	path := filepath.Join(dir, totalsName)
	if err := os.WriteFile(path, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
}

func TestLinksOfADay(t *testing.T) {
	l, err := openLinks(t.TempDir(), 30)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	for range 3 {
		l.add(packed, now.AddDate(0, 0, -2))
	}
	kept, _, _, _ := l.add(packed, now)
	l.change(func(m map[string]link) error { // as an older version saved it
		m["old"] = link{Result: packed, Until: now.Add(time.Hour)}
		return nil
	})
	o := owner{t: t, h: newAdmin(Config{Links: l}, testPassword).handler()}
	day := today(2)
	body := o.ask("GET", "/links", "").Body.String()
	for _, want := range []string{"<td>" + day + `</td><td class="n" data-l="Links">3</td>`, `<td>Not known</td><td class="n" data-l="Links">1</td>`} {
		if !strings.Contains(body, want) {
			t.Errorf("lacks %q", want)
		}
	}
	if body := o.ask("POST", "/links/day", "day="+day).Body.String(); !strings.Contains(body, "Delete all 3 short links made on "+day+"?") || strings.Contains(body, "until you press") || len(l.now()) != 5 {
		t.Errorf("it doesn't ask first: %s", body)
	}
	if body := o.ask("POST", "/links/day", "day="+today(0)).Body.String(); !strings.Contains(body, "Delete 1 short link made on") || !strings.Contains(body, "until you press") {
		t.Errorf("today: %s", body)
	}
	if w := o.ask("POST", "/links/day", "day="+day+"&sure=yes", "Sec-Fetch-Site", "cross-site"); w.Code != http.StatusForbidden || len(l.now()) != 5 {
		t.Errorf("another website: %d", w.Code)
	}
	for _, form := range []string{"sure=yes", "day=2001-01-01&sure=yes"} {
		if w := o.ask("POST", "/links/day", form); w.Code != http.StatusNotFound || len(l.now()) != 5 {
			t.Errorf("%s: %d, %d left", form, w.Code, len(l.now()))
		}
	}
	if w := o.ask("POST", "/links/day", "day="+day+"&sure=yes"); w.Code != http.StatusSeeOther || len(l.now()) != 2 {
		t.Errorf("%d, %d left", w.Code, len(l.now()))
	}
	if o.ask("POST", "/links/day", "day=&sure=yes"); len(l.now()) != 1 || l.now()[kept].Result == "" {
		t.Errorf("left %v", l.now())
	}
}

func TestFullLinksAreSaidOnce(t *testing.T) {
	out := listen4(t)
	l, _ := openLinks(t.TempDir(), 30)
	now := time.Now()
	fill := func(n int) {
		l.change(func(m map[string]link) error {
			clear(m)
			for i := range n {
				m[fmt.Sprint(i)] = link{Until: now.Add(time.Hour)}
			}
			return nil
		})
	}
	const text = "the most there can be"
	o := owner{t: t, h: newAdmin(Config{Links: l}, testPassword).handler()}
	fill(maxLinks - 1)
	if l.sweep(now); out.count(text) != 0 || strings.Contains(o.ask("GET", "/links", "").Body.String(), "no room") {
		t.Error("said too soon")
	}
	l.add(packed, now)
	l.add(packed, now)
	l.sweep(now)
	if n := out.count(text); n != 1 || !strings.Contains(o.ask("GET", "/links", "").Body.String(), "no room") {
		t.Errorf("said %d times", n)
	}
	fill(maxLinks - 1)
	l.sweep(now)
	if l.add(packed, now); out.count(text) != 1 {
		t.Error("said again for one free place")
	}
	fill(10)
	l.sweep(now)
	fill(maxLinks)
	if l.sweep(now); out.count(text) != 2 {
		t.Error("not said when it filled up again")
	}
}

func TestANameOfARange(t *testing.T) {
	o := newOwner(t, at(today(0), "one", "203.0.113.7"))
	page := func() string { return o.ask("GET", "/tests/one", "").Body.String() }
	o.n.setName("203.0.113.0/24", "Office")
	if body := page(); !strings.Contains(body, `name="address" value="203.0.113.0/24"`) || !strings.Contains(body, "This name is for all of 203.0.113.0/24. To name only this address, enter 203.0.113.7") {
		t.Errorf("the form isn't about the range: %s", body)
	}
	if w := o.ask("POST", "/names", "address=203.0.113.7&name=&back=one"); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "203.0.113.7 has no name of its own") || len(o.n.now()) != 1 {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	o.n.setName("203.0.113.7", "Ann")
	if body := page(); !strings.Contains(body, `name="address" value="203.0.113.7"`) || strings.Contains(body, "This name is for all") {
		t.Error("the address has its own name, but the form is about the range")
	}
	o.ask("POST", "/names", "address=203.0.113.7&name=")
	if w := o.ask("POST", "/names", "address=203.0.113.0/24&name=&back=one"); w.Code != http.StatusSeeOther || len(o.n.now()) != 0 {
		t.Errorf("%d, left %v", w.Code, o.n.now())
	}
}

// Deleting one record mustn't go through the whole log: it leaves the other days' files alone.
func TestDeletingOneRecordTouchesOneDay(t *testing.T) {
	o := newOwner(t, at(today(3), "a", "203.0.113.1"), at(today(1), "b", "203.0.113.1"), at(today(1), "c", "203.0.113.1"))
	o.n.setNote(at(today(1), "b"), "slow")
	// Going through all days would also take out this half line.
	f, _ := os.OpenFile(o.l.path(today(3)), os.O_APPEND|os.O_WRONLY, 0o600)
	f.WriteString("{half\n")
	f.Close()
	if body := o.ask("GET", "/tests/delete?id=b", "").Body.String(); !strings.Contains(body, "Delete 1 record?") {
		t.Error(body)
	}
	if w := o.ask("GET", "/tests/delete?id=none", ""); w.Code != http.StatusNotFound {
		t.Errorf("asking for none: %d", w.Code)
	}
	if body := o.ask("POST", "/tests/delete", "id=b").Body.String(); !strings.Contains(body, "Deleted 1 record<") {
		t.Error(body)
	}
	if w := o.ask("POST", "/tests/delete", "id=b"); w.Code != http.StatusNotFound {
		t.Errorf("a second time: %d", w.Code)
	}
	raw := o.l.raw(t)
	if !strings.Contains(raw, "{half") || !strings.Contains(raw, `"id":"a"`) || !strings.Contains(raw, `"id":"c"`) || strings.Contains(raw, `"id":"b"`) || o.n.note("b") != "" {
		t.Errorf("left %s and %v", raw, o.n.now())
	}
}

func TestTrendsKnowTheTimeZone(t *testing.T) {
	zone, err := readTimeZone(" America/New_York ")
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"Local", "New York", "../etc", "+5"} {
		if _, err := readTimeZone(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	if none, err := readTimeZone(""); none != nil || err != nil {
		t.Errorf("without one: %v %v", none, err)
	}
	// 8 in the evening there, before and after the clocks change.
	var rs []record
	for i, start := range []string{"2026-10-31T00:10:00Z", "2026-11-03T01:10:00Z"} {
		for j := range 5 {
			r := measured(at("2026-10-31", fmt.Sprint("slow", i, j)), 40)
			r.Start, _ = time.Parse(time.RFC3339, start)
			rs = append(rs, r)
		}
	}
	for j := range 12 {
		r := measured(at("2026-11-02", fmt.Sprint("fast", j)), 100)
		rs = append(rs, r)
	}
	o := newOwner(t)
	o.l.write(rs, time.Date(2026, 11, 4, 0, 0, 0, 0, time.UTC))
	page := func(c Config, zone string) string {
		c.Log, c.Names = o.l, o.n
		p := owner{t: t, h: newAdmin(c, testPassword).handler()}
		return p.ask("GET", "/trends?from=2026-10-30&to=2026-11-04&zone="+url.QueryEscape(zone), "").Body.String()
	}
	in := page(Config{Zone: zone}, "")
	for _, want := range []string{"between 20:00 and 20:59", `<th scope="row">20:00</th><td class="n">10</td>`, "in the time zone America/New_York", `placeholder="America/New_York"`} {
		if !strings.Contains(in, want) {
			t.Errorf("lacks %q", want)
		}
	}
	for name, body := range map[string]string{"a typed difference": page(Config{Zone: zone}, "-5"), "none set": page(Config{}, "-5")} {
		if !strings.Contains(body, `<th scope="row">19:00</th><td class="n">5</td>`) || strings.Contains(body, "in the time zone") {
			t.Errorf("%s isn't used as it is", name)
		}
	}
	for name, body := range map[string]string{"0 typed": page(Config{Zone: zone}, "0"), "nothing": page(Config{}, "")} {
		if !strings.Contains(body, `<th scope="row">00:00</th><td class="n">5</td>`) {
			t.Errorf("%s isn't UTC", name)
		}
	}
}

// The Docker image has no time zones of its own.
func TestTimeZonesAreBuiltIn(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil || !strings.Contains(string(b), `_ "time/tzdata"`) {
		t.Error("without it the setting works everywhere but in Docker")
	}
}

func TestFuller(t *testing.T) {
	for _, tc := range []struct {
		address, form string
		want          bool
	}{
		{"203.0.113.7", "full", false}, {"203.0.113.7", "short", true}, {"203.0.113.0/24", "short", false}, {"2001:db8::1", "short", true}, {"2001:db8::/48", "short", false},
		{"203.0.113.7", "none", true}, {"203.0.113.0/24", "none", true}, {"unknown", "none", false}, {"unknown", "short", false}, {"", "none", false},
	} {
		if got := fuller(tc.address, tc.form); got != tc.want {
			t.Errorf("%q with %s: %v", tc.address, tc.form, got)
		}
	}
}

// A setting may be a mistake, so nothing is rewritten. But everybody is told for as long as it is there.
func TestOlderAddressesAreTold(t *testing.T) {
	out := listen4(t)
	for _, tc := range []struct{ form, policy string }{{"short", "Older records may still have your full IP address,"}, {"none", "Older records may still have your IP address, or the first part of it,"}} {
		dir := t.TempDir()
		l, err := openLog(dir, 30, 1e8, "full")
		if err != nil {
			t.Fatal(err)
		}
		r := at(today(2), "old", "203.0.113.7")
		r.Agent = `a "address":"b" browser`
		l.write([]record{r}, time.Now())
		before := l.raw(t)
		l.close(time.Second)

		if l, err = openLog(dir, 30, 1e8, tc.form); err != nil {
			t.Fatal(err)
		}
		fresh := at(today(0), "new", map[string]string{"short": "198.51.100.0/24"}[tc.form])
		fresh.Agent = r.Agent
		l.write([]record{fresh}, time.Now())
		eventually(t, "older addresses are found", func() bool { return l.olderDay() == today(2) })
		eventually(t, "the log says so", func() bool { return out.count("-log-addresses is "+tc.form+", but records up to "+today(2)) == 1 })
		if !strings.HasPrefix(l.raw(t), before) {
			t.Error("the old record was changed")
		}
		n, _ := openNames(dir)
		c := Config{Log: l, Names: n}
		o := owner{t, l, n, newAdmin(c, testPassword).handler()}
		visitor := serve(t, c, realPage(t))
		policy := func() string { _, _, body := visitor.do("GET", "/privacy", nil); return body }
		list := func() string { return o.ask("GET", "/tests", "").Body.String() }
		if body := policy(); !strings.Contains(body, tc.policy) || !strings.Contains(body, "contact us with the number of each record. If you don't have it, contact us with the IP address") {
			t.Errorf("%s: the policy is silent", tc.form)
		}
		if body := list(); !strings.Contains(body, "records up to "+today(2)) || !strings.Contains(body, `<input name="address"`) {
			t.Errorf("%s: the owner isn't told, or can't search", tc.form)
		}
		if body := o.ask("GET", "/tests?address=203.0.113.7", "").Body.String(); !strings.Contains(body, "/tests/old") {
			t.Errorf("%s: the old record can't be found", tc.form)
		}
		// What the README says to do.
		o.ask("POST", "/tests/delete", "address=0.0.0.0/0")
		eventually(t, "nothing older is left", func() bool { return !l.mayHoldOlder() })
		if strings.Contains(policy(), "Older records") || strings.Contains(list(), "records up to") {
			t.Errorf("%s: still told after they are gone", tc.form)
		}
		if left := l.raw(t); strings.Contains(left, "203.0.113.7") || tc.form == "none" && !strings.Contains(left, `"id":"new"`) {
			t.Errorf("%s: left %s", tc.form, left)
		}
		l.close(time.Second)
	}
}

func TestThePolicyTellsOfNamesWithoutAddresses(t *testing.T) {
	l := newLog(t, "none")
	n, _ := openNames(l.dir)
	c := serve(t, Config{Log: l, Names: n}, realPage(t))
	const text = "We may give an address a name"
	if _, _, body := c.do("GET", "/privacy", nil); strings.Contains(body, text) {
		t.Error("there are no names")
	}
	n.setName("203.0.113.7", "Office")
	if _, _, body := c.do("GET", "/privacy", nil); !strings.Contains(body, text) {
		t.Error("the names that are left aren't told")
	}
}

func TestOddClock(t *testing.T) {
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		last time.Duration // before now
		odd  bool
	}{{0, false}, {47 * time.Hour, false}, {49 * time.Hour, true}, {-30 * time.Minute, false}, {-2 * time.Hour, true}} {
		dir := t.TempDir()
		lastUsed(t, dir, now.Add(-tc.last))
		c := checkClock(dir, now)
		if got := c.odd(now); got != tc.odd {
			t.Errorf("last used %v before: %v", tc.last, got)
		}
		if c.odd(now.Add(time.Hour)) {
			t.Errorf("last used %v before: what was promised isn't deleted", tc.last)
		}
	}
	if checkClock(t.TempDir(), now).odd(now) {
		t.Error("a new folder has nothing to compare with")
	}
	// The clock was set right a minute after the start.
	dir, started := t.TempDir(), time.Now()
	lastUsed(t, dir, started.AddDate(3, 0, 0))
	c := checkClock(dir, started)
	if c.last = started; c.odd(started.Add(time.Minute)) {
		t.Error("still waits with a clock that is right")
	}
}

// Both can't be undone, and the clock is right again a minute later.
func TestAWrongClockDeletesNothingAtOnce(t *testing.T) {
	out := listen4(t)
	now := time.Now()
	for name, last := range map[string]time.Time{"ahead": now.AddDate(-3, 0, 0), "behind": now.AddDate(50, 0, 0)} {
		dir := t.TempDir()
		day := last.UTC().Format(time.DateOnly)
		file := filepath.Join(dir, "tests-"+day+".jsonl")
		os.WriteFile(file, []byte(`{"v":1,"id":"x"}`+"\n"), 0o600)
		until := last.AddDate(0, 0, 5).UTC().Truncate(time.Second)
		writeWhole(filepath.Join(dir, linksFile), map[string]link{"aaaaaaaa": {Result: packed, Until: until}})
		writeWhole(filepath.Join(dir, "blocks.json"), map[string]block{"203.0.113.7/32": {Until: until}})
		writeWhole(filepath.Join(dir, namesFile), map[string]label{notePrefix + "x": {"note", day}})
		lastUsed(t, dir, last)
		c := Config{Operator: "Ann", Contact: "a@example.com"}
		if err := c.openData(dir, 30, 500, "full", 10, ":9090", testPassword); err != nil {
			t.Fatal(err)
		}
		defer c.Log.close(time.Second)
		c.sweepData(now.Add(30 * time.Minute))
		c.Log.expire(now.Add(30 * time.Minute))
		if _, err := os.Stat(file); err != nil || !c.Links.now()["aaaaaaaa"].Until.Equal(until) || len(c.Blocks.now()) != 1 || len(c.Names.now()) != 1 {
			t.Errorf("%s: something was deleted or cut short at once", name)
		}
		if out.count("warning: the clock says") == 0 {
			t.Errorf("%s: nobody is told", name)
		}
		c.sweepData(now.Add(61 * time.Minute))
		c.Log.expire(now.Add(61 * time.Minute))
		_, err := os.Stat(file)
		if name == "ahead" && (err == nil || len(c.Links.now())+len(c.Blocks.now())+len(c.Names.now()) != 0) {
			t.Error("after an hour the old things are still there")
		}
		if name == "behind" && !c.Links.now()["aaaaaaaa"].Until.Before(until) {
			t.Error("a link that ends too late stays")
		}
	}
}

// The first start must not stamp the totals with the wrong time, or the second finds nothing odd.
func TestAWrongClockStaysOddOverRestarts(t *testing.T) {
	stopped := make(chan struct{})
	close(stopped)
	for name, years := range map[string]int{"ahead": 3, "behind": -50} {
		dir := t.TempDir()
		now := time.Now()
		lastUsed(t, dir, now.AddDate(-years, 0, 0)) // as an older server left it
		for start := range 3 {
			if c := checkClock(dir, now); !c.odd(now) {
				t.Fatalf("%s: start %d finds nothing odd", name, start+1)
			}
			g := newRegistry(Limits{})
			if err := g.restore(dir, now); err != nil {
				t.Fatal(err)
			}
			g.keepTotals(dir, time.Hour, stopped)
		}
		// Each start runs for 15 minutes. What was promised to be deleted goes after an hour of them.
		starts := 0
		for ; starts < 10 && checkClock(dir, now).odd(now); starts++ {
			g := newRegistry(Limits{})
			g.restore(dir, now)
			now = now.Add(15 * time.Minute)
			writeWhole(filepath.Join(dir, totalsName), g.allTotals(now))
		}
		if starts != 4 {
			t.Errorf("%s: waited for %d starts of 15 minutes, want 4", name, starts)
		}
	}
}

func TestAClockThatIsRightAgain(t *testing.T) {
	dir, now := t.TempDir(), time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	save := func(at time.Time) {
		g := newRegistry(Limits{})
		if err := g.restore(dir, at); err != nil {
			t.Fatal(err)
		}
		writeWhole(filepath.Join(dir, totalsName), g.allTotals(at.Add(50*time.Minute)))
	}
	save(now)
	wrong := now.AddDate(1, 0, 0)
	save(wrong)
	if c := checkClock(dir, now.Add(time.Hour)); c.odd(now.Add(time.Hour)) || c.waited != 0 {
		t.Errorf("right again: %+v", c)
	}
	save(now.Add(time.Hour))
	if c := checkClock(dir, wrong); !c.odd(wrong.Add(59 * time.Minute)) {
		t.Error("wrong once more, and the time before counts against it")
	}
}

func TestTheDayGoesOnAfterAWrongClock(t *testing.T) {
	noon := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	for name, wrong := range map[string]time.Time{"behind": noon.AddDate(0, -2, 0), "a day ahead": noon.AddDate(0, 0, 1), "years ahead": noon.AddDate(3, 0, 0)} {
		dir := t.TempDir()
		start := func(at time.Time) *registry {
			g := newRegistry(Limits{DailyBytes: 1000})
			if err := g.restore(dir, at); err != nil {
				t.Fatal(err)
			}
			return g
		}
		save := func(g *registry, at time.Time) { writeWhole(filepath.Join(dir, totalsName), g.allTotals(at)) }
		g := start(noon)
		g.sent.Add(700)
		g.started.Add(2)
		save(g, noon)
		for range 2 { // and another restart before the clock is right
			g = start(wrong)
			if got := g.totals(wrong); got.today > 50 {
				t.Errorf("%s: the other day has %+v", name, got)
			}
			g.sent.Add(50)
			save(g, wrong.Add(time.Minute))
		}
		right := noon.Add(5 * time.Minute)
		if got := g.totals(right); got.today != 800 || got.startedToday != 2 {
			t.Errorf("%s, once it was set right: %+v", name, got)
		}
		if got := start(right).totals(right); got.today != 800 || got.startedToday != 2 {
			t.Errorf("%s, once it was right at a start: %+v", name, got)
		}
		// A new day is a new one, and an old one isn't kept forever.
		next := noon.AddDate(0, 0, 2)
		g = start(next)
		if got := g.totals(next); got.today != 0 {
			t.Errorf("%s: a new day began with %+v", name, got)
		}
		if all := g.allTotals(next.Add(2 * time.Hour)); all.Other.Day != "" {
			t.Errorf("%s: still keeps %+v", name, all.Other)
		}
	}
}
