// Command speedtest serves the test page and the measurement endpoints.
package main

import (
	"context"
	"embed"
	"errors"
	"flag"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

//go:embed all:static
var staticFiles embed.FS

func main() {
	var c Config
	addr := flag.String("addr", "127.0.0.1:8080", "address to listen on")
	metricsAddr := flag.String("metrics-addr", "", "address for the status page and /metrics; keep it private (default off)")
	flag.IntVar(&c.MaxTests, "max-tests", 10, "tests at the same time; 0 for no limit")
	flag.IntVar(&c.PerHour, "tests-per-hour", 30, "tests per visitor per hour; 0 for no limit")
	dailyGB := flag.Float64("daily-gb", 0, "stop starting tests after this much data in a UTC day, in GB; 0 for no limit")
	flag.BoolVar(&c.TrustProxy, "trust-proxy", true, "take visitors' addresses from X-Forwarded-For; turn off if visitors can connect without a proxy")
	flag.BoolVar(&c.HideBusyPing, "hide-busy-ping", false, "leave out ping under load; for when a proxy in front adds delay of its own")
	flag.Float64Var(&c.MaxDownload, "max-download", 0, "the most a visitor can download through this server, in Mbps; results near it read \"at least\" (default unknown)")
	flag.Float64Var(&c.MaxUpload, "max-upload", 0, "the same for upload")
	flag.StringVar(&c.SiteName, "site-name", "", "name shown on the page (default \"Speed test\")")
	flag.StringVar(&c.Accent, "accent", "", "color of the Start button and icon, such as #0a7d4f")
	flag.StringVar(&c.Operator, "operator", "", "who runs this site, for the privacy policy")
	flag.StringVar(&c.Contact, "contact", "", "email or https:// address, for the privacy policy")
	flag.StringVar(&c.Hosting, "hosting", "", "hosting company and country, for the privacy policy")
	flag.StringVar(&c.ProxyLogs, "proxy-logs", "", "how long the proxy keeps visitors' addresses, such as \"7 days\", for the privacy policy")
	bench := flag.Bool("bench", false, "serve /bench, which logs results here (dev only)")
	health := flag.String("health", "", "check that the server at this URL answers, then exit")
	flag.Parse()
	if flag.NArg() > 0 {
		log.Fatalf("unexpected argument %q", flag.Arg(0))
	}
	if c.MaxTests < 0 || c.PerHour < 0 || *dailyGB < 0 {
		log.Fatal("limits can't be negative")
	}
	if !(*dailyGB < 9e9) { // also true of NaN
		log.Fatal("-daily-gb is too large, or not a number")
	}
	c.DailyBytes = int64(*dailyGB * 1e9)

	if err := c.tidyBrand(); err != nil {
		log.Fatal(err)
	}

	if *health != "" {
		if err := checkHealth(*health); err != nil {
			log.Fatal(err)
		}
		return
	}

	static, err := fs.Sub(staticFiles, "static")
	if err != nil {
		log.Fatal(err)
	}
	handler, tests := newHandler(static, c)
	if *bench {
		handler = withBench(handler)
	}
	go func() {
		for now := range time.Tick(time.Minute) {
			tests.sweep(now)
		}
	}()

	// HTTP/1.1 only: HTTP/2 would multiplex the "parallel" streams onto a
	// single TCP connection and understate the result.
	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	srv := &http.Server{
		Addr:              *addr,
		Handler:           handler,
		Protocols:         protocols,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}

	if *metricsAddr != "" {
		private := &http.Server{Addr: *metricsAddr, Handler: privateHandler(tests, c.SiteName), ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second}
		go func() { log.Fatal(private.ListenAndServe()) }()
		log.Printf("metrics on http://%s/metrics", *metricsAddr)
	}
	log.Printf("limits: %d tests at once, %d per visitor per hour, %g GB per day (0 = no limit)", c.MaxTests, c.PerHour, *dailyGB)
	if c.Operator == "" || c.Contact == "" {
		log.Print("the privacy policy doesn't say who runs this site: set -operator and -contact before going public")
	}

	srv.RegisterOnShutdown(tests.stop)
	stop, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	failed := make(chan error, 1)
	go func() { failed <- srv.ListenAndServe() }()
	log.Printf("listening on http://%s", *addr)
	select {
	case err := <-failed:
		log.Fatal(err)
	case <-stop.Done():
	}
	// Tests end at once. Data on its way between two devices gets a moment, but
	// Docker kills the process after 10 s, so give up slightly sooner.
	log.Print("stopping")
	wait, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if err := srv.Shutdown(wait); errors.Is(err, context.DeadlineExceeded) {
		log.Print("stopped with requests still running")
	}
}
