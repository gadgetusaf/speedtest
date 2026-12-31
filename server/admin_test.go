package main

import (
	"encoding/csv"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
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
	if !strings.Contains(o.ask("GET", "/tests", "").Body.String(), "doesn&#39;t add up") && !strings.Contains(o.ask("GET", "/tests", "").Body.String(), "<td>doesn't add up") {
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
