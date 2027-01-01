// Command finder watches a home connection step by step, and says which step
// broke: something at home, the line or provider, or the internet beyond.
package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math/rand/v2"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"

	"speedtest/version"
)

const usage = `Finds out whose fault it is when the internet drops out. Leave it running on a
computer at home that is always on, preferably connected by cable.

  finder check     check each step once, now
  finder test      measure the speed once, with the speed test in -site
  finder lag       see for a minute where delay builds up during a speed test
  finder home      test between a phone and this computer, to compare Wi-Fi and line
  finder run       watch until stopped, and save what it finds
  finder report    print what it found
  finder export    write what it found to a file, to open on the speed test page
  finder alert     set up messages about outages and slow internet, or stop them with -off
  finder pair      look after this home from anywhere, on a speed test site
  finder unpair    end that, and delete this home there
  finder install   start it now, and with this computer
  finder uninstall stop it and remove it, but keep the results
  finder version   say which version this is

Options, after the command:
`

func main() {
	if err := start(os.Args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return
		}
		fmt.Fprintln(os.Stderr, "finder:", err)
		os.Exit(1)
	}
}

func start(args []string) error {
	command := ""
	if len(args) > 0 && args[0] != "" && args[0][0] != '-' {
		command, args = args[0], args[1:]
	}
	if command == "service" { // how Windows' task scheduler starts an installed one
		return serve(args)
	}
	if command == "" && len(args) > 0 && strings.HasPrefix(args[0], "-") && !slices.Contains([]string{"-h", "-help", "--help"}, args[0]) {
		// In Docker, only the help would show, over and over.
		name := optionName(args[0])
		if name != args[0] {
			name += "=..."
		}
		return fmt.Errorf("the command is missing before the options. To watch, put \"run\" first, such as: finder run %s", name)
	}
	fs := flag.NewFlagSet("finder", flag.ContinueOnError)
	dir := fs.String("dir", "", "folder for the results (default: this user's settings folder)")
	site := fs.String("site", "", "pair: the site to pair with. run, check, install: also watch this address, such as https://speedtest.example.com/healthz; speed tests, also those of \"home\", use the same site")
	days := fs.Int("days", 30, "report: how many days to look back, up to 90")
	out := fs.String("o", "finder-results.json", "export: the file to write, or - to print it")
	after := fs.Duration("after", alertAfter, "alert: leave out outages shorter than this; without it, the limit from before stays")
	off := fs.Bool("off", false, "alert: stop the alerts and delete the address")
	invite := fs.String("invite", "", "pair: the invitation from the site's owner")
	name := fs.String("name", "", "pair: what to call this home, such as Cabin")
	force := fs.Bool("force", false, "unpair: forget it here only, without telling the site")
	asJSON := fs.Bool("json", false, "test: print the result for other programs")
	tests := fs.Int("tests", 0, "run, install: speed tests a day, up to 24, at random moments; they need -site")
	monthly := fs.Float64("monthly-gb", defaultGB, "run, install, home: the most data that speed tests may use in a month, in GB; 0 for no limit")
	noRouter := fs.Bool("no-router", false, "run, check, install: don't ask the router how much traffic it counted")
	homeOn := fs.Bool("home", false, "run, install: keep the page for tests inside the home open; \"finder home\" then shows its link")
	fresh := fs.Bool("fresh", false, "install: don't keep the options that the finder was installed with before")
	port := fs.Int("port", homePort, "home, run, install: the port for tests inside the home")
	fs.Usage = func() {
		fmt.Fprint(fs.Output(), usage)
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}
	if *site != "" {
		// Parse overlooks line breaks after a #, which would end up in the service's settings.
		if u, err := url.Parse(*site); err != nil || strings.ContainsFunc(*site, unicode.IsControl) || u.Hostname() == "" || u.Scheme != "https" && u.Scheme != "http" {
			return fmt.Errorf("%q isn't a web address", *site)
		}
	}
	if *days < 1 {
		return errors.New("-days must be at least 1")
	}
	if *tests < 0 || *tests > mostTests {
		return fmt.Errorf("-tests must be from 0 to %d", mostTests)
	}
	if !(*monthly >= 0 && *monthly <= 1e6) {
		return errors.New("-monthly-gb must be from 0 to 1000000")
	}
	if *port < 1024 || *port > 65535 {
		return errors.New("-port must be from 1024 to 65535")
	}
	if *site == "" && (*tests > 0 || command == "test") {
		return errors.New("speed tests need -site, such as -site=https://speedtest.example.com")
	}
	// What an installed finder gets besides -site. Only numbers and fixed words, which no
	// system's settings take for anything else.
	var more []string
	if *tests > 0 {
		more = append(more, fmt.Sprintf("-tests=%d", *tests))
	}
	if *tests > 0 || *monthly != defaultGB { // a phone at home can ask for tests too
		more = append(more, "-monthly-gb="+strconv.FormatFloat(*monthly, 'f', -1, 64))
	}
	if *homeOn {
		more = append(more, "-home")
	}
	if *port != homePort {
		more = append(more, fmt.Sprintf("-port=%d", *port))
	}
	if *noRouter {
		more = append(more, "-no-router")
	}
	installs := command == "install" || command == "uninstall"
	if *dir != "" && installs {
		return errors.New("an installed finder always uses its usual folder, so leave out -dir")
	}
	reads := command == "report" || command == "export" || command == "alert" || command == "home" || command == "pair" || command == "unpair"
	if *dir == "" && (reads || command == "run" || command == "background") {
		if err := elsewhere(); err != nil && reads {
			if command == "alert" {
				return errors.New("the installed finder keeps its settings private: " + asAdmin + " to set up alerts")
			}
			if command == "pair" || command == "unpair" {
				return fmt.Errorf("the installed finder keeps its settings private: %s to %s it", asAdmin, command)
			}
			if command == "home" {
				return errors.New("the installed finder keeps its link private: " + asAdmin + " to see it")
			}
			return err
		}
		d, err := defaultDir()
		if err != nil {
			return fmt.Errorf("%w; use -dir to say where to keep the results", err)
		}
		// These only make sense where the results or settings are.
		needs, what := "", ""
		switch {
		case command == "report" || command == "export":
			needs, what = logName, "see them"
		case command == "alert" && *off:
			needs, what = alertName, "stop its alerts"
		case command == "unpair":
			needs, what = pairName, "unpair it"
		case command == "pair" && *invite == "":
			needs, what = pairName, "see its link"
		}
		if needs != "" && os.Getenv("FINDER_DIR") == "" {
			if err := notHere(d, needs, leftBehind(), what); err != nil {
				return err
			}
		}
		*dir = d
	}

	switch command {
	case "version":
		fmt.Println("finder", version.Long())
		return nil
	case "check":
		if *noRouter {
			return check(realProber{*site}, *site != "")
		}
		return check(asker{realProber{*site}}, *site != "")
	case "test":
		ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer cancel()
		return testNow(ctx, *site, *asJSON, os.Stdout, nil)
	case "lag":
		if err := canPing(); err != nil {
			return err
		}
		ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer cancel()
		return showLag(ctx, realProber{}, os.Stdout)
	case "home":
		ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer cancel()
		return openHome(ctx, *dir, *site, *port, testBytes(*monthly))
	case "run":
		return run(*dir, *site, *tests, testBytes(*monthly), !*noRouter, *homeOn, *port)
	case "install":
		if err := allowed(); err != nil {
			return err
		}
		given := false
		fs.Visit(func(f *flag.Flag) { given = given || slices.Contains(serviceOptions, "-"+f.Name) })
		old, loose, err := savedOptions()
		if err != nil && !given && !*fresh {
			return fmt.Errorf("the options that the finder was installed with can't be read: %w. Give them again, or add -fresh to install without any", err)
		}
		use, say := renewed(old, loose, withSite(*site, more), given, *fresh)
		for _, line := range say {
			fmt.Println(line)
		}
		if len(use) > 0 { // through the same checks as if they were typed
			return start(append([]string{"install"}, use...))
		}
		if err := install(*site, more...); err != nil || !*homeOn {
			return err
		}
		fmt.Println("Tests inside the home stay open. To see their link, use \"home\" where it says \"report\" above.")
		return nil
	case "uninstall":
		return uninstall()
	case "alert":
		if *off {
			return removeAlerts(*dir, os.Stdout)
		}
		var limit *time.Duration // nil keeps the one from before
		fs.Visit(func(f *flag.Flag) {
			if f.Name == "after" {
				limit = after
			}
		})
		return setUpAlerts(context.Background(), *dir, limit, os.Stdin, os.Stdout)
	case "pair", "unpair":
		ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer cancel()
		c := pairCommand{dir: *dir, site: *site, invite: *invite, name: *name, out: os.Stdout, colors: colorful(os.Stdout)}
		if command == "unpair" {
			return c.unpair(ctx, *force)
		}
		return c.pair(ctx)
	case "background": // how Windows starts an installed one
		return background(*dir, *site, more...)
	case "report":
		r, err := load(*dir, time.Now())
		if err != nil {
			return err
		}
		now := time.Now()
		if r.empty(*days, now) && running(*dir) {
			fmt.Println(nothingYet)
		} else {
			report(os.Stdout, r, *days, now)
		}
		fmt.Println("\n" + pairLine(*dir, time.Now()))
		// Of this program: an installed one that watches can be older.
		fmt.Println("Version that made this report: " + version.Text() + ".")
		return nil
	case "export":
		r, err := load(*dir, time.Now())
		if err != nil {
			return err
		}
		if len(r.Hours) == 0 {
			return errors.New("nothing recorded yet")
		}
		b, from, err := exported(r)
		if err != nil {
			return err
		}
		if from > 0 { // not on stdout, which may be the file
			fmt.Fprintf(os.Stderr, "These are more results than the speed test page can open, so the file starts on %s.\n", from.time().Format("Jan 2"))
		}
		if *out == "-" {
			_, err := os.Stdout.Write(append(b, '\n'))
			return err
		}
		if err := writeOut(*out, b); err != nil {
			return err
		}
		fmt.Printf("Wrote %s\n", *out)
		return nil
	}
	fs.SetOutput(os.Stdout)
	fs.Usage()
	if command != "" {
		return fmt.Errorf("unknown command %q", command)
	}
	return nil
}

// writeOut replaces a file whole. A link stays one, and so does a device such as /dev/stdout.
func writeOut(path string, b []byte) error {
	if to, err := filepath.EvalSymlinks(path); err == nil {
		path = to
	}
	if i, err := os.Stat(path); err != nil || i.Mode().IsRegular() || i.IsDir() {
		return replace(path, b, 0o644)
	}
	f, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	return cmp.Or(err, f.Close())
}

// exported is the file for the page. If it would be too big to open, it goes without the
// oldest results, and starts at `from`.
func exported(r results) (b []byte, from ms, err error) {
	b, err = json.Marshal(r)
	if err != nil || len(b) <= mostUnpacked {
		return b, 0, err
	}
	if _, from, err = pack(&r); err != nil {
		return nil, 0, err
	}
	b, err = json.Marshal(r)
	return b, from, err
}

func run(dir, site string, tests int, monthly int64, router, homeOn bool, port int) error {
	if err := canPing(); err != nil {
		return err
	}
	s, unlock, err := openStore(dir, func(line string) { fmt.Println(time.Now().Format("Jan 2 15:04:05 ") + line) })
	if err != nil {
		return err
	}
	defer unlock()
	s.say("Version: %s.", version.Long())
	s.say("Watching. Results are kept in %s", dir)
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	b := &beside{}
	var lines []time.Time
	if r, err := load(dir, time.Now()); err == nil {
		b.past.add(r.Tests...)
		lines = lately(r.Tests, time.Now())
	}
	var jobs []func(context.Context)
	if router {
		b.meter = &meter{b: b, find: findCounter, say: s.say}
		jobs = append(jobs, b.meter.run)
	}
	sender := newPairSender(dir, site, b, s.say, rand.Float64)
	jobs = append(jobs, sender.run)
	told := openAlerts(dir, s.say)
	t := &tester{
		perDay: tests, most: monthly, lines: lines, dir: dir, b: b, say: s.say, alerts: told, save: func(r speedTest) { s.speed(r); sender.more(false) }, luck: rand.Float64, how: ownConnection,
		test: func(ctx context.Context, most int64) (speedTest, int64, int64, error) {
			return measure(ctx, site, most, nil)
		},
	}
	keeper := &homeKeeper{dir: dir, always: homeOn, port: port, site: site, t: t, say: s.say, files: homeFiles, listen: listenHome}
	jobs = append(jobs, keeper.run)
	if tests > 0 {
		jobs = append(jobs, t.run)
		limit := "without a limit for their data"
		if monthly > 0 {
			limit = fmt.Sprintf("with at most %s a month", dataText(float64(monthly)/1e6))
		}
		s.say("Speed tests a day: %d, at random moments, %s.", tests, limit)
	}
	watchBeside(ctx, realProber{site}, pairJournal{s, sender}, told, site != "", b, jobs...)
	return nil
}

// watchAndTell runs the checks, and beside them the alerts.
func watchAndTell(ctx context.Context, p prober, j journal, a *alerts, hasSite bool) {
	watchBeside(ctx, p, j, a, hasSite, nil)
}

// watchBeside also runs other jobs, which share what they know through `b`.
func watchBeside(ctx context.Context, p prober, j journal, a *alerts, hasSite bool, b *beside, jobs ...func(context.Context)) {
	told := &alerting{journal: j, alerts: a}
	told.w = newWatcher(p, told, hasSite)
	told.w.beside = b
	var wg sync.WaitGroup
	wg.Go(func() { a.run(ctx) })
	for _, job := range jobs {
		wg.Go(func() { job(ctx) })
	}
	told.w.run(ctx)
	wg.Wait()
}

// asker also asks the router if it counts traffic, once and only for "check".
type asker struct{ realProber }

func (asker) counts(router netip.Addr) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_, err := findCounter(ctx, router)
	return err == nil
}

// canPing tells apart a system that forbids pings from a network that is down.
func canPing() error {
	_, err := ping(publicServices[0], 1, time.Millisecond)
	if errors.Is(err, errForbidden) {
		return fmt.Errorf("%w. An administrator can allow it with:\n  sudo sysctl -w net.ipv4.ping_group_range=\"0 2147483647\"", err)
	}
	return nil
}

// check looks at each step once and prints what it sees.
func check(p prober, hasSite bool) error {
	if err := canPing(); err != nil {
		return err
	}
	line := func(name string, ok bool, yes, no string) {
		if !ok {
			yes = no
		}
		fmt.Printf("%-14s %s\n", name, yes)
	}
	n := p.network()
	if n.offline {
		fmt.Println("This computer has no network at all.")
		return nil
	}
	if n.six {
		fmt.Println(onlySix)
	}
	rtt, ok := p.router(n.router, true)
	if n.router.IsValid() {
		line("Router", ok, fmt.Sprintf("answers in %.1f ms", millis(rtt)), "doesn't answer")
	} else {
		line("Router", false, "", "can't be found")
	}
	if a, ok := p.(interface{ counts(netip.Addr) bool }); ok && n.router.IsValid() {
		line("Traffic", a.counts(n.router), "the router counts it, so the finder can tell when your home uses the line", "the router offers no count, so what your home uses stays unknown")
	}
	var near [len(publicServices)]bool
	if x, ok := p.(nearer); ok && !n.vpn {
		near, _ = x.near()
	}
	if n.vpn {
		line("Provider", false, "", "hidden, because internet traffic goes through a VPN")
	} else {
		at := p.findProvider(n.router)
		line("Provider", at > 0, fmt.Sprintf("answers, %d steps away", at), "can't be checked: nothing recognizable answers")
	}
	if b, ok := p.(interface {
		behind(netip.Addr) (netip.Addr, bool)
	}); ok && !n.vpn && !n.six {
		second, shared := b.behind(n.router)
		if second.IsValid() {
			line("Second router", true, fmt.Sprintf("perhaps, as %s answers right after yours. It may be the provider's box, or inside the provider's network. If it is in your home, two routers in a row can trouble games and calls: set one of them to bridge or access point mode", second), "")
		}
		if shared {
			line("Your address", true, "is probably shared with other homes by your provider, so nobody can connect to yours from outside. For a server or some games, ask the provider for an address of your own, or use IPv6", "")
		}
	}
	answered, services := 0, 0
	for i := range publicServices {
		if near[i] {
			line(publicNames[i], true, fmt.Sprintf("something in your home answers for %s itself, so the finder goes by the other services", publicServices[i]), "")
			continue
		}
		services++
		if _, ok := p.public(i, true); ok {
			answered++
		}
	}
	over := "Internet"
	x, both := p.(sixer)
	if both = both && !n.six; both {
		over = "Over IPv4"
	}
	line(over, answered > 0, fmt.Sprintf("%d of %d services answer", answered, services), "doesn't answer")
	if f, ok := p.(interface{ fullPackets() (lost, size int) }); ok && answered > 1 && !n.six {
		if lost, size := f.fullPackets(); lost > 1 {
			line("Large packets", true, fmt.Sprintf("may get lost: %d of %d services answer small pings but none of %d bytes, and nothing says that those are too long. If some sites hang or uploads stall, it may be the router, a VPN or the provider. It may also mean nothing, as some networks block large pings", lost, len(publicServices), size), "")
		}
	}
	if both {
		if has, works := x.six(true); has {
			line("Over IPv6", works, "answers", "doesn't answer, though this computer has an address for it: the router, the provider or a VPN")
		} else {
			line("Over IPv6", false, "", "not in use here, so programs use IPv4")
		}
	}
	line("Name lookups", p.lookup(), "work", "don't work")
	if hasSite {
		works, known := visitSite(p)
		no := "doesn't answer"
		if !known {
			no = "can't be checked while name lookups don't work or a sign-in page is in the way"
		}
		line("Your site", works, "answers", no)
	}
	return nil
}
