package main

import (
	"context"
	"encoding/csv"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
)

const testPassword = "correct horse battery"

type owner struct {
	t *testing.T
	l *testLog
	n *names
	h http.Handler
}

func newOwner(t *testing.T, rs ...record) owner {
	l := newLog(t, "full")
	l.write(rs, time.Now())
	n, err := openNames(l.dir)
	if err != nil {
		t.Fatal(err)
	}
	a := newAdmin(Config{Log: l, Names: n, SiteName: "Site"}, testPassword)
	a.pause = time.Millisecond
	return owner{t, l, n, a.handler()}
}

func (o owner) ask(method, path, body string, headers ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.SetBasicAuth("me", testPassword)
	if body != "" {
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	for i := 0; i < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	w := httptest.NewRecorder()
	o.h.ServeHTTP(w, r)
	return w
}

func today(back int) string { return time.Now().UTC().AddDate(0, 0, -back).Format(time.DateOnly) }

func measured(r record, down float64) record {
	up := 10.0
	r.End, r.Sent, r.Received = endFinished, int64(down*1.3e6), 13e6
	r.Result = &result{Ping: &latency{Median: 12, Min: 10, Max: 20, Count: 20}, Download: &down, Upload: &up, DownloadCurve: []float64{1, down}, UploadCurve: []float64{10}}
	return r
}

func TestAdminPassword(t *testing.T) {
	o := newOwner(t, at(today(0), "one"))
	for _, path := range []string{"/tests", "/tests/one", "/tests.csv", "/tests.jsonl", "/tests/delete?id=one"} {
		for name, set := range map[string]func(*http.Request){
			"none": func(*http.Request) {}, "wrong": func(r *http.Request) { r.SetBasicAuth("me", "nope") },
			"empty": func(r *http.Request) { r.SetBasicAuth("", "") }, "swapped": func(r *http.Request) { r.SetBasicAuth(testPassword, "") },
		} {
			r := httptest.NewRequest("GET", path, nil)
			set(r)
			w := httptest.NewRecorder()
			if o.h.ServeHTTP(w, r); w.Code != http.StatusUnauthorized || w.Header().Get("WWW-Authenticate") == "" || strings.Contains(w.Body.String(), "one") {
				t.Errorf("%s, password %s: %d", path, name, w.Code)
			}
		}
		if w := o.ask("GET", path, ""); w.Code != http.StatusOK {
			t.Errorf("%s: %d %s", path, w.Code, w.Body)
		}
	}
	// Status and metrics stay open, as before; the public site has none of it.
	c := Config{Log: o.l, Names: o.n, SiteName: "Site"}
	pages := ownersPages(newRegistry(Limits{}), c, testPassword)
	for path, want := range map[string]int{"/": 200, "/metrics": 200, "/tests": 401, "/tests/one": 401, "/tests.csv": 401, "/tests.jsonl": 401} {
		w := httptest.NewRecorder()
		if pages.ServeHTTP(w, httptest.NewRequest("GET", path, nil)); w.Code != want {
			t.Errorf("private %s: %d", path, w.Code)
		}
	}
	public := serve(t, c, nil)
	for _, path := range []string{"/tests", "/tests/one", "/tests.csv", "/tests.jsonl", "/tests/delete?id=one"} {
		if status, _, _ := public.do("GET", path, nil); status != http.StatusNotFound {
			t.Errorf("public %s: %d", path, status)
		}
	}
}

func TestAdminFindsANumber(t *testing.T) {
	const number = "ABCDEFGHIJKLMNOPQRSTUVWX27"
	o := newOwner(t, at(today(0), "one"), at(today(3), number))
	for _, typed := range []string{number, strings.ToLower(number), "  ABCDE FGHIJ-KLMNO\u00a0PQRST UVWX27.\n", "\u200babcdefghijklmnopqrstuvwx27"} {
		w := o.ask("GET", "/tests/find?number="+url.QueryEscape(typed), "")
		if w.Code != http.StatusSeeOther || w.Header().Get("Location") != "/tests/"+number {
			t.Fatalf("%q: %d %s", typed, w.Code, w.Header().Get("Location"))
		}
	}
	if w := o.ask("GET", "/tests/"+number, ""); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), number) {
		t.Errorf("the record: %d", w.Code)
	}
	for _, typed := range []string{"", "one", number + "A", number[:25] + "1", "../names", "<b>"} {
		if w := o.ask("GET", "/tests/find?number="+url.QueryEscape(typed), ""); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "a record number") {
			t.Errorf("%q: %d", typed, w.Code)
		}
	}
	if w := o.ask("GET", "/tests/"+strings.Repeat("A", 26), ""); w.Code != http.StatusNotFound || !strings.Contains(w.Body.String(), "may have been deleted, as all are after 30 days") {
		t.Errorf("unknown: %d %s", w.Code, w.Body)
	}
	if w := o.ask("GET", "/tests", ""); !strings.Contains(w.Body.String(), `action="/tests/find"`) {
		t.Error("the list has no field for it")
	}
}

func TestAdminGuessingIsSlow(t *testing.T) {
	a := newAdmin(Config{Log: newLog(t, "full"), Names: &names{&saved[label]{}}}, testPassword)
	for range cap(a.wrong) {
		a.wrong <- struct{}{} // as many are being answered already
	}
	try := func(password string) int {
		r := httptest.NewRequest("GET", "/tests", nil)
		r.SetBasicAuth("me", password)
		w := httptest.NewRecorder()
		a.handler().ServeHTTP(w, r)
		return w.Code
	}
	if got := try("nope"); got != http.StatusTooManyRequests {
		t.Errorf("wrong: %d", got)
	}
	if got := try(testPassword); got != http.StatusOK {
		t.Errorf("the owner is locked out: %d", got)
	}
}

func TestAdminSearch(t *testing.T) {
	phone := measured(at(today(1), "phone", "203.0.113.77"), 40)
	phone.Agent = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Version/19.0 Mobile Safari/604.1"
	desk := measured(at(today(0), "desk", "203.0.113.8"), 900)
	desk.Agent = "Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0"
	old := measured(at(today(20), "old", "2001:db8::1"), 5)
	stopped := at(today(0), "stopped", "198.51.100.1")
	stopped.End = endStopped
	full := at(today(0), "full", "203.0.113.77")
	full.Kind, full.Reason, full.Count = kindRefused, "busy", 3
	o := newOwner(t, old, phone, desk, stopped, full)
	o.n.setName("203.0.113.77", "Home")
	month := "from=" + today(25)
	for q, want := range map[string]string{
		"": "stopped desk phone", month: "stopped desk phone old", "address=203.0.113.77": "phone", "address=HOME": "phone", "address=203.0.113.0/24": "desk phone", "address=203.0.113.7": "",
		month + "&address=2001:db8::/32": "old", "end=finished": "desk phone", "browser=edge": "desk", "browser=IPHONE": "phone", "slower=100": "phone", "kind=refused": "full", "kind=refused&end=stopped": "full",
		"kind=monitor": "", "to=" + today(1): "phone",
	} {
		var got []string
		body := o.ask("GET", "/tests?"+q, "").Body.String()
		for part := range strings.SplitSeq(body, `<tr><td><a href="/tests/`) {
			if id, _, ok := strings.Cut(part, `"`); ok && !strings.HasPrefix(part, "<!doctype") {
				got = append(got, id)
			}
		}
		if strings.Join(got, " ") != want {
			t.Errorf("%q: got %v, want %s", q, got, want)
		}
		if n := strings.Count(o.ask("GET", "/tests.jsonl?"+q, "").Body.String(), "\n"); n != len(got) {
			t.Errorf("%q: %d lines saved", q, n)
		}
	}
	for _, bad := range []string{"from=x", "to=2026-13-01", "from=2026-02-02&to=2026-02-01", "slower=-1", "slower=NaN", "slower=fast"} {
		if w := o.ask("GET", "/tests?"+bad, ""); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", bad, w.Code)
		}
	}
	if body := o.ask("GET", "/tests/phone", "").Body.String(); !strings.Contains(body, "40 Mbps") || !strings.Contains(body, "203.0.113.77") || !strings.Contains(body, "Safari, iPhone") {
		t.Errorf("one record: %s", body)
	}
	if w := o.ask("GET", "/tests/none", ""); w.Code != http.StatusNotFound {
		t.Errorf("a missing record: %d", w.Code)
	}
}

func TestAdminPagesThroughMany(t *testing.T) {
	var rs []record
	for i := range 250 {
		rs = append(rs, at(today(i/200), fmt.Sprintf("n%03d", i)))
	}
	o := newOwner(t, rs...)
	seen := map[string]int{}
	for page, want := range map[int]int{1: 100, 2: 100, 3: 50, 4: 0} {
		body := o.ask("GET", fmt.Sprintf("/tests?page=%d", page), "").Body.String()
		got := strings.Count(body, `<tr><td><a href="/tests/`)
		for i := range 250 {
			seen[fmt.Sprintf("n%03d", i)] += strings.Count(body, fmt.Sprintf(`"/tests/n%03d"`, i))
		}
		if got != want || strings.Contains(body, ">Older<") != (page < 3) || strings.Contains(body, ">Newer<") != (page > 1) {
			t.Errorf("page %d: %d rows", page, got)
		}
	}
	for id, n := range seen {
		if n != 1 {
			t.Errorf("%s shown %d times", id, n)
		}
	}
}

func TestAdminHostileVisitor(t *testing.T) {
	r := measured(at(today(0), "evil", "203.0.113.1"), 50)
	r.Agent = `=HYPERLINK("http://evil","x")<script>alert(1)</script>`
	r.Sent = 1000
	o := newOwner(t, r)
	for _, path := range []string{"/tests", "/tests/evil", "/tests?address=%22%3E%3Cscript%3E", "/tests?browser=%22%3E%3Cscript%3E"} {
		w := o.ask("GET", path, "")
		if strings.Contains(w.Body.String(), "<script") || !strings.Contains(w.Header().Get("Content-Security-Policy"), "default-src 'none'") {
			t.Errorf("%s runs a visitor's script", path)
		}
	}
	if !strings.Contains(o.ask("GET", "/tests", "").Body.String(), "doesn&#39;t add up") && !strings.Contains(o.ask("GET", "/tests", "").Body.String(), ">doesn't add up</span>") {
		t.Error("a made-up speed isn't marked")
	}
	rows, err := csv.NewReader(o.ask("GET", "/tests.csv", "").Body).ReadAll()
	if err != nil || len(rows) != 2 || len(rows[0]) != len(rows[1]) || rows[1][6] != "'"+r.Agent || rows[1][20] != "yes" {
		t.Errorf("csv: %v %q", err, rows)
	}
}

func TestAdminDelete(t *testing.T) {
	refused := at(today(0), "refused", "203.0.113.1")
	refused.Kind = kindRefused
	o := newOwner(t, at(today(9), "a", "203.0.113.1"), at(today(0), "b", "203.0.113.1"), refused, at(today(0), "c", "203.0.113.10"), at(today(0), "d", "10.0.0.1"))
	ids := func() (s string) {
		for _, f := range o.l.list() {
			o.l.read(f.day, func(r record) bool { s += r.ID + " "; return true })
		}
		return
	}
	if body := o.ask("GET", "/tests/delete?address=203.0.113.1", "").Body.String(); !strings.Contains(body, "Delete 3 records from 203.0.113.1?") || ids() != "a b refused c d " {
		t.Errorf("asking: %s; left %s", body, ids())
	}
	form := url.Values{"address": {"203.0.113.1"}}.Encode()
	if w := o.ask("POST", "/tests/delete", form, "Sec-Fetch-Site", "cross-site"); w.Code != http.StatusForbidden || ids() != "a b refused c d " {
		t.Errorf("another website: %d", w.Code)
	}
	if w := o.ask("POST", "/tests/delete", ""); w.Code != http.StatusBadRequest || ids() != "a b refused c d " {
		t.Errorf("nothing chosen: %d, left %s", w.Code, ids())
	}
	if w := o.ask("POST", "/tests/delete", form); !strings.Contains(w.Body.String(), "Deleted 3 records") || ids() != "c d " {
		t.Errorf("deleting: %s; left %s", w.Body, ids())
	}
	if o.ask("POST", "/tests/delete", "id=d"); ids() != "c " {
		t.Errorf("left %s", ids())
	}
}

func TestAdminSaysWhatItDid(t *testing.T) {
	o := newOwner(t, measured(at(today(0), "one", "203.0.113.7"), 40))
	for _, c := range []struct{ path, form, to, says string }{
		{"/names", "address=203.0.113.7&name=Home", "/names?done=name", "Name saved."},
		{"/tests/one/note", "note=slow", "/tests/one?done=note", "Note saved."},
		{"/tests/one/note", "note=+", "/tests/one?done=no-note", "Note deleted."},
		{"/names", "address=203.0.113.7&name=&back=one", "/tests/one?done=no-name", "Name deleted."},
	} {
		w := o.ask("POST", c.path, c.form)
		if to := w.Header().Get("Location"); w.Code != http.StatusSeeOther || to != c.to {
			t.Errorf("%s %s: %d to %q", c.path, c.form, w.Code, to)
		}
		if body := o.ask("GET", c.to, "").Body.String(); !strings.Contains(body, `role="status">`+c.says) {
			t.Errorf("%s doesn't say %q", c.to, c.says)
		}
	}
	for _, path := range []string{"/names", "/names?done=%3Cb%3Eevil", "/tests/one"} {
		if strings.Contains(o.ask("GET", path, "").Body.String(), `role="status"`) {
			t.Errorf("%s says that something was done", path)
		}
	}
}

func TestAdminShortcuts(t *testing.T) {
	o := newOwner(t, measured(at(today(0), "one", "203.0.113.7"), 40))
	o.n.setName("203.0.113.7", "Home")
	body := o.ask("GET", "/tests?address=home&slower=50", "").Body.String()
	for _, want := range []string{">Today</a>", `aria-current="true">Last 7 days</a>`, "Last 30 days", "slower=50&amp;to=" + today(0), "<details open>", "Page 1 of 1"} {
		if !strings.Contains(body, want) {
			t.Errorf("lacks %q", want)
		}
	}
	// Deleting goes by address, so a name would find nothing.
	if strings.Contains(body, "Delete everything from") || !strings.Contains(o.ask("GET", "/tests?address=203.0.113.7", "").Body.String(), "Delete everything from 203.0.113.7") {
		t.Error("deleting is offered for the wrong thing")
	}
	if body := o.ask("GET", "/trends", "").Body.String(); !strings.Contains(body, `aria-current="true">Last 30 days</a>`) {
		t.Error("the trends don't mark their month")
	}
	if body := o.ask("GET", "/trends?address=home", "").Body.String(); !strings.Contains(body, "<dt>Results</dt><dd>1</dd>") {
		t.Error("the trends don't know a name")
	}
	for seconds, want := range map[float64]string{17.5: "17.5 s", 119: "119 s", 120: "2 min", 3600: "1 h 0 min"} {
		if got := lasted(seconds); got != want {
			t.Errorf("%v seconds: %q, want %q", seconds, got, want)
		}
	}
	if smallSize(0) != "0 MB" || smallSize(20_000) != "<1 MB" || smallSize(5e6) != "5 MB" {
		t.Error("a little data is shown wrongly")
	}
}

func TestStatusShowsTheLog(t *testing.T) {
	o := newOwner(t, at(today(2)))
	o.l.dropped.Store(4)
	g := newRegistry(Limits{})
	g.log, g.ownerPage = o.l, "/tests"
	get := func(path string) string {
		w := httptest.NewRecorder()
		privateHandler(g, "x").ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w.Body.String()
	}
	if body := get("/"); !strings.Contains(body, today(2)) || !strings.Contains(body, `href="/tests"`) || !strings.Contains(body, "<td>4</td>") {
		t.Error(body)
	}
	if body := get("/metrics"); !strings.Contains(body, "speedtest_log_dropped_total 4\n") {
		t.Error(body)
	}
}

// With SECUREADMIN a proxy does the signing in, so nothing here asks for a password.
func TestAdminWithoutPassword(t *testing.T) {
	for _, password := range []string{"", "short", testPassword} { // one that is set isn't used
		c := Config{OpenAdmin: true, MaxHomes: 5, Operator: "Me", Contact: "me@example.com"}
		if err := c.openData(t.TempDir(), 7, 500, "full", 7, ":9090", password); err != nil {
			t.Fatalf("password %q: %v", password, err)
		}
		defer c.Log.close(time.Second)
		defer c.Homes.close()
		pages := ownersPages(newRegistry(Limits{}), c, password)
		ask := func(method, path, site string) *httptest.ResponseRecorder {
			w, r := httptest.NewRecorder(), httptest.NewRequest(method, path, strings.NewReader("address=203.0.113.9&days=7"))
			r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			r.Header.Set("Sec-Fetch-Site", site)
			pages.ServeHTTP(w, r)
			return w
		}
		for _, path := range []string{"/", "/tests", "/tests.csv", "/trends", "/names", "/blocks", "/links", "/homes"} {
			if w := ask("GET", path, "none"); w.Code != http.StatusOK {
				t.Errorf("%s with password %q: %d", path, password, w.Code)
			}
		}
		if body := ask("GET", "/", "none").Body.String(); !strings.Contains(body, `href="/tests"`) || strings.Contains(body, "need the password") {
			t.Error("the status page is wrong about the other pages")
		}
		// Another site must still not be able to act through the owner's browser.
		if w := ask("POST", "/blocks", "cross-site"); w.Code != http.StatusForbidden || len(c.Blocks.now()) != 0 {
			t.Errorf("another site blocked an address: %d", w.Code)
		}
		if w := ask("POST", "/blocks", "same-origin"); w.Code >= 400 || len(c.Blocks.now()) != 1 {
			t.Errorf("the owner can't block an address: %d", w.Code)
		}
	}
}

func TestReadSwitch(t *testing.T) {
	for v, want := range map[string]string{"": "false", "0": "false", "false": "false", "1": "true", "true": "true", "yes": "error", "2": "error", " 1": "error"} {
		t.Setenv("SECUREADMIN", v)
		on, err := readSwitch("SECUREADMIN")
		if got := fmt.Sprint(on); err == nil && got != want || err != nil && want != "error" {
			t.Errorf("%q: %v, %v", v, on, err)
		}
	}
}

func TestAdminWrongFilters(t *testing.T) {
	o := newOwner(t, measured(at(today(0), "one", "203.0.113.7"), 12))
	for _, bad := range []string{"kind=all", "end=well", "slower=1,000", "slower=,5"} {
		for _, path := range []string{"/tests?", "/tests.csv?"} {
			if w := o.ask("GET", path+bad, ""); w.Code != http.StatusBadRequest {
				t.Errorf("%s%s: %d", path, bad, w.Code)
			}
		}
	}
	if body := o.ask("GET", "/tests?slower=12,5", "").Body.String(); !strings.Contains(body, `"/tests/one"`) {
		t.Error("a decimal comma isn't understood")
	}
	if body := o.ask("GET", "/trends?slower=5&browser=none&end=well", "").Body.String(); !strings.Contains(body, "<dt>Results</dt><dd>1</dd>") {
		t.Error("the trends use a filter that they don't show")
	}
	for s, want := range map[string]float64{"": 0, " 2 ": 2, "+5:30": 5.5, "-3:30": -3.5, "-0:30": -0.5, "5,5": 5.5, "5.75": 5.75} {
		if got, err := readZone(s); err != nil || got != want {
			t.Errorf("zone %q: %v, %v", s, got, err)
		}
	}
	for _, bad := range []string{"5:3", "5:60", "5.5:30", "5:-1", ":30", "14:30", "-12:30", "x:30", "NaN:30", "Inf"} {
		if got, err := readZone(bad); err == nil {
			t.Errorf("zone %q: %v", bad, got)
		}
	}
	if body := o.ask("GET", "/tests?address=ofice", "").Body.String(); !strings.Contains(body, "“ofice” isn&#39;t an address") {
		t.Error("a misspelled name looks like a visitor without tests")
	}
	o.l.form = "short"
	if body := o.ask("GET", "/tests?address=198.51.100.7", "").Body.String(); !strings.Contains(body, "Search for 198.51.100.0/24 instead") {
		t.Error("a whole address can't be found in a log of short ones, and it doesn't say so")
	}
	if body := o.ask("GET", "/tests?address=198.51.100.0/24", "").Body.String(); strings.Contains(body, "instead") {
		t.Error("the right search is corrected too")
	}
}

// A visitor can make up a speed, but not what is typical.
func TestAdminTypicalLeavesOutTheMadeUp(t *testing.T) {
	made := measured(at(today(0), "made", "203.0.113.8"), 9000)
	made.Sent = 5
	o := newOwner(t, measured(at(today(0), "one", "203.0.113.7"), 40), made)
	if body := o.ask("GET", "/tests", "").Body.String(); !strings.Contains(body, "<dt>With a result</dt><dd>2</dd>") || !strings.Contains(body, "<dt>Typical download</dt><dd>40 Mbps</dd>") {
		t.Error("a made-up speed counts as typical")
	}
	if body := o.ask("GET", "/tests?address=203.0.113.8", "").Body.String(); !strings.Contains(body, "<dt>With a result</dt><dd>1</dd>") || strings.Contains(body, "Typical download") {
		t.Error("only made-up speeds, and one is typical")
	}
}

func TestAdminFarPagesAndDays(t *testing.T) {
	o := newOwner(t, measured(at(today(1), "one", "203.0.113.7"), 40), measured(at(today(0), "two", "203.0.113.7"), 40))
	if body := o.ask("GET", "/tests?page=900", "").Body.String(); !strings.Contains(body, ">Newer<") || strings.Contains(body, "page=899") {
		t.Error("a page far too high leads through hundreds of empty ones")
	}
	// The log keeps 30 days: nothing is known of those before, and tomorrow hasn't come.
	body := o.ask("GET", "/tests?from=2020-01-01&to=2099-01-01", "").Body.String()
	if n := strings.Count(body, `<g class="bar">`); n != 30 || !strings.Contains(body, "from "+today(29)+" to "+today(0)) {
		t.Errorf("%d days in the chart", n)
	}
	old := measured(at(today(20), "old", "203.0.113.9"), 40)
	o.l.write([]record{old}, time.Now())
	if body := o.ask("GET", "/tests/old", "").Body.String(); !strings.Contains(body, "from="+today(20)+"&amp;address=203.0.113.9") {
		t.Error("the link to more tests from there doesn't even find this one")
	}
}

// Browsers count a new line in a note as one character, but send two.
func TestAdminNoteWithManyLines(t *testing.T) {
	o := newOwner(t, at(today(0), "one"))
	note := strings.Repeat("a\r\n", 249) + "ab"
	if w := o.ask("POST", "/tests/one/note", url.Values{"note": {note}}.Encode()); w.Code != http.StatusSeeOther {
		t.Fatalf("500 characters are too many: %d", w.Code)
	}
	if got := o.n.note("one"); got != strings.ReplaceAll(note, "\r\n", "\n") {
		t.Errorf("saved %q", got)
	}
}

func TestAdminSearchesNobodyWaitsFor(t *testing.T) {
	l := newLog(t, "full")
	l.write([]record{at(today(0), "one")}, time.Now())
	a := newAdmin(Config{Log: l, Names: &names{&saved[label]{}}}, testPassword)
	gone, leave := context.WithCancel(context.Background())
	leave()
	a.search <- struct{}{} // another search is running
	for _, path := range []string{"/tests", "/tests/one", "/trends", "/tests/delete?id=one"} {
		r := httptest.NewRequest("GET", path, nil).WithContext(gone)
		r.SetBasicAuth("me", testPassword)
		w := httptest.NewRecorder()
		if a.handler().ServeHTTP(w, r); w.Body.Len() != 0 { // and doesn't hang
			t.Errorf("%s searched for a browser that is gone", path)
		}
	}
	<-a.search
	n := 0
	if err := a.read(httptest.NewRequest("GET", "/", nil).WithContext(gone), today(0), func(record) bool { n++; return true }); err == nil || n != 0 {
		t.Errorf("read %d records for nobody: %v", n, err)
	}
	if len(a.search) != 0 {
		t.Error("a search kept its turn")
	}
}

// slowPage looks at whose turn it is while a page is being sent.
type slowPage struct {
	*httptest.ResponseRecorder
	a    *admin
	held bool
}

func (s *slowPage) Write(b []byte) (int, error) {
	s.held = s.held || len(s.a.search) > 0
	return s.ResponseRecorder.Write(b)
}

func TestAdminSlowPhoneHoldsNobodyUp(t *testing.T) {
	l := newLog(t, "full")
	l.write([]record{measured(at(today(0), "one", "203.0.113.7"), 40)}, time.Now())
	a := newAdmin(Config{Log: l, Names: &names{&saved[label]{}}}, testPassword)
	for _, path := range []string{"/tests", "/tests/one", "/trends", "/tests/delete?id=one"} {
		r := httptest.NewRequest("GET", path, nil)
		r.SetBasicAuth("me", testPassword)
		w := &slowPage{ResponseRecorder: httptest.NewRecorder(), a: a}
		if a.handler().ServeHTTP(w, r); w.Code != http.StatusOK || w.held {
			t.Errorf("%s: %d, still has its turn while it is sent: %v", path, w.Code, w.held)
		}
	}
}

// The port gives up on reading after a while. That must not look like a browser that left.
func TestAdminSearchOutlastsThePort(t *testing.T) {
	l := newLog(t, "full")
	l.write([]record{at(today(0), "one")}, time.Now())
	a := newAdmin(Config{Log: l, Names: &names{&saved[label]{}}, OpenAdmin: true}, "")
	s := httptest.NewUnstartedServer(a.handler())
	s.Config.ReadTimeout, s.Config.WriteTimeout = 200*time.Millisecond, 200*time.Millisecond
	s.Start()
	defer s.Close()
	a.search <- struct{}{}
	free := time.AfterFunc(600*time.Millisecond, func() { <-a.search })
	defer free.Stop()
	res, err := http.Get(s.URL + "/tests/one")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Errorf("%d", res.StatusCode)
	}
}

// Refusals are only written when their hour is over. Until then the owner has to find them too.
func TestAdminShowsThisHoursRefusals(t *testing.T) {
	o := newOwner(t)
	b, err := openBlocks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	o.h = newAdmin(Config{Log: o.l, Names: o.n, Blocks: b, SiteName: "Site"}, testPassword).handler()
	now := time.Now()
	for range 7 {
		o.l.addRefused(visitor{key: "203.0.113.7", address: "203.0.113.7", agent: "<script>"}, "hourly", now)
	}
	o.l.addRefused(visitor{key: "10.0.0.1", address: "10.0.0.1"}, "busy", now)
	const head, link = "This hour, still counting", `href="/blocks?address=203.0.113.7"`
	body := o.ask("GET", "/tests?kind=refused", "").Body.String()
	if !strings.Contains(body, head) || !strings.Contains(body, link) || !strings.Contains(body, `data-l="Times">7<`) || strings.Contains(body, "Nothing") || strings.Contains(body, "<script>") || strings.Contains(body, `href="/tests/"`) {
		t.Error(body)
	}
	if body := o.ask("GET", "/tests?kind=refused&address=10.0.0.1", "").Body.String(); !strings.Contains(body, head) || strings.Contains(body, link) {
		t.Error("the search doesn't apply to them")
	}
	for _, other := range []string{"/tests", "/tests?kind=refused&to=" + today(1), "/tests?kind=refused&page=2"} {
		if strings.Contains(o.ask("GET", other, "").Body.String(), head) {
			t.Errorf("shown at %s", other)
		}
	}

	const address = "address=203.0.113.7"
	if body := o.ask("GET", "/tests/delete?"+address, "").Body.String(); !strings.Contains(body, "Delete 1 record from 203.0.113.7?") {
		t.Errorf("asking: %s", body)
	}
	if body := o.ask("POST", "/tests/delete", address).Body.String(); !strings.Contains(body, "Deleted 1 record<") {
		t.Errorf("deleting: %s", body)
	}
	if rs := o.l.logged(t); len(rs) != 1 || rs[0].Address != "10.0.0.1" {
		t.Errorf("written at the end of the hour: %+v", rs)
	}
}

func TestAdminShowsOnlySomeOfManyRefusals(t *testing.T) {
	o := newOwner(t)
	for i := range perPage + 5 {
		o.l.addRefused(visitor{address: fmt.Sprintf("10.0.0.%d", i)}, "busy", time.Now())
	}
	body := o.ask("GET", "/tests?kind=refused", "").Body.String()
	if n := strings.Count(body, `class="address"`); n != perPage || !strings.Contains(body, "5 more aren't shown.") {
		t.Errorf("%d rows", n)
	}
}

// Two values had the key Older, and the address of a page stood for a day.
func TestAdminOlderPagesAndOlderAddresses(t *testing.T) {
	var rs []record
	for i := range 150 {
		rs = append(rs, at(today(0), fmt.Sprintf("n%03d", i)))
	}
	o := newOwner(t, rs...)
	if body := o.ask("GET", "/tests", "").Body.String(); strings.Contains(body, "records up to") || !strings.Contains(body, ">Older<") {
		t.Error("with a second page and nothing older")
	}
	day := today(3)
	o.l.form = "short"
	o.l.older.Store(&day)
	for page, more := range map[int]bool{1: true, 2: false} {
		body := o.ask("GET", fmt.Sprintf("/tests?page=%d", page), "").Body.String()
		if !strings.Contains(body, "records up to "+day+" were") || strings.Contains(body, ">Older<") != more {
			t.Errorf("page %d with older records", page)
		}
	}
}

func TestAdminChartOfALongTest(t *testing.T) {
	curve := func(n int) []float64 { return slices.Repeat([]float64{50}, n) }
	usual, long := measured(at(today(0), "usual"), 50), measured(at(today(0), "long"), 50)
	usual.Result.DownloadCurve = curve(21)
	long.Result.DownloadCurve, long.Result.UploadCurve = curve(21), curve(26)
	o := newOwner(t, usual, long)
	for id, want := range map[string][]string{
		"usual": {"Speed over 10 seconds", "<span>5 s</span><span>10 s</span>", `720.0,0.0"`},
		"long":  {"Speed over 12.5 seconds", "<span>6.25 s</span><span>12.5 s</span>", `576.0,0.0"`, `691.2,0.0 720.0,0.0"`},
	} {
		body := o.ask("GET", "/tests/"+id, "").Body.String()
		for _, w := range want {
			if !strings.Contains(body, w) {
				t.Errorf("%s lacks %s", id, w)
			}
		}
	}
}
