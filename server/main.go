// Command speedtest serves the test page and the measurement endpoints.
package main

import (
	"cmp"
	"context"
	"embed"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"syscall"
	"time"
	_ "time/tzdata" // the Docker image has no files but this program

	"speedtest/version"
)

//go:embed all:static
var staticFiles embed.FS

func main() {
	var c Config
	addr := flag.String("addr", "127.0.0.1:8080", "address to listen on")
	adminHosts := flag.String("admin-hosts", "", "the only names under which the status page, and with SECUREADMIN=1 all of the owner's pages, answer; separated by commas")
	metricsAddr := flag.String("metrics-addr", "", "address for the status page and /metrics; keep it private (default off)")
	flag.IntVar(&c.MaxTests, "max-tests", 10, "tests at the same time; 0 for no limit")
	flag.IntVar(&c.PerHour, "tests-per-hour", 30, "tests per visitor per hour; 0 for no limit")
	dailyGB := flag.Float64("daily-gb", 0, "stop starting tests after this much data in a UTC day, in GB; 0 for no limit")
	visitorGB := flag.String("visitor-gb", "", "the same for each visitor, in GB; 0 for no limit (default a quarter of -daily-gb)")
	flag.BoolVar(&c.TrustProxy, "trust-proxy", true, "take visitors' addresses from X-Forwarded-For; turn off if visitors can connect without a proxy")
	trustedProxies := flag.String("trusted-proxies", "", "believe X-Forwarded-For only from these addresses or ranges, such as 172.20.0.5 (default whoever connects)")
	flag.BoolVar(&c.HideBusyPing, "hide-busy-ping", false, "leave out ping under load; for when a proxy in front adds delay of its own")
	flag.BoolVar(&c.LongTest, "long-test", false, "offer a test of one minute that shows if the speed lasts; it can move about 7.5 GB at 1000 Mbps")
	flag.Float64Var(&c.MaxDownload, "max-download", 0, "the most a visitor can download through this server, in Mbps; results near it read \"at least\" (default unknown)")
	flag.Float64Var(&c.MaxUpload, "max-upload", 0, "the same for upload")
	flag.StringVar(&c.SiteName, "site-name", "", "name shown on the page (default \"Speed test\")")
	flag.StringVar(&c.Accent, "accent", "", "color of the Start button and icon, such as #0a7d4f")
	flag.StringVar(&c.SignalShortcut, "signal-shortcut", "", "iCloud link of an iPhone shortcut that reads the Wi-Fi signal, for the Wi-Fi walk; see the README (default not offered)")
	flag.StringVar(&c.Operator, "operator", "", "who runs this site, for the privacy policy")
	flag.StringVar(&c.Contact, "contact", "", "email or https:// address, for the privacy policy")
	flag.StringVar(&c.Hosting, "hosting", "", "hosting company and country, for the privacy policy")
	flag.StringVar(&c.ProxyLogs, "proxy-logs", "", "how long the proxy keeps visitors' addresses, such as \"7 days\", for the privacy policy")
	logDays := flag.Int("log-days", 0, "keep a record of each test for this many days; 0 to keep none")
	logAddresses := flag.String("log-addresses", "full", "what those records keep of visitors' addresses: full, short or none")
	logMaxMB := flag.Int64("log-max-mb", 500, "the most room for them, in MB; then the oldest days are deleted first")
	timeZone := flag.String("time-zone", "", "time zone for the hours in Trends, such as America/New_York (default UTC)")
	linkDays := flag.Int("link-days", 0, "let visitors make short links to results, kept for this many days; 0 for none")
	flag.IntVar(&c.MaxHomes, "homes", 0, fmt.Sprintf("let people watch their homes here: the most homes, up to %d; 0 for none", maxHomes))
	dataDir := flag.String("data-dir", "", "folder for all that is kept over a restart (default nothing is)")
	bench := flag.Bool("bench", false, "serve /bench, which logs results here (dev only)")
	health := flag.String("health", "", "check that the server at this URL answers, then exit; \"self\" is the one in this Docker container")
	flag.Parse()
	if *health == "" { // before anything that can stop it, as that may be new in this version
		log.Printf("version %s", version.Long())
	}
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
	var err error
	if c.VisitorBytes, err = readShare(*visitorGB, c.DailyBytes); err != nil {
		log.Fatalf("-visitor-gb: %v", err)
	}
	if c.Proxies, err = readProxies(*trustedProxies); err != nil {
		log.Fatalf("-trusted-proxies: %v", err)
	}
	if len(c.Proxies) > 0 && !c.TrustProxy {
		log.Fatal("-trusted-proxies needs -trust-proxy")
	}

	if c.Zone, err = readTimeZone(*timeZone); err != nil {
		log.Fatalf("-time-zone: %v", err)
	}
	if err := c.tidyBrand(); err != nil {
		log.Fatal(err)
	}

	if *health != "" {
		if *health == "self" {
			args, _ := os.ReadFile("/proc/1/cmdline") // the container's first program; unreadable means the usual port
			*health = ownHealth(string(args))
		}
		if err := checkHealth(*health); err != nil {
			log.Fatal(err)
		}
		return
	}

	static, err := fs.Sub(staticFiles, "static")
	if err != nil {
		log.Fatal(err)
	}
	password := os.Getenv("ADMIN_PASSWORD") // not an option, as those show in the list of running programs
	if c.OpenAdmin, err = readSwitch("SECUREADMIN"); err != nil {
		log.Fatal(err)
	}
	if c.AdminHosts, err = readHosts(*adminHosts); err != nil {
		log.Fatalf("-admin-hosts: %v", err)
	}
	if c.OpenAdmin && *metricsAddr != "" {
		log.Print("warning: SECUREADMIN is on, so the owner's pages ask for no password. Whoever reaches their port can read and change everything there: let only a proxy that asks for a sign-in reach it")
		if len(c.AdminHosts) == 0 {
			log.Print("warning: ADMIN_HOSTS (-admin-hosts) is empty, so if their port is 80 or 443, another website can read those pages through your browser. Set it to the name that you open them under")
		}
	}
	// Before the folder is opened, which deletes what is too old: another copy with other settings
	// may be using it.
	public, err := listen(*addr)
	if err != nil {
		log.Fatalf("-addr: %v", err)
	}
	var private net.Listener
	if *metricsAddr != "" {
		if private, err = listen(*metricsAddr); err != nil {
			log.Fatalf("-metrics-addr: %v", err)
		}
	}
	if err := c.openData(*dataDir, *logDays, *logMaxMB, *logAddresses, *linkDays, *metricsAddr, password); err != nil {
		log.Fatal(err)
	}
	if _, err := fs.Stat(static, "index.html"); err != nil {
		log.Print("warning: the page hasn't been built, so visitors get an error. Run \"npm run build\", then build this program again")
	}
	handler, tests := newHandler(static, c)
	keeping, kept := make(chan struct{}), make(chan struct{})
	if *dataDir == "" {
		close(kept)
	} else if err := tests.restore(*dataDir, time.Now()); err != nil {
		log.Printf("totals start at zero, as the saved ones can't be read: %v", err)
		close(kept)
	} else {
		go func() { tests.keepTotals(*dataDir, 10*time.Second, keeping); close(kept) }()
	}
	if *bench {
		handler = withBench(handler)
	}
	go tidy(tests, &c, keeping)
	if c.Homes != nil {
		go c.Homes.run(keeping)
	}
	srv, guarded := serving(public, handler, c)

	if private != nil {
		owners := &http.Server{Handler: ownersPages(tests, c, password), ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second}
		go func() { log.Fatal(owners.Serve(private)) }()
		log.Printf("status page on %s", siteAt(private.Addr(), "/"))
		log.Printf("metrics on %s", siteAt(private.Addr(), "/metrics"))
	}
	log.Printf("limits: %d tests at once, %d per visitor per hour, %g GB per day, %g GB of it per visitor (0 = no limit)", c.MaxTests, c.PerHour, *dailyGB, float64(c.VisitorBytes)/1e9)
	if a, ok := public.Addr().(*net.TCPAddr); ok && !a.IP.IsLoopback() && c.TrustProxy && len(c.Proxies) == 0 {
		log.Print("whoever can reach this port without the proxy can fake their address: set -trusted-proxies, or keep others out")
	}
	if c.Operator == "" || c.Contact == "" {
		log.Print("the privacy policy doesn't say who runs this site: set -operator and -contact before going public")
	}

	ended := make(chan struct{})
	srv.RegisterOnShutdown(func() { tests.stop(); tests.monitorsGone(1500 * time.Millisecond); close(ended) })
	stop, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	failed := make(chan error, 1)
	go func() { failed <- srv.Serve(guarded) }()
	log.Printf("listening on %s", siteAt(public.Addr(), ""))
	select {
	case err := <-failed:
		log.Fatal(err)
	case <-stop.Done():
	}
	cancel() // so that a second Ctrl-C ends it at once
	// Tests end at once. Data on its way between two devices gets a moment, but
	// Docker kills the process after 10 s, so give up slightly sooner.
	log.Print("stopping")
	wait, done := context.WithTimeout(context.Background(), 8*time.Second)
	defer done()
	if err := srv.Shutdown(wait); errors.Is(err, context.DeadlineExceeded) {
		log.Print("stopped with requests still running")
	}
	<-ended // Shutdown doesn't wait for it, and the log needs the tests and monitors it cut off
	// The log comes last, as it can take seconds, and Docker is about to lose patience.
	close(keeping)
	select {
	case <-kept:
	case <-time.After(500 * time.Millisecond):
	}
	c.Homes.close()
	c.Log.close(time.Second)
}

// tidy forgets what is over, in the memory and on the disk, until the program ends.
func tidy(tests *registry, c *Config, stop <-chan struct{}) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case now := <-tick.C:
			tests.sweep(now)
			c.sweepData(now)
		case <-stop:
			return
		}
	}
}

// serving makes the server for visitors, and what it listens on: public, with a door in front.
func serving(public net.Listener, handler http.Handler, c Config) (*http.Server, net.Listener) {
	// HTTP/1.1 only: HTTP/2 would multiplex the "parallel" streams onto a
	// single TCP connection and understate the result.
	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	return &http.Server{
		Handler:           handler,
		Protocols:         protocols,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    8 << 10,
		ConnContext: func(ctx context.Context, conn net.Conn) context.Context {
			return context.WithValue(ctx, guestKey{}, conn)
		},
	}, newDoor(public, c)
}

// listen reads an empty address as port 80, as Go's own server does.
func listen(addr string) (net.Listener, error) { return net.Listen("tcp", cmp.Or(addr, ":http")) }

// siteAt is a link that works on this computer. "All addresses" isn't one.
func siteAt(a net.Addr, path string) string {
	host, port, _ := net.SplitHostPort(a.String())
	if ip, err := netip.ParseAddr(host); err == nil && ip.IsUnspecified() {
		return "http://localhost:" + port + path + " and all other addresses of this computer"
	}
	return "http://" + a.String() + path
}

// openData opens what the server keeps, and refuses settings that can't work.
func (c *Config) openData(dir string, logDays int, logMaxMB int64, logAddresses string, linkDays int, metricsAddr, password string) (err error) {
	owner := metricsAddr != "" && (password != "" || c.OpenAdmin) // more than the status page
	weak := len(password) < minPassword && !c.OpenAdmin
	if owner && weak {
		return fmt.Errorf("ADMIN_PASSWORD needs at least %d characters", minPassword)
	}
	if c.MaxHomes != 0 {
		if c.MaxHomes < 0 || c.MaxHomes > maxHomes {
			return fmt.Errorf("-homes must be from 0 to %d", maxHomes)
		}
		if dir == "" {
			return errors.New("-homes needs a folder: set -data-dir")
		}
		if weak {
			return fmt.Errorf("-homes needs a password of at least %d characters in ADMIN_PASSWORD, for the page that makes invitations", minPassword)
		}
	}
	if dir == "" {
		if logDays != 0 || linkDays != 0 {
			return errors.New("-log-days and -link-days need a folder: set -data-dir")
		}
		if owner {
			log.Print("the block list needs a folder: set -data-dir")
		}
		return nil
	}
	blocked := filepath.Join(dir, "blocks.json")
	if err := openFolder(dir); err != nil {
		if logDays != 0 || linkDays != 0 || c.MaxHomes != 0 {
			return fmt.Errorf("-data-dir can't be written: %w", err)
		}
		log.Printf("nothing will be kept over a restart, as -data-dir can't be written: %v", err)
		// Blocks that can still be read go on. If some may be there that can't, better not to start
		// than to let everyone in.
		if holdsData(blocked) {
			c.clock = checkClock(dir, time.Now())
			c.Blocks, err = openBlocks(dir)
			return err
		}
		if owner {
			log.Print("there is no block list either: it needs that folder")
		}
		return nil
	}
	now := time.Now()
	if c.clock = checkClock(dir, now); c.clock.odd(now) {
		log.Printf("warning: the clock says %s, but %s was last used at %s. In case the clock is wrong, nothing old is deleted until the server has run for an hour", now.UTC().Format(time.DateTime), dir, c.clock.last.UTC().Format(time.DateTime))
	}
	if logDays != 0 {
		if err := logAllowed(*c, metricsAddr, password); err != nil {
			return err
		}
		if c.Names, err = openNames(dir); err != nil {
			return err
		}
		if c.Log, err = openLog(dir, logDays, min(logMaxMB, 1e9)*1e6, logAddresses); err != nil {
			return err
		}
		if c.Names.aside {
			c.Names.keepDamaged(now, logDays)
		}
		log.Printf("each test is logged in %s for up to %s (addresses: %s)", dir, c.Log.period(), logAddresses)
		if slices.ContainsFunc(c.Names.ranges(), func(n namedRange) bool { return fuller(plainRange(n.Range), logAddresses) }) {
			log.Printf("warning: -log-addresses is %s, but names.json has names for fuller addresses than that. They stay until you delete them, at /names", logAddresses)
		}
		if metricsAddr == "" {
			log.Print("there is no page to read the test log on: set -metrics-addr for that")
		}
	} else if leftOver(dir) {
		log.Printf("warning: tests are no longer logged, but old records are still in %s (tests-*.jsonl, names.json or names.json.damaged), and nothing deletes them. Delete them yourself, as the privacy policy says that no tests are kept", dir)
	}
	// Blocks that were made go on to their end, even if the password is taken away. A damaged list
	// has addresses too, and only an open one deletes it.
	if owner || holdsData(blocked) || holdsData(blocked+".damaged") {
		if c.Blocks, err = openBlocks(dir); err != nil {
			return err
		}
	}
	if linkDays != 0 {
		if c.Links, err = openLinks(dir, linkDays); err != nil {
			return err
		}
	} else if old := filepath.Join(dir, linksFile); holdsData(old) || holdsData(old+".damaged") {
		// Visitors were told when theirs are deleted, and that holds. The longest time leaves each
		// its own end.
		if c.OldLinks, err = openLinks(dir, maxLinkDays); err != nil {
			log.Printf("warning: short links are off, but old ones are still in %s, and nothing deletes them, as it can't be read. Delete that file yourself: %v", old, err)
		} else {
			log.Printf("short links are off, so old ones don't open any more. They are deleted from %s when their time is over", old)
		}
	}
	if c.MaxHomes != 0 {
		if c.Homes, err = openHomes(dir, c.MaxHomes, c.Contact, time.Now()); err != nil {
			return err
		}
		if metricsAddr == "" {
			log.Print("there is no page to invite homes on: set -metrics-addr for that")
		}
	} else if left, _ := filepath.Glob(filepath.Join(dir, homesFolder, "*")); len(left) > 0 {
		log.Printf("warning: homes are off, but old ones are still in %s, and nothing deletes them. Delete that folder yourself", filepath.Join(dir, homesFolder))
	}
	c.sweepData(time.Now())
	return nil
}

// sweepData deletes what is over: blocks, links and notes. The log does its own.
func (c *Config) sweepData(now time.Time) {
	c.Links.sweep(now) // looks at the clock itself
	c.OldLinks.sweep(now)
	if c.clock.odd(now) {
		return
	}
	c.Blocks.sweep(now)
	if c.Log != nil && c.Names != nil {
		c.Names.sweep(c.Log.oldest(now))
		c.Names.dropDamaged(now, max(1, c.Log.days))
	}
}

// logAllowed checks what a log of visitors needs before there may be one.
func logAllowed(c Config, metricsAddr, password string) error {
	if c.Operator == "" || c.Contact == "" {
		return errors.New("-log-days needs -operator and -contact, as visitors must be able to ask about their records")
	}
	if metricsAddr != "" && len(password) < minPassword && !c.OpenAdmin {
		return fmt.Errorf("-log-days needs a password of at least %d characters in ADMIN_PASSWORD, for the list of tests", minPassword)
	}
	return nil
}

// readSwitch reads a setting that is on or off. A typo must not pass for either.
func readSwitch(name string) (bool, error) {
	v := os.Getenv(name)
	if v == "" {
		return false, nil
	}
	on, err := strconv.ParseBool(v)
	if err != nil {
		return false, fmt.Errorf("%s must be 1 or 0", name)
	}
	return on, nil
}

// ownersPages are the status page and, behind a password, all the others.
func ownersPages(tests *registry, c Config, password string) http.Handler {
	status := onlyKnown(c.AdminHosts, privateHandler(tests, c.SiteName))
	if password == "" && !c.OpenAdmin || c.Log == nil && c.Blocks == nil && c.Links == nil && c.Homes == nil {
		return status
	}
	pages := newAdmin(c, password).handler()
	tests.ownerPage, tests.ownerOpen = "/links", c.OpenAdmin
	if c.Blocks != nil {
		tests.ownerPage = "/blocks"
	}
	if c.Log != nil {
		tests.ownerPage = "/tests"
	}
	mux := http.NewServeMux()
	for _, path := range []string{"/tests", "/tests/", "/tests.csv", "/tests.jsonl", "/trends", "/names", "/blocks", "/blocks/", "/links", "/links/", "/homes", "/homes/"} {
		mux.Handle(path, pages)
	}
	mux.Handle("/", status)
	if c.OpenAdmin {
		return onlyKnown(c.AdminHosts, mux)
	}
	return mux
}
