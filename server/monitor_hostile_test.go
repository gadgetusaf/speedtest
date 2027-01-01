package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"math"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

var srvmonitorHostileNoon = time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

// srvmonitorHostileGet asks the private pages for a path and returns the body,
// with the runs of white space in it made single spaces if it is the status page.
func srvmonitorHostileGet(t *testing.T, h http.Handler, path string) string {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("GET %s answered %d", path, w.Code)
	}
	if path == "/metrics" {
		return w.Body.String()
	}
	return strings.Join(strings.Fields(w.Body.String()), " ")
}

// srvmonitorHostileRow returns what the status page shows next to a label.
func srvmonitorHostileRow(t *testing.T, page, label string) string {
	t.Helper()
	_, rest, ok := strings.Cut(page, `<th scope="row">`+label+`</th><td>`)
	if !ok {
		t.Fatalf("no row %q in %s", label, page)
	}
	cell, _, _ := strings.Cut(rest, "</td>")
	return cell
}

// srvmonitorHostileLog collects what is logged until the test ends.
func srvmonitorHostileLog(t *testing.T) *bytes.Buffer {
	var b bytes.Buffer
	out, flags, prefix := log.Writer(), log.Flags(), log.Prefix()
	log.SetOutput(&b)
	log.SetFlags(0)
	log.SetPrefix("")
	t.Cleanup(func() { log.SetOutput(out); log.SetFlags(flags); log.SetPrefix(prefix) })
	return &b
}

func srvmonitorHostileReport(h http.Handler, agent string, body io.Reader) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/api/report", body)
	r.Header.Set("User-Agent", agent)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

// srvmonitorHostileNoNext fails the test if a request gets past the bench.
func srvmonitorHostileNoNext(t *testing.T) http.Handler {
	return withBench(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		t.Errorf("%s %s went on to the site", r.Method, r.URL)
	}))
}

type srvmonitorHostileTransport func(*http.Request) (*http.Response, error)

func (f srvmonitorHostileTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// srvmonitorHostileAnswers makes f answer all requests of checkHealth.
func srvmonitorHostileAnswers(t *testing.T, f srvmonitorHostileTransport) {
	old := http.DefaultTransport
	http.DefaultTransport = f
	t.Cleanup(func() { http.DefaultTransport = old })
}

type srvmonitorHostileBody struct {
	read   func([]byte) (int, error)
	closed bool
}

func (b *srvmonitorHostileBody) Read(p []byte) (int, error) { return b.read(p) }
func (b *srvmonitorHostileBody) Close() error               { b.closed = true; return nil }

// srvmonitorHostileWriter calls f whenever part of an answer is written.
type srvmonitorHostileWriter struct {
	*httptest.ResponseRecorder
	f func()
}

func (w srvmonitorHostileWriter) Write(p []byte) (int, error) {
	w.f()
	return w.ResponseRecorder.Write(p)
}

func TestHostileSiteName_srvmonitor(t *testing.T) {
	tags := regexp.MustCompile(`<[^>]*>`)
	page := func(t *testing.T, name string) string {
		return srvmonitorHostileGet(t, privateHandler(newRegistry(Limits{}), name), "/")
	}
	plain := tags.FindAllString(page(t, "x"), -1)
	for _, tc := range []struct{ what, name string }{
		{"closes the title", `</title><script>alert(1)</script>`},
		{"template code", `{{.Started}}{{template "status"}}`},
		{"right-to-left and joined emoji", "\u202eمرحبا 👩‍👩‍👧 e\u0301"},
	} {
		t.Run(tc.what, func(t *testing.T) {
			body := page(t, tc.name)
			if got := tags.FindAllString(body, -1); !slices.Equal(got, plain) {
				t.Errorf("name %q changed the page's tags to %q", tc.name, got)
			}
			for _, part := range [][2]string{{"<title>Status - ", "</title>"}, {"<h1>", ": status</h1>"}} {
				_, rest, _ := strings.Cut(body, part[0])
				got, _, ok := strings.Cut(rest, part[1])
				if !ok || html.UnescapeString(got) != tc.name {
					t.Errorf("after %s a visitor reads %q, want %q", part[0], html.UnescapeString(got), tc.name)
				}
			}
		})
	}
	t.Run("random markup", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(1, 2))
		bits := []string{"<", ">", `"`, "'", "&", "/", "=", "`", "{{", "}}", "<!--", "-->", "<h1>", "</h1>", "</style>", "&#60;", "script", "é", "\u2028", "\\"}
		for range 100 {
			name := "n"
			for range rnd.IntN(12) {
				name += bits[rnd.IntN(len(bits))]
			}
			if got := tags.FindAllString(page(t, name), -1); !slices.Equal(got, plain) {
				t.Fatalf("name %q changed the page's tags to %q", name, got)
			}
		}
	})
}

func TestHostileCounters_srvmonitor(t *testing.T) {
	t.Run("metrics keep every digit", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: math.MaxInt64})
		g.started.Store(math.MaxInt64)
		g.completed.Store(math.MaxInt64 - 1)
		g.sent.Store(9007199254740993) // not a float64
		g.refused["daily"] = 1<<62 + 1
		body := srvmonitorHostileGet(t, privateHandler(g, "x"), "/metrics")
		for _, want := range []string{
			"speedtest_tests_started_total 9223372036854775807",
			"speedtest_tests_completed_total 9223372036854775806",
			`speedtest_bytes_total{direction="sent"} 9007199254740993`,
			`speedtest_bytes_total{direction="received"} 0`,
			"speedtest_bytes_today 9007199254740993",
			"speedtest_bytes_daily_limit 9223372036854775807",
			`speedtest_tests_refused_total{reason="daily"} 4611686018427387905`,
		} {
			if !slices.Contains(strings.Split(body, "\n"), want) {
				t.Errorf("no line %q in\n%s", want, body)
			}
		}
	})
	t.Run("status page keeps every digit", func(t *testing.T) {
		g := newRegistry(Limits{})
		g.started.Store(9007199254740993)
		g.refused["hourly"] = 9007199254740995
		body := srvmonitorHostileGet(t, privateHandler(g, "x"), "/")
		for label, want := range map[string]string{
			"Tests started": "9007199254740993", "Stopped or failed": "9007199254740993", "Refused: visitor&#39;s hourly limit": "9007199254740995",
		} {
			if got := srvmonitorHostileRow(t, body, label); got != want {
				t.Errorf("%s: %s, want %s", label, got, want)
			}
		}
	})
	t.Run("more finished than started", func(t *testing.T) {
		g := newRegistry(Limits{})
		g.started.Store(2)
		g.completed.Store(5)
		if got := g.totals(srvmonitorHostileNoon).unfinished; got != 0 {
			t.Errorf("%d tests stopped or failed, want 0", got)
		}
	})
	t.Run("unknown reason stays private", func(t *testing.T) {
		g := newRegistry(Limits{})
		g.refused["evil\"} 1\nfake_metric 7"] = 3
		g.refused["client_busy"] = 2
		h := privateHandler(g, "x")
		var got []string
		for line := range strings.Lines(srvmonitorHostileGet(t, h, "/metrics")) {
			if !strings.HasPrefix(line, "#") && !strings.HasPrefix(line, "speedtest_") {
				t.Errorf("forged line %q", line)
			}
			if strings.HasPrefix(line, "speedtest_tests_refused_total") {
				got = append(got, strings.TrimSpace(line))
			}
		}
		want := []string{
			`speedtest_tests_refused_total{reason="busy"} 0`, `speedtest_tests_refused_total{reason="client_busy"} 2`,
			`speedtest_tests_refused_total{reason="hourly"} 0`, `speedtest_tests_refused_total{reason="daily"} 0`,
			`speedtest_tests_refused_total{reason="client_daily"} 0`,
		}
		if !slices.Equal(got, want) {
			t.Errorf("got %q, want %q", got, want)
		}
		if n := strings.Count(srvmonitorHostileGet(t, h, "/"), "Refused: "); n != 5 {
			t.Errorf("%d kinds of refusal on the status page, want 5", n)
		}
	})
}

func TestHostileDailyLimit_srvmonitor(t *testing.T) {
	for _, tc := range []struct {
		what        string
		limit, used int64
		cell        string
		percent     string // of the bar; empty if there must be none
	}{
		{"none", 0, 5e9, "5.0 GB, no limit set", ""},
		{"one byte", 1, 3, "0 MB of 0 MB (300%)", "300"},
		{"one byte short of full", 10e9, 10e9 - 1, "10.0 GB of 10.0 GB (99%)", "99"},
		{"largest there is", math.MaxInt64, 2e12, "2.00 TB of 9223372.04 TB (0%)", "0"},
		{"beyond 92 petabytes", 200e15, 100e15, "100000.00 TB of 200000.00 TB (50%)", "50"},
	} {
		t.Run(tc.what, func(t *testing.T) {
			g := newRegistry(Limits{DailyBytes: tc.limit})
			g.sent.Store(tc.used)
			body := srvmonitorHostileGet(t, privateHandler(g, "x"), "/")
			if got := srvmonitorHostileRow(t, body, "Data used today"); got != tc.cell {
				t.Errorf("limit %d, used %d: got %q, want %q", tc.limit, tc.used, got, tc.cell)
			}
			var bar string
			if m := regexp.MustCompile(`<progress max="100" value="([^"]*)"`).FindStringSubmatch(body); m != nil {
				bar = m[1]
			}
			if bar != tc.percent || strings.Contains(body, "<progress") != (tc.percent != "") {
				t.Errorf("limit %d, used %d: bar at %q, want %q", tc.limit, tc.used, bar, tc.percent)
			}
		})
	}
}

func TestHostileSizeAndAge_srvmonitor(t *testing.T) {
	t.Run("random sizes read back", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(3, 4))
		// Half of the last digit shown, and a little for float64.
		units := map[string][2]float64{"MB": {1e6, .5}, "GB": {1e9, .05}, "TB": {1e12, .005}}
		for range 5000 {
			n := rnd.Int64() >> rnd.IntN(62)
			num, unit, _ := strings.Cut(size(n), " ")
			v, err := strconv.ParseFloat(num, 64)
			u, ok := units[unit]
			if err != nil || !ok || math.Abs(v*u[0]-float64(n)) > u[0]*u[1]*1.001+float64(n)*1e-12 {
				t.Fatalf("%d bytes shown as %q", n, size(n))
			}
		}
	})
	t.Run("random ages read back", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(5, 6))
		for range 5000 {
			d := time.Duration(rnd.Int64() >> rnd.IntN(40))
			var a, b int
			var low, step time.Duration
			switch s := age(d); {
			case strings.HasSuffix(s, " days"):
				fmt.Sscanf(s, "%d days", &a)
				low, step = time.Duration(a)*24*time.Hour, 24*time.Hour
			case strings.Contains(s, " h "):
				fmt.Sscanf(s, "%d h %d min", &a, &b)
				low, step = time.Duration(a)*time.Hour+time.Duration(b)*time.Minute, time.Minute
			default:
				fmt.Sscanf(s, "%d min", &a)
				low, step = time.Duration(a)*time.Minute, time.Minute
			}
			if d < low || d-low >= step || b > 59 {
				t.Fatalf("%v shown as %q", d, age(d))
			}
		}
	})
}

func TestHostileTotals_srvmonitor(t *testing.T) {
	t.Run("forged and repeated endings", func(t *testing.T) {
		g := newRegistry(Limits{})
		id, _ := g.begin("a", srvmonitorHostileNoon)
		g.tests[id].received.Add(1)
		for _, forged := range []string{"", "../" + id, strings.ToUpper(id) + "\x00", id[:31], strings.Repeat("f", 1<<20)} {
			g.finish(forged)
			if got := g.totals(srvmonitorHostileNoon); got.completed != 0 || got.active != 1 {
				t.Fatalf("ending %.40q: %d finished, %d running", forged, got.completed, got.active)
			}
		}
		g.finish(id)
		g.finish(id)
		if got := g.totals(srvmonitorHostileNoon); got.completed != 1 || got.active != 0 || got.unfinished != 0 {
			t.Errorf("ended twice: %+v", got)
		}
	})
	t.Run("day follows UTC whatever the zone", func(t *testing.T) {
		g := newRegistry(Limits{})
		east, west := time.FixedZone("east", 14*3600), time.FixedZone("west", -12*3600)
		late := time.Date(2026, 12, 28, 23, 59, 59, 0, time.UTC)
		g.totals(late.In(east)) // already the 29th there
		g.begin("a", late)
		g.sent.Add(700)
		if got := g.totals(late.In(west)); got.today != 700 || got.startedToday != 1 {
			t.Errorf("before midnight UTC: %d bytes, %d tests today", got.today, got.startedToday)
		}
		if got := g.totals(late.Add(time.Second).In(west)); got.today != 0 || got.startedToday != 0 || got.sent != 700 || got.started != 1 {
			t.Errorf("after midnight UTC: %+v", got)
		}
	})
	t.Run("random visits add up", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(7, 8))
		g := newRegistry(Limits{MaxTests: 6, PerHour: 20})
		now := srvmonitorHostileNoon
		var started, completed, refused, startedToday, bytes, bytesToday int64
		var ids []string
		g.totals(now)
		for step := range 4000 {
			next := now.Add(time.Duration(rnd.IntN(60_000)) * time.Millisecond)
			if next.YearDay() != now.YearDay() {
				startedToday, bytesToday = 0, 0
			}
			now = next
			g.sweep(now)
			switch rnd.IntN(3) {
			case 0, 1:
				if id, no := g.begin(strconv.Itoa(rnd.IntN(4)), now); no != nil {
					refused++
				} else {
					ids = append(ids, id)
					started++
					startedToday++
				}
			case 2:
				if len(ids) == 0 {
					continue
				}
				i := rnd.IntN(len(ids))
				if st := g.tests[ids[i]]; st != nil { // may have been swept
					n := int64(rnd.IntN(3)) // sometimes nothing arrived
					st.received.Add(n)
					g.received.Add(n)
					bytes += n
					bytesToday += n
					if n > 0 {
						completed++
					}
				}
				g.finish(ids[i])
				ids = slices.Delete(ids, i, i+1)
			}
			got := g.totals(now)
			var no int64
			for _, n := range got.refused {
				no += n
			}
			if got.started != started || got.completed != completed || no != refused || got.startedToday != startedToday || got.received != bytes || got.today != bytesToday {
				t.Fatalf("step %d: got %+v, want %d started (%d today), %d finished, %d refused, %d bytes (%d today)", step, got, started, startedToday, completed, refused, bytes, bytesToday)
			}
			if got.completed+got.unfinished+int64(got.active) != got.started || got.active > 6 {
				t.Fatalf("step %d: finished, failed and running don't add up to started: %+v", step, got)
			}
		}
		if refused == 0 || completed == 0 {
			t.Fatalf("the visits tried too little: %d refused, %d finished", refused, completed)
		}
	})
	t.Run("counts add up while tests come and go", func(t *testing.T) {
		g := newRegistry(Limits{})
		var wg sync.WaitGroup
		for w := range 4 {
			wg.Go(func() {
				for i := range 200 {
					id, _ := g.begin(strconv.Itoa(w), srvmonitorHostileNoon)
					if i%2 == 0 {
						g.find(id, srvmonitorHostileNoon).received.Add(1)
					}
					g.finish(id)
				}
			})
		}
		for range 200 {
			if got := g.totals(srvmonitorHostileNoon); got.completed+got.unfinished+int64(got.active) != got.started {
				t.Errorf("torn totals: %+v", got)
				break
			}
		}
		wg.Wait()
		if got := g.totals(srvmonitorHostileNoon); got.started != 800 || got.completed != 400 || got.unfinished != 400 {
			t.Errorf("at the end: %+v", got)
		}
	})
}

func TestHostilePrivatePages_srvmonitor(t *testing.T) {
	t.Run("random totals stay valid Prometheus text", func(t *testing.T) {
		rnd := rand.New(rand.NewPCG(9, 10))
		sample := regexp.MustCompile(`^([a-z_]+)(\{[a-z]+="[a-z_]+"\}|\{revision="unknown",date="",goversion="[^"]+"\})? (\d+)$`)
		for round := range 200 {
			g := newRegistry(Limits{DailyBytes: rnd.Int64()})
			g.sent.Store(rnd.Int64() >> 1)
			g.received.Store(rnd.Int64() >> 1)
			g.started.Store(rnd.Int64())
			g.monitors = rnd.IntN(1 << 30)
			body := srvmonitorHostileGet(t, privateHandler(g, "x"), "/metrics")
			if !strings.HasSuffix(body, "\n") {
				t.Fatalf("round %d: last line has no end", round)
			}
			help, kind, seen := "", "", map[string]bool{}
			for _, line := range strings.Split(strings.TrimSuffix(body, "\n"), "\n") {
				if rest, ok := strings.CutPrefix(line, "# HELP "); ok {
					help, _, _ = strings.Cut(rest, " ")
					kind = ""
					if seen[help] {
						t.Fatalf("%s is described twice", help)
					}
					seen[help] = true
					continue
				}
				if rest, ok := strings.CutPrefix(line, "# TYPE "+help+" "); ok {
					kind = rest
					continue
				}
				m := sample.FindStringSubmatch(line)
				if m == nil || m[1] != help || seen[m[1]+m[2]] && m[2] != "" {
					t.Fatalf("round %d: bad line %q after the description of %q", round, line, help)
				}
				seen[m[1]+m[2]] = true
				if want := map[bool]string{true: "counter", false: "gauge"}[strings.HasSuffix(help, "_total")]; kind != want {
					t.Fatalf("%s is a %q, want %s", help, kind, want)
				}
			}
		}
	})
	t.Run("nothing about a visitor", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 2, PerHour: 1})
		visitors := []string{"203.0.113.77", "2001:db8:77::/64", "<b>odd-visitor</b>"}
		var secrets []string
		for _, v := range visitors {
			id, _ := g.begin(v, time.Now())
			g.begin(v, time.Now())
			g.monitorsBy[v]++
			g.monitors++
			secrets = append(secrets, v, html.EscapeString(v))
			if id != "" {
				secrets = append(secrets, id)
			}
		}
		for _, path := range []string{"/", "/metrics"} {
			body := srvmonitorHostileGet(t, privateHandler(g, "x"), path)
			for _, s := range secrets {
				if strings.Contains(body, s) {
					t.Errorf("%s shows %q", path, s)
				}
			}
		}
	})
	t.Run("request is not echoed", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			h := privateHandler(newRegistry(Limits{}), "x")
			for _, path := range []string{"/", "/metrics"} {
				r := httptest.NewRequest("GET", path+"?name=%3Cscript%3E&Name=evil", nil)
				r.Host = "evil.example"
				r.Header.Set("User-Agent", "<script>evil</script>")
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				clean := httptest.NewRecorder()
				h.ServeHTTP(clean, httptest.NewRequest("GET", path, nil))
				if w.Body.String() != clean.Body.String() {
					t.Errorf("%s depends on the request:\n%s", path, w.Body)
				}
			}
		})
	})
	t.Run("only GET", func(t *testing.T) {
		h := privateHandler(newRegistry(Limits{}), "x")
		for _, path := range []string{"/", "/metrics"} {
			for _, method := range []string{"POST", "PUT", "DELETE", "TRACE", "get"} {
				w := httptest.NewRecorder()
				h.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader("x")))
				if w.Code != http.StatusMethodNotAllowed || w.Header().Get("Allow") != "GET, HEAD" {
					t.Errorf("%s %s answered %d, Allow %q", method, path, w.Code, w.Header().Get("Allow"))
				}
			}
		}
	})
	// A reader who takes the answer slowly, or never, mustn't stop the tests.
	for _, path := range []string{"/", "/metrics"} {
		t.Run("slow reader of "+path, func(t *testing.T) {
			g := newRegistry(Limits{})
			writes, held := 0, 0
			w := srvmonitorHostileWriter{httptest.NewRecorder(), func() {
				writes++
				if !g.mu.TryLock() {
					held++
					return
				}
				g.mu.Unlock()
			}}
			privateHandler(g, "x").ServeHTTP(w, httptest.NewRequest("GET", path, nil))
			if writes == 0 || held > 0 {
				t.Errorf("tests were locked out during %d of %d writes", held, writes)
			}
		})
	}
	t.Run("clock over many days", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			g := newRegistry(Limits{DailyBytes: 1e9})
			h := privateHandler(g, "x")
			srvmonitorHostileGet(t, h, "/")
			g.begin("a", time.Now())
			g.sent.Add(1e9)
			time.Sleep(400 * 24 * time.Hour) // nobody looked, nothing swept
			body := srvmonitorHostileGet(t, h, "/")
			for label, want := range map[string]string{
				"Restarted": "400 days ago", "Tests today": "0", "Tests started": "1", "Running now": "0",
				"Data used today": "0 MB of 1.0 GB (0%)", "Data sent to visitors": "1.0 GB",
			} {
				if got := srvmonitorHostileRow(t, body, label); got != want {
					t.Errorf("%s: %q, want %q", label, got, want)
				}
			}
		})
	})
}

func TestHostileReportsLogged_srvmonitor(t *testing.T) {
	deep := strings.Repeat("[", 9000) + strings.Repeat("]", 9000)
	full := `"` + strings.Repeat("a", 64<<10-2) + `"`
	for _, tc := range []struct{ what, agent, body, want string }{
		{"line breaks between values", "a", "{\r\n\"x\":\n1\n}\n", `report {"agent":"a","report":{"x":1}}`},
		{"line break in the browser's name", "a\nreport {}\r\x1b[2J", `1`, `report {"agent":"a\nreport {}\r\u001b[2J","report":1}`},
		{"numbers beyond float64", "a", `[1e999,-0,12345678901234567890]`, `report {"agent":"a","report":[1e999,-0,12345678901234567890]}`},
		{"report posing as the browser", "real", `{"agent":"forged"}`, `report {"agent":"real","report":{"agent":"forged"}}`},
		{"half a surrogate pair", "a", `"\ud800"`, `report {"agent":"a","report":"\ud800"}`},
		{"deeply nested", "a", deep, `report {"agent":"a","report":` + deep + `}`},
		{"exactly 64 KiB", "a", full, `report {"agent":"a","report":` + full + `}`},
	} {
		t.Run(tc.what, func(t *testing.T) {
			logged := srvmonitorHostileLog(t)
			w := srvmonitorHostileReport(srvmonitorHostileNoNext(t), tc.agent, strings.NewReader(tc.body))
			if w.Code != http.StatusNoContent || w.Body.Len() != 0 {
				t.Errorf("answered %d %q", w.Code, w.Body)
			}
			if got := logged.String(); got != tc.want+"\n" {
				t.Errorf("%.80q logged as %.200q, want %.200q", tc.body, got, tc.want+"\n")
			}
		})
	}
	t.Run("many at once", func(t *testing.T) {
		logged := srvmonitorHostileLog(t)
		h := srvmonitorHostileNoNext(t)
		var wg sync.WaitGroup
		var want []string
		for i := range 50 {
			want = append(want, fmt.Sprintf(`report {"agent":"a%d","report":{"n":%d}}`, i, i))
			wg.Go(func() {
				srvmonitorHostileReport(h, fmt.Sprintf("a%d", i), strings.NewReader(fmt.Sprintf(`{"n":%d}`, i)))
			})
		}
		wg.Wait()
		got := strings.Split(strings.TrimSpace(logged.String()), "\n")
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal(got, want) {
			t.Errorf("got %q, want %q", got, want)
		}
	})
}

func TestHostileReportsRefused_srvmonitor(t *testing.T) {
	refused := func(t *testing.T, what string, body io.Reader) {
		t.Helper()
		logged := srvmonitorHostileLog(t)
		w := srvmonitorHostileReport(srvmonitorHostileNoNext(t), "a", body)
		if w.Code != http.StatusBadRequest || w.Body.String() != "invalid report\n" {
			t.Errorf("%s answered %d %q", what, w.Code, w.Body)
		}
		if logged.Len() > 0 {
			t.Errorf("%s was logged: %.200q", what, logged)
		}
	}
	t.Run("nothing in it", func(t *testing.T) {
		for _, body := range []string{"", " \r\n\t"} {
			refused(t, fmt.Sprintf("%q", body), strings.NewReader(body))
		}
	})
	t.Run("not JSON", func(t *testing.T) {
		for _, body := range []string{
			`{"result":{"download":`, `{"ping":NaN}`, `[Infinity]`, `{'a':1}`, `[1,]`, `[01]`, "\ufeff{}", "\"a\nb\"", "{\x00}",
			"tag=x&result=1", "<report/>", "\x1f\x8b\x08\x00", "\xff\xfe{\x00}\x00",
		} {
			refused(t, fmt.Sprintf("%q", body), strings.NewReader(body))
		}
	})
	t.Run("one byte over 64 KiB", func(t *testing.T) {
		refused(t, "a long string", strings.NewReader(`"`+strings.Repeat("a", 64<<10-1)+`"`))
	})
	t.Run("endless body is not read on", func(t *testing.T) {
		read := 0
		refused(t, "an endless body", &srvmonitorHostileBody{read: func(p []byte) (int, error) {
			if read += len(p); read > 1<<20 {
				t.Fatal("read over 1 MB of a report")
			}
			for i := range p {
				p[i] = ' '
			}
			return len(p), nil
		}})
	})
	t.Run("random damage", func(t *testing.T) {
		logged := srvmonitorHostileLog(t)
		h := srvmonitorHostileNoNext(t)
		rnd := rand.New(rand.NewPCG(11, 12))
		ok, bad := 0, 0
		for range 1500 {
			body := []byte(`{"tag":"é \n","result":{"ping":[1.5,-2e3,null]},"hidden":false}`)
			for range 1 + rnd.IntN(3) {
				body[rnd.IntN(len(body))] = byte(rnd.IntN(256))
			}
			logged.Reset()
			w := srvmonitorHostileReport(h, "a", bytes.NewReader(body))
			line, whole := strings.CutSuffix(logged.String(), "\n")
			switch w.Code {
			case http.StatusNoContent:
				ok++
				var v struct{ Report json.RawMessage }
				if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "report ")), &v); err != nil || !whole || strings.ContainsAny(line, "\r\n") || len(v.Report) == 0 {
					t.Fatalf("%q logged as %q (%v)", body, logged, err)
				}
			case http.StatusBadRequest:
				bad++
				if json.Valid(body) || logged.Len() > 0 {
					t.Fatalf("%q refused, valid: %t, logged: %q", body, json.Valid(body), logged)
				}
			default:
				t.Fatalf("%q answered %d", body, w.Code)
			}
		}
		if ok == 0 || bad == 0 {
			t.Fatalf("the damage tried too little: %d accepted, %d refused", ok, bad)
		}
	})
}

func TestHostileBenchRoutes_srvmonitor(t *testing.T) {
	t.Run("page does not echo its address", func(t *testing.T) {
		w := httptest.NewRecorder()
		srvmonitorHostileNoNext(t).ServeHTTP(w, httptest.NewRequest("GET", "/bench?auto&tag=%3C/script%3E%3Cscript%3Ealert(1)", nil))
		if w.Code != http.StatusOK || w.Body.String() != benchPage {
			t.Errorf("answered %d:\n%s", w.Code, w.Body)
		}
	})
	t.Run("lookalikes go on to the site", func(t *testing.T) {
		logged := srvmonitorHostileLog(t)
		var got, want []string
		h := withBench(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { got = append(got, r.Method+" "+r.URL.Path) }))
		for _, r := range [][2]string{{"GET", "/api/report"}, {"PUT", "/api/report"}, {"POST", "/api/report/"}, {"POST", "/API/report"}, {"POST", "/bench"}, {"GET", "/bench/"}, {"GET", "/bench.html"}} {
			want = append(want, r[0]+" "+r[1])
			h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(r[0], r[1], strings.NewReader("{}")))
		}
		if !slices.Equal(got, want) || logged.Len() > 0 {
			t.Errorf("the site got %q, want %q; logged %q", got, want, logged)
		}
	})
	t.Run("uploads over 64 KiB are left whole", func(t *testing.T) {
		var got int64
		var err error
		h := withBench(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got, err = io.Copy(io.Discard, r.Body) }))
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", "/api/test/1/upload", strings.NewReader(strings.Repeat("x", 300_000))))
		if got != 300_000 || err != nil {
			t.Errorf("the site got %d bytes and %v, want 300000", got, err)
		}
	})
}

func TestHostileHealthCheck_srvmonitor(t *testing.T) {
	const url = "http://server.test/healthz"
	answer := func(status int, body io.ReadCloser) srvmonitorHostileTransport {
		return func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: status, Status: fmt.Sprintf("%d %s", status, http.StatusText(status)), Header: http.Header{}, Body: body, Request: r}, nil
		}
	}
	for _, status := range []int{http.StatusNoContent, http.StatusServiceUnavailable} {
		t.Run(fmt.Sprintf("status %d", status), func(t *testing.T) {
			srvmonitorHostileAnswers(t, answer(status, http.NoBody))
			want := fmt.Sprintf("%s answered %d %s", url, status, http.StatusText(status))
			if err := checkHealth(url); err == nil || err.Error() != want {
				t.Errorf("got %v, want %s", err, want)
			}
		})
	}
	t.Run("endless answer", func(t *testing.T) {
		body := &srvmonitorHostileBody{}
		read := 0
		body.read = func(p []byte) (int, error) {
			if read += len(p); read > 1<<20 {
				return 0, errors.New("read over 1 MB")
			}
			return len(p), nil
		}
		srvmonitorHostileAnswers(t, answer(http.StatusOK, body))
		if err := checkHealth(url); err != nil || !body.closed || read > 1<<20 {
			t.Errorf("error %v, closed %t, read %d bytes", err, body.closed, read)
		}
	})
	t.Run("no answer", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			srvmonitorHostileAnswers(t, func(r *http.Request) (*http.Response, error) {
				select {
				case <-r.Context().Done():
					return nil, r.Context().Err()
				case <-time.After(time.Hour):
					return nil, errors.New("waited an hour")
				}
			})
			start := time.Now()
			err := checkHealth(url)
			var slow net.Error
			if !errors.As(err, &slow) || !slow.Timeout() || time.Since(start) != 3*time.Second {
				t.Errorf("gave up after %v with %v, want a timeout after 3s", time.Since(start), err)
			}
		})
	})
}
