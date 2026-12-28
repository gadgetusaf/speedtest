package main

import (
	"fmt"
	"net/http"
	"time"
)

// metrics reports totals in the Prometheus text format. Nothing in it is about
// a single visitor.
func (g *registry) metrics(w http.ResponseWriter, _ *http.Request) {
	g.mu.Lock()
	now := time.Now()
	active, _ := g.active("", now)
	today := g.today(now)
	refused := make([]int64, len(refusalReasons))
	for i, reason := range refusalReasons {
		refused[i] = g.refused[reason]
	}
	g.mu.Unlock()

	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	metric := func(name, kind, help string) { fmt.Fprintf(w, "# HELP %s %s\n# TYPE %[1]s %[3]s\n", name, help, kind) }
	metric("speedtest_tests_active", "gauge", "Tests running now.")
	fmt.Fprintf(w, "speedtest_tests_active %d\n", active)
	metric("speedtest_tests_started_total", "counter", "Tests started.")
	fmt.Fprintf(w, "speedtest_tests_started_total %d\n", g.started.Load())
	metric("speedtest_tests_completed_total", "counter", "Tests that ran to the end.")
	fmt.Fprintf(w, "speedtest_tests_completed_total %d\n", g.completed.Load())
	metric("speedtest_tests_refused_total", "counter", "Tests refused by a limit.")
	for i, reason := range refusalReasons {
		fmt.Fprintf(w, "speedtest_tests_refused_total{reason=%q} %d\n", reason, refused[i])
	}
	metric("speedtest_bytes_total", "counter", "Test data moved.")
	fmt.Fprintf(w, "speedtest_bytes_total{direction=\"sent\"} %d\n", g.sent.Load())
	fmt.Fprintf(w, "speedtest_bytes_total{direction=\"received\"} %d\n", g.received.Load())
	metric("speedtest_bytes_today", "gauge", "Test data moved since midnight UTC.")
	fmt.Fprintf(w, "speedtest_bytes_today %d\n", today)
	metric("speedtest_bytes_daily_limit", "gauge", "Daily data limit; 0 if there is none.")
	fmt.Fprintf(w, "speedtest_bytes_daily_limit %d\n", g.limits.DailyBytes)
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
