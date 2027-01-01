package main

import (
	"cmp"
	_ "embed"
	"fmt"
	"html/template"
	"net"
	"net/http"
	"net/netip"
	"runtime"
	"strings"
	"time"

	"speedtest/version"
)

// totals is what the status page shows. Nothing in it is about a single visitor;
// those are only in the test log, which needs a password: see admin.go.
type totals struct {
	active, monitors                               int
	today, startedToday                            int64
	started, completed, unfinished, sent, received int64
	refused                                        []int64 // in the order of reasons()
}

func (g *registry) totals(now time.Time) totals {
	g.mu.Lock()
	defer g.mu.Unlock()
	t := totals{today: g.today(now), monitors: g.monitors, sent: g.sent.Load(), received: g.received.Load(), completed: g.completed.Load(), started: g.started.Load()}
	t.active, _ = g.active("", now)
	t.startedToday = t.started - g.dayStarted
	t.unfinished = max(0, t.started-t.completed-int64(t.active))
	for _, reason := range g.reasons() {
		t.refused = append(t.refused, g.refused[reason])
	}
	return t
}

// metrics reports totals in the Prometheus text format.
func (g *registry) metrics(w http.ResponseWriter, _ *http.Request) {
	t := g.totals(time.Now())
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	metric := func(name, kind, help string) { fmt.Fprintf(w, "# HELP %s %s\n# TYPE %[1]s %[3]s\n", name, help, kind) }
	metric("speedtest_build_info", "gauge", "Always 1. The commit this version was built from, and the Go it was built with.")
	fmt.Fprintf(w, "speedtest_build_info{revision=%q,date=%q,goversion=%q} 1\n", cmp.Or(version.Commit, "unknown"), version.Day(), runtime.Version())
	metric("speedtest_tests_active", "gauge", "Tests running now.")
	fmt.Fprintf(w, "speedtest_tests_active %d\n", t.active)
	metric("speedtest_monitors_active", "gauge", "Drop monitors connected now.")
	fmt.Fprintf(w, "speedtest_monitors_active %d\n", t.monitors)
	metric("speedtest_tests_started_total", "counter", "Tests started.")
	fmt.Fprintf(w, "speedtest_tests_started_total %d\n", t.started)
	metric("speedtest_tests_completed_total", "counter", "Tests that ran to the end.")
	fmt.Fprintf(w, "speedtest_tests_completed_total %d\n", t.completed)
	metric("speedtest_tests_refused_total", "counter", "Tests refused by a limit.")
	for i, reason := range g.reasons() {
		fmt.Fprintf(w, "speedtest_tests_refused_total{reason=%q} %d\n", reason, t.refused[i])
	}
	metric("speedtest_bytes_total", "counter", "Test data moved.")
	fmt.Fprintf(w, "speedtest_bytes_total{direction=\"sent\"} %d\n", t.sent)
	fmt.Fprintf(w, "speedtest_bytes_total{direction=\"received\"} %d\n", t.received)
	metric("speedtest_bytes_today", "gauge", "Test data moved since midnight UTC.")
	fmt.Fprintf(w, "speedtest_bytes_today %d\n", t.today)
	metric("speedtest_bytes_daily_limit", "gauge", "Daily data limit; 0 if there is none.")
	fmt.Fprintf(w, "speedtest_bytes_daily_limit %d\n", g.limits.DailyBytes)
	if g.log != nil {
		s := g.log.state()
		metric("speedtest_log_bytes", "gauge", "Size of the test log.")
		fmt.Fprintf(w, "speedtest_log_bytes %d\n", s.Size)
		metric("speedtest_log_dropped_total", "counter", "Records the test log couldn't keep.")
		fmt.Fprintf(w, "speedtest_log_dropped_total %d\n", s.Dropped)
	}
}

//go:embed status.html
var statusHTML string
var statusPage = template.Must(template.New("status").Parse(statusHTML))

var refusalNames = map[string]string{
	"busy": "server full", "client_busy": "too many at once from one visitor", "hourly": "visitor's hourly limit", "daily": "daily data limit", "client_daily": "visitor's daily data limit", "blocked": "on the block list",
}

// privateHandler serves the owner's pages. They belong on a private address only.
func privateHandler(g *registry, name string) http.Handler {
	since := time.Now()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /metrics", g.metrics)
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		now := time.Now()
		t := g.totals(now)
		type refused struct {
			Name  string
			Count int64
		}
		v := map[string]any{
			"Name": name, "Active": t.active, "MaxTests": g.limits.MaxTests, "Monitors": t.monitors,
			"StartedToday": t.startedToday, "UsedToday": size(t.today), "Uptime": age(now.Sub(since)),
			"Started": t.started, "Completed": t.completed, "Unfinished": t.unfinished, "Sent": size(t.sent), "Received": size(t.received),
		}
		if l := g.limits.DailyBytes; l > 0 {
			v["Limit"], v["Percent"] = size(l), int64(float64(t.today)*100/float64(l))
		}
		v["Version"], v["Commit"], v["Go"] = version.Text(), version.Commit, runtime.Version()
		if r.URL.Query().Has("still") {
			v["Still"] = now.UTC().Format("15:04:05")
		}
		v["Owner"], v["Open"] = g.ownerPage, g.ownerOpen
		if all := g.allTotals(now); !all.Since.IsZero() {
			v["All"], v["Since"], v["AllSent"], v["AllReceived"] = all, all.Since.Format("January 2, 2006"), size(all.Sent), size(all.Received)
		}
		if g.log != nil {
			s := g.log.state()
			v["Log"], v["LogSize"] = s, size(s.Size)
		}
		var rs []refused
		for i, reason := range g.reasons() {
			rs = append(rs, refused{refusalNames[reason], t.refused[i]})
		}
		v["Refused"] = rs
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		statusPage.Execute(w, v)
	})
	return mux
}

func size(n int64) string {
	switch {
	case n >= 1e12:
		return fmt.Sprintf("%.2f TB", float64(n)/1e12)
	case n >= 1e9:
		return fmt.Sprintf("%.1f GB", float64(n)/1e9)
	default:
		return fmt.Sprintf("%.0f MB", float64(n)/1e6)
	}
}

func age(d time.Duration) string {
	m := int(d.Minutes())
	switch {
	case m < 60:
		return fmt.Sprintf("%d min", m)
	case m < 48*60:
		return fmt.Sprintf("%d h %d min", m/60, m%60)
	default:
		return fmt.Sprintf("%d days", m/60/24)
	}
}

// ownHealth is the address for Docker's health check, which starts this program a second time and
// doesn't know with which options the server runs. args is the server's command line as Linux shows
// it, with a zero byte after each part. Of several -addr the last one counts, as for the server.
func ownHealth(args string) string {
	addr, parts := ":8080", strings.Split(strings.TrimSuffix(args, "\x00"), "\x00")
	for i, part := range parts {
		name, value, given := strings.Cut(part, "=")
		if name != "-addr" && name != "--addr" {
			continue
		}
		if given {
			addr = value
		} else if i+1 < len(parts) {
			addr = parts[i+1]
		}
	}
	host, port, err := net.SplitHostPort(cmp.Or(addr, ":80")) // empty is port 80, see listen
	if err != nil {
		host, port = "", "8080"
	}
	if ip, err := netip.ParseAddr(host); host == "" || err == nil && ip.IsUnspecified() {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port) + "/healthz"
}

// checkHealth is for Docker, whose image has no shell or curl to do it with.
func checkHealth(url string) error {
	res, err := (&http.Client{Timeout: 3 * time.Second}).Get(url)
	if err != nil {
		return err
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("%s answered %s", url, res.Status)
	}
	return nil
}
