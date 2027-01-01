package main

import (
	"bytes"
	"html"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"
)

var srvmonitorRulesDay = time.Date(2026, 3, 10, 0, 0, 0, 0, time.UTC)

func srvmonitorRulesGet(h http.Handler, method, path, body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
	return w
}

var srvmonitorRulesRow = regexp.MustCompile(`<tr><th scope="row">(.*?)</th><td>(.*?)</td></tr>`)

// srvmonitorRulesRows returns the status page and its rows, as label and text.
func srvmonitorRulesRows(t *testing.T, h http.Handler) (page string, labels []string, rows map[string]string) {
	t.Helper()
	w := srvmonitorRulesGet(h, "GET", "/", "")
	if w.Code != http.StatusOK || !strings.HasSuffix(strings.TrimSpace(w.Body.String()), "</html>") {
		t.Fatalf("status page: %d, or cut short:\n%s", w.Code, w.Body)
	}
	rows = map[string]string{}
	for _, m := range srvmonitorRulesRow.FindAllStringSubmatch(w.Body.String(), -1) {
		label := html.UnescapeString(m[1])
		labels = append(labels, label)
		rows[label] = html.UnescapeString(m[2])
	}
	return w.Body.String(), labels, rows
}

func srvmonitorRulesWant(t *testing.T, rows, want map[string]string) {
	t.Helper()
	for label, text := range want {
		if got, ok := rows[label]; !ok || got != text {
			t.Errorf("%s: got %q (present: %t), want %q", label, got, ok, text)
		}
	}
}

func srvmonitorRulesBegin(t *testing.T, g *registry, client string, now time.Time) string {
	t.Helper()
	id, no := g.begin(client, now)
	if no != nil {
		t.Fatalf("%s refused at %s: %+v", client, now, *no)
	}
	return id
}

func TestRulesSize_srvmonitor(t *testing.T) {
	for _, c := range []struct {
		name string
		n    int64
		want string
	}{
		{"rounds to the nearest MB", 1_600_000, "2 MB"},
		{"last whole MB", 999_499_999, "999 MB"},
		{"first GB", 1_000_000_000, "1.0 GB"},
		{"last tenth of a GB", 999_949_000_000, "999.9 GB"},
		{"first TB", 1_000_000_000_000, "1.00 TB"},
		{"TB have two decimals", 1_236_000_000_000, "1.24 TB"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := size(c.n); got != c.want {
				t.Errorf("size(%d) = %q, want %q", c.n, got, c.want)
			}
		})
	}
}

func TestRulesAge_srvmonitor(t *testing.T) {
	for _, c := range []struct {
		name string
		d    time.Duration
		want string
	}{
		{"a minute isn't over early", time.Minute - time.Nanosecond, "0 min"},
		{"last before an hour", time.Hour - time.Second, "59 min"},
		{"an hour", time.Hour, "1 h 0 min"},
		{"last before two days", 48*time.Hour - time.Second, "47 h 59 min"},
		{"two days", 48 * time.Hour, "2 days"},
		{"days are full days", 72*time.Hour - time.Second, "2 days"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := age(c.d); got != c.want {
				t.Errorf("age(%s) = %q, want %q", c.d, got, c.want)
			}
		})
	}
}

func TestRulesTotals_srvmonitor(t *testing.T) {
	noon := srvmonitorRulesDay.Add(12 * time.Hour)
	check := func(t *testing.T, got totals, active int, started, completed, unfinished int64) {
		t.Helper()
		if got.active != active || got.started != started || got.completed != completed || got.unfinished != unfinished {
			t.Errorf("active %d, started %d, completed %d, unfinished %d; want %d, %d, %d, %d",
				got.active, got.started, got.completed, got.unfinished, active, started, completed, unfinished)
		}
	}
	t.Run("a quiet test is running, then stopped", func(t *testing.T) {
		g := newRegistry(Limits{})
		srvmonitorRulesBegin(t, g, "a", noon)
		check(t, g.totals(noon.Add(idleAfter-1)), 1, 1, 0, 0)
		check(t, g.totals(noon.Add(idleAfter)), 0, 1, 0, 1)
	})
	t.Run("given up before the upload is not finished", func(t *testing.T) {
		g := newRegistry(Limits{})
		early, full := srvmonitorRulesBegin(t, g, "a", noon), srvmonitorRulesBegin(t, g, "b", noon)
		g.tests[early].sent.Add(5e6)
		g.tests[full].sent.Add(5e6)
		g.tests[full].received.Add(1)
		g.finish(early)
		g.finish(full)
		check(t, g.totals(noon), 0, 2, 1, 1)
	})
	t.Run("a swept test stays counted", func(t *testing.T) {
		g := newRegistry(Limits{})
		srvmonitorRulesBegin(t, g, "a", noon)
		g.sweep(noon.Add(testLife))
		check(t, g.totals(noon.Add(testLife)), 0, 1, 0, 1)
	})
	t.Run("the day turns at midnight UTC wherever the server is", func(t *testing.T) {
		g := newRegistry(Limits{})
		midnight := srvmonitorRulesDay.Add(24 * time.Hour)
		g.sweep(noon)
		srvmonitorRulesBegin(t, g, "a", noon)
		g.sent.Add(700)
		g.received.Add(50)
		west := time.FixedZone("west", -8*3600)
		if got := g.totals(midnight.Add(-1).In(west)); got.today != 750 || got.startedToday != 1 {
			t.Errorf("just before midnight: %d bytes and %d tests today, want 750 and 1", got.today, got.startedToday)
		}
		got := g.totals(midnight.In(west))
		if got.today != 0 || got.startedToday != 0 || got.sent != 700 || got.received != 50 || got.started != 1 {
			t.Errorf("at midnight: %+v, want nothing today and the totals kept", got)
		}
	})
	t.Run("a test just after midnight is one of today's", func(t *testing.T) {
		g := newRegistry(Limits{})
		midnight := srvmonitorRulesDay.Add(24 * time.Hour)
		g.sweep(midnight.Add(-30 * time.Second)) // main.go sweeps once a minute
		srvmonitorRulesBegin(t, g, "a", midnight.Add(10*time.Second))
		if got := g.totals(midnight.Add(20 * time.Second)).startedToday; got != 1 {
			t.Errorf("%d tests today, want 1", got)
		}
	})
}

func TestRulesStatusPage_srvmonitor(t *testing.T) {
	t.Run("without limits", func(t *testing.T) {
		g := newRegistry(Limits{})
		srvmonitorRulesBegin(t, g, "a", time.Now())
		page, _, rows := srvmonitorRulesRows(t, privateHandler(g, "x"))
		srvmonitorRulesWant(t, rows, map[string]string{"Running now": "1", "Data used today": "0 MB, no limit set"})
		if strings.Contains(page, "<progress") {
			t.Error("a progress bar without a limit to fill")
		}
	})
	for _, c := range []struct {
		name    string
		used    int64
		row     string
		percent string
	}{
		{"nothing used", 0, "0 MB of 2.0 GB (0%)", "0"},
		{"a byte short of the limit isn't 100%", 2e9 - 1, "2.0 GB of 2.0 GB (99%)", "99"},
		{"running tests go past it", 2.5e9, "2.5 GB of 2.0 GB (125%)", "125"},
	} {
		t.Run(c.name, func(t *testing.T) {
			g := newRegistry(Limits{DailyBytes: 2e9})
			g.sent.Add(c.used / 2) // both directions count
			g.received.Add(c.used - c.used/2)
			page, _, rows := srvmonitorRulesRows(t, privateHandler(g, "x"))
			srvmonitorRulesWant(t, rows, map[string]string{"Data used today": c.row})
			if want := `<progress max="100" value="` + c.percent + `"`; !strings.Contains(page, want) {
				t.Errorf("%d bytes used: page lacks %s", c.used, want)
			}
		})
	}
	t.Run("each refusal beside its own reason", func(t *testing.T) {
		g := newRegistry(Limits{})
		g.refused = map[string]int64{"busy": 11, "client_busy": 22, "hourly": 33, "daily": 44, "client_daily": 55}
		_, labels, rows := srvmonitorRulesRows(t, privateHandler(g, "x"))
		srvmonitorRulesWant(t, rows, map[string]string{
			"Refused: server full": "11", "Refused: too many at once from one visitor": "22",
			"Refused: visitor's hourly limit": "33", "Refused: daily data limit": "44",
			"Refused: visitor's daily data limit": "55",
		})
		n := 0
		for _, l := range labels {
			if strings.HasPrefix(l, "Refused: ") {
				n++
			}
		}
		if n != 5 {
			t.Errorf("%d kinds of refusal in %q, want 5", n, labels)
		}
	})
	t.Run("monitors, and data by direction", func(t *testing.T) {
		g := newRegistry(Limits{})
		g.openMonitor("a")
		release, _ := g.openMonitor("b")
		g.openMonitor("b")
		release()
		g.sent.Add(3e9)
		g.received.Add(4e6)
		_, _, rows := srvmonitorRulesRows(t, privateHandler(g, "x"))
		srvmonitorRulesWant(t, rows, map[string]string{
			"Drop monitors open": "2", "Data sent to visitors": "3.0 GB", "Data received": "4 MB", "Running now": "0",
		})
	})
	t.Run("a day later", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) { // begins at midnight UTC
			g := newRegistry(Limits{})
			h := privateHandler(g, "x")
			_, _, rows := srvmonitorRulesRows(t, h)
			srvmonitorRulesWant(t, rows, map[string]string{"Restarted": "0 min ago"})
			srvmonitorRulesBegin(t, g, "a", time.Now())
			g.sent.Add(5e6)
			time.Sleep(24*time.Hour + 5*time.Minute)
			_, _, rows = srvmonitorRulesRows(t, h)
			srvmonitorRulesWant(t, rows, map[string]string{
				"Restarted": "24 h 5 min ago", "Tests today": "0", "Data used today": "0 MB, no limit set",
				"Tests started": "1", "Stopped or failed": "1", "Data sent to visitors": "5 MB",
			})
		})
	})
	t.Run("refreshes as often as it says, and is never stored", func(t *testing.T) {
		w := srvmonitorRulesGet(privateHandler(newRegistry(Limits{}), "x"), "GET", "/", "")
		if got := w.Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("Cache-Control %q, want no-store", got)
		}
		if got := w.Header().Get("Content-Type"); got != "text/html; charset=utf-8" {
			t.Errorf("Content-Type %q", got)
		}
		tag := regexp.MustCompile(`http-equiv="refresh" content="(\d+)"`).FindStringSubmatch(w.Body.String())
		text := regexp.MustCompile(`refreshes every (\d+) seconds`).FindStringSubmatch(w.Body.String())
		if tag == nil || text == nil || tag[1] != text[1] {
			t.Errorf("refreshes: %q, but says %q", tag, text)
		}
	})
	t.Run("no visitor's address on either page", func(t *testing.T) {
		const visitor = "198.51.100.77"
		g := newRegistry(Limits{PerHour: 1})
		now := time.Now()
		srvmonitorRulesBegin(t, g, visitor, now)
		if _, no := g.begin(visitor, now); no == nil {
			t.Fatal("second test wasn't refused")
		}
		g.openMonitor(visitor)
		h := privateHandler(g, "x")
		for _, path := range []string{"/", "/metrics"} {
			if w := srvmonitorRulesGet(h, "GET", path, ""); w.Code != http.StatusOK || strings.Contains(w.Body.String(), visitor) {
				t.Errorf("%s: %d, or it names a visitor:\n%s", path, w.Code, w.Body)
			}
		}
	})
}

func TestRulesMetrics_srvmonitor(t *testing.T) {
	t.Run("the whole page", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			g := newRegistry(Limits{DailyBytes: 130e9})
			h := privateHandler(g, "x")
			done := srvmonitorRulesBegin(t, g, "a", time.Now())
			g.tests[done].received.Add(1)
			g.finish(done)
			g.sent.Add(1000)
			g.received.Add(200)
			time.Sleep(24 * time.Hour)
			g.sweep(time.Now())
			srvmonitorRulesBegin(t, g, "a", time.Now())
			srvmonitorRulesBegin(t, g, "a", time.Now())
			for range 4 {
				g.openMonitor("a")
			}
			g.sent.Add(30)
			g.received.Add(4)
			g.refused = map[string]int64{"busy": 5, "client_busy": 6, "hourly": 7, "daily": 8, "client_daily": 9}
			want := `# HELP speedtest_build_info Always 1. The commit this version was built from, and the Go it was built with.
# TYPE speedtest_build_info gauge
speedtest_build_info{revision="unknown",date="",goversion="` + runtime.Version() + `"} 1
# HELP speedtest_tests_active Tests running now.
# TYPE speedtest_tests_active gauge
speedtest_tests_active 2
# HELP speedtest_monitors_active Drop monitors connected now.
# TYPE speedtest_monitors_active gauge
speedtest_monitors_active 4
# HELP speedtest_tests_started_total Tests started.
# TYPE speedtest_tests_started_total counter
speedtest_tests_started_total 3
# HELP speedtest_tests_completed_total Tests that ran to the end.
# TYPE speedtest_tests_completed_total counter
speedtest_tests_completed_total 1
# HELP speedtest_tests_refused_total Tests refused by a limit.
# TYPE speedtest_tests_refused_total counter
speedtest_tests_refused_total{reason="busy"} 5
speedtest_tests_refused_total{reason="client_busy"} 6
speedtest_tests_refused_total{reason="hourly"} 7
speedtest_tests_refused_total{reason="daily"} 8
speedtest_tests_refused_total{reason="client_daily"} 9
# HELP speedtest_bytes_total Test data moved.
# TYPE speedtest_bytes_total counter
speedtest_bytes_total{direction="sent"} 1030
speedtest_bytes_total{direction="received"} 204
# HELP speedtest_bytes_today Test data moved since midnight UTC.
# TYPE speedtest_bytes_today gauge
speedtest_bytes_today 34
# HELP speedtest_bytes_daily_limit Daily data limit; 0 if there is none.
# TYPE speedtest_bytes_daily_limit gauge
speedtest_bytes_daily_limit 130000000000
`
			w := srvmonitorRulesGet(h, "GET", "/metrics", "")
			if got := w.Body.String(); got != want {
				t.Errorf("got:\n%s\nwant:\n%s", got, want)
			}
			if got := w.Header().Get("Content-Type"); got != "text/plain; version=0.0.4; charset=utf-8" {
				t.Errorf("Content-Type %q isn't the Prometheus text format", got)
			}
		})
	})
	t.Run("a new server shows zeros, not gaps", func(t *testing.T) {
		body := srvmonitorRulesGet(privateHandler(newRegistry(Limits{}), "x"), "GET", "/metrics", "").Body.String()
		samples := 0
		for line := range strings.Lines(body) {
			if strings.HasPrefix(line, "#") || strings.HasPrefix(line, "speedtest_build_info{") { // that one is always 1
				continue
			}
			samples++
			if !strings.HasSuffix(line, " 0\n") {
				t.Errorf("not zero: %q", line)
			}
		}
		if samples != 13 {
			t.Errorf("%d samples, want 13:\n%s", samples, body)
		}
	})
	t.Run("has every metric the README sets alerts on", func(t *testing.T) {
		readme, err := os.ReadFile("../README.md")
		if err != nil {
			t.Fatal(err)
		}
		names := regexp.MustCompile("`(speedtest_[a-z_]+(?:\\{[^}]*\\})?)`").FindAllStringSubmatch(string(readme), -1)
		if len(names) < 5 {
			t.Fatalf("found only %q in the README", names)
		}
		g := newRegistry(Limits{})
		g.log = newLog(t, "full") // some are only there with a test log
		body := srvmonitorRulesGet(privateHandler(g, "x"), "GET", "/metrics", "").Body.String()
		for _, n := range names {
			if !strings.Contains(body, "\n"+n[1]+" 0\n") && !strings.Contains(body, "\n"+n[1]+"{revision=") {
				t.Errorf("README names %s, which isn't there", n[1])
			}
		}
	})
}

type srvmonitorRulesTransport func(*http.Request) (*http.Response, error)

func (f srvmonitorRulesTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type srvmonitorRulesBody struct {
	io.Reader
	closed bool
}

func (b *srvmonitorRulesBody) Close() error { b.closed = true; return nil }

// srvmonitorRulesAnswer makes every request get this answer after a while.
func srvmonitorRulesAnswer(t *testing.T, status string, code int, after time.Duration) *srvmonitorRulesBody {
	body := &srvmonitorRulesBody{Reader: strings.NewReader("ok\n")}
	old := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = old })
	http.DefaultTransport = srvmonitorRulesTransport(func(r *http.Request) (*http.Response, error) {
		select {
		case <-time.After(after):
			return &http.Response{Status: status, StatusCode: code, Header: http.Header{}, Body: body, Request: r}, nil
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
	})
	return body
}

// Docker's health check must find a server that was told to listen elsewhere.
func TestRulesOwnHealth_srvmonitor(t *testing.T) {
	for _, c := range []struct{ args, want string }{
		{"/speedtest -addr=:8080 -data-dir=/data", "127.0.0.1:8080"},
		{"/speedtest -addr=:8080 -data-dir=/data -addr=:9000", "127.0.0.1:9000"},
		{"/speedtest -addr=:8080 --addr 0.0.0.0:9000 -log-days=7", "127.0.0.1:9000"},
		{"/speedtest -addr=:8080 -addr=[::]:9000", "127.0.0.1:9000"},
		{"/speedtest -addr=:8080 -addr=192.0.2.7:9000", "192.0.2.7:9000"},
		{"/speedtest -addr=:8080 -addr=[2001:db8::7]:9000", "[2001:db8::7]:9000"},
		{"/speedtest -addr=:8080 -addr=", "127.0.0.1:80"},
		{"/speedtest -addr=:8080 -metrics-addr=:9090", "127.0.0.1:8080"},
		{"/sbin/docker-init -- /speedtest -addr=:8080 -addr=:9000", "127.0.0.1:9000"},
		{"/speedtest -addr=:8080 -addr", "127.0.0.1:8080"},
		{"/speedtest -addr=nonsense", "127.0.0.1:8080"},
		{"/sbin/init", "127.0.0.1:8080"},
		{"", "127.0.0.1:8080"},
	} {
		if got := ownHealth(strings.ReplaceAll(c.args, " ", "\x00") + "\x00"); got != "http://"+c.want+"/healthz" {
			t.Errorf("%s: %s", c.args, got)
		}
	}
	docker, err := os.ReadFile("../Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(docker), `CMD ["/speedtest", "-health=self"]`) {
		t.Error("the image doesn't look for the server's own address")
	}
}

func TestRulesCheckHealth_srvmonitor(t *testing.T) {
	const url = "http://health.test/healthz"
	for _, c := range []struct {
		name, status string
		code         int
		want         string
	}{
		{"unavailable", "503 Service Unavailable", 503, url + " answered 503 Service Unavailable"},
		{"empty success isn't our answer", "204 No Content", 204, url + " answered 204 No Content"},
	} {
		t.Run(c.name, func(t *testing.T) {
			body := srvmonitorRulesAnswer(t, c.status, c.code, 0)
			if err := checkHealth(url); err == nil || err.Error() != c.want {
				t.Errorf("%s: got %v, want %q", c.status, err, c.want)
			}
			if !body.closed {
				t.Errorf("%s: answer left open", c.status)
			}
		})
	}
	t.Run("our own server is healthy", func(t *testing.T) {
		c := serve(t, Config{}, nil)
		if err := checkHealth(c.url + "/healthz"); err != nil {
			t.Error(err)
		}
	})
	t.Run("nothing listening", func(t *testing.T) {
		s := httptest.NewServer(http.NotFoundHandler())
		s.Close()
		if err := checkHealth(s.URL); err == nil || !strings.Contains(err.Error(), s.URL) {
			t.Errorf("got %v, want an error naming %s", err, s.URL)
		}
	})
	t.Run("slow but in time", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			srvmonitorRulesAnswer(t, "200 OK", 200, 3*time.Second-time.Millisecond)
			if err := checkHealth(url); err != nil {
				t.Error(err)
			}
		})
	})
	t.Run("gives up after 3 seconds, before Docker's 5", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			srvmonitorRulesAnswer(t, "200 OK", 200, time.Minute)
			start := time.Now()
			err := checkHealth(url)
			if took := time.Since(start); err == nil || took != 3*time.Second {
				t.Errorf("got %v after %s, want an error after 3s", err, took)
			}
		})
	})
}

// srvmonitorRulesLog collects what is logged during the test.
func srvmonitorRulesLog(t *testing.T) *bytes.Buffer {
	var b bytes.Buffer
	out, flags := log.Writer(), log.Flags()
	t.Cleanup(func() { log.SetOutput(out); log.SetFlags(flags) })
	log.SetOutput(&b)
	log.SetFlags(0)
	return &b
}

func TestRulesBench_srvmonitor(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "site: "+r.Method+" "+r.URL.Path) })
	t.Run("page", func(t *testing.T) {
		w := srvmonitorRulesGet(withBench(next), "GET", "/bench?auto&tag=link0", "")
		if w.Code != http.StatusOK || w.Header().Get("Content-Type") != "text/html; charset=utf-8" || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("got %d %v", w.Code, w.Header())
		}
		if !strings.HasPrefix(w.Body.String(), "<!doctype html>") || !strings.HasSuffix(w.Body.String(), "</html>") {
			t.Errorf("not a whole page:\n%s", w.Body)
		}
	})
	for _, r := range [][2]string{{"GET", "/bench/more"}, {"POST", "/bench"}, {"GET", "/api/report"}} {
		t.Run("leaves to the site "+r[0]+" "+r[1], func(t *testing.T) {
			want := "site: " + r[0] + " " + r[1]
			if w := srvmonitorRulesGet(withBench(next), r[0], r[1], ""); w.Code != http.StatusOK || w.Body.String() != want {
				t.Errorf("got %d %q, want %q", w.Code, w.Body, want)
			}
		})
	}
	t.Run("off unless asked for", func(t *testing.T) {
		logged := srvmonitorRulesLog(t)
		h, _ := newHandler(fstest.MapFS{"index.html": {Data: []byte("page")}}, Config{})
		if w := srvmonitorRulesGet(h, "GET", "/bench", ""); w.Code != http.StatusNotFound {
			t.Errorf("GET /bench: %d, want 404", w.Code)
		}
		if w := srvmonitorRulesGet(h, "POST", "/api/report", "{}"); w.Code != http.StatusMethodNotAllowed {
			t.Errorf("POST /api/report: %d, want 405", w.Code)
		}
		if logged.Len() != 0 {
			t.Errorf("logged %q", logged)
		}
	})
	t.Run("logs a report on one line, without the address", func(t *testing.T) {
		logged := srvmonitorRulesLog(t)
		r := httptest.NewRequest("POST", "/api/report", strings.NewReader("{\n  \"tag\": \"a\\nb\",\r\n  \"result\": {\"ping\": 1.50}\n}\n"))
		r.RemoteAddr = "198.51.100.77:5000"
		r.Header.Set("X-Forwarded-For", "203.0.113.88")
		r.Header.Set("User-Agent", `Phone "X"`)
		w := httptest.NewRecorder()
		withBench(next).ServeHTTP(w, r)
		if w.Code != http.StatusNoContent || w.Body.Len() != 0 {
			t.Errorf("got %d %q, want an empty 204", w.Code, w.Body)
		}
		const want = `report {"agent":"Phone \"X\"","report":{"tag":"a\nb","result":{"ping":1.50}}}` + "\n"
		if got := logged.String(); got != want {
			t.Errorf("logged %q\nwant   %q", got, want)
		}
	})
	const limit = 64 << 10
	text := func(n int) string { return `"` + strings.Repeat("x", n-2) + `"` }
	t.Run("a report of exactly 64 KiB", func(t *testing.T) {
		logged := srvmonitorRulesLog(t)
		if w := srvmonitorRulesGet(withBench(next), "POST", "/api/report", text(limit)); w.Code != http.StatusNoContent {
			t.Errorf("got %d %s", w.Code, w.Body)
		}
		if !strings.Contains(logged.String(), text(limit)) {
			t.Errorf("logged only %d bytes", logged.Len())
		}
	})
	for _, c := range [][2]string{{"empty", ""}, {"cut off", `{"tag":"a"`}, {"a byte too long", text(limit + 1)}} {
		t.Run("refuses a report that is "+c[0], func(t *testing.T) {
			logged := srvmonitorRulesLog(t)
			w := srvmonitorRulesGet(withBench(next), "POST", "/api/report", c[1])
			if w.Code != http.StatusBadRequest || w.Body.String() != "invalid report\n" {
				t.Errorf("got %d %q, want 400 \"invalid report\\n\"", w.Code, w.Body)
			}
			if logged.Len() != 0 {
				t.Errorf("logged %.100q", logged)
			}
		})
	}
}
