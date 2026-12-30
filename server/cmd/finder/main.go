// Command finder watches a home connection step by step, and says which step
// broke: something at home, the line or provider, or the internet beyond.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
)

const usage = `Finds out whose fault it is when the internet drops out. Leave it running on a
computer at home that is always on, preferably connected by cable.

  finder check     check each step once, now
  finder lag       see for a minute where delay builds up during a speed test
  finder run       watch until stopped, and save what it finds
  finder report    print what it found
  finder export    write what it found to a file, to open on the speed test page
  finder alert     set up messages about outages, or stop them with -off
  finder install   start it now, and with this computer
  finder uninstall stop it and remove it, but keep the results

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
	fs := flag.NewFlagSet("finder", flag.ContinueOnError)
	dir := fs.String("dir", "", "folder for the results (default: this user's settings folder)")
	site := fs.String("site", "", "run, check, install: also watch this address, such as https://speedtest.example.com/healthz")
	days := fs.Int("days", 30, "report: how many days to look back, up to 90")
	out := fs.String("o", "finder-results.json", "export: the file to write, or - to print it")
	after := fs.Duration("after", alertAfter, "alert: leave out outages shorter than this")
	off := fs.Bool("off", false, "alert: stop the alerts and delete the address")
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
	installs := command == "install" || command == "uninstall"
	if *dir != "" && installs {
		return errors.New("an installed finder always uses its usual folder, so leave out -dir")
	}
	reads := command == "report" || command == "export" || command == "alert"
	if *dir == "" && (reads || command == "run" || command == "background") {
		if err := elsewhere(); err != nil && reads {
			if command == "alert" {
				return errors.New("the installed finder keeps its settings private: use sudo to set up alerts")
			}
			return err
		}
		d, err := defaultDir()
		if err != nil {
			return fmt.Errorf("%w; use -dir to say where to keep the results", err)
		}
		*dir = d
	}

	switch command {
	case "check":
		return check(realProber{*site}, *site != "")
	case "lag":
		if err := canPing(); err != nil {
			return err
		}
		ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer cancel()
		return showLag(ctx, realProber{}, os.Stdout)
	case "run":
		return run(*dir, *site)
	case "install":
		return install(*site)
	case "uninstall":
		return uninstall()
	case "alert":
		if *off {
			return removeAlerts(*dir, os.Stdout)
		}
		return setUpAlerts(context.Background(), *dir, *after, os.Stdin, os.Stdout)
	case "background": // how Windows starts an installed one
		return background(*dir, *site)
	case "report":
		r, err := load(*dir, time.Now())
		if err != nil {
			return err
		}
		report(os.Stdout, r, *days, time.Now())
		return nil
	case "export":
		r, err := load(*dir, time.Now())
		if err != nil {
			return err
		}
		if len(r.Hours) == 0 {
			return errors.New("nothing recorded yet")
		}
		b, err := json.Marshal(r)
		if err != nil {
			return err
		}
		if *out == "-" {
			_, err := os.Stdout.Write(append(b, '\n'))
			return err
		}
		if err := replace(*out, b, 0o644); err != nil {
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

func run(dir, site string) error {
	if err := canPing(); err != nil {
		return err
	}
	s, unlock, err := openStore(dir, func(line string) { fmt.Println(time.Now().Format("Jan 2 15:04:05 ") + line) })
	if err != nil {
		return err
	}
	defer unlock()
	s.say("Watching. Results are kept in %s", dir)
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	watchAndTell(ctx, realProber{site}, s, openAlerts(dir, s.say), site != "")
	return nil
}

// watchAndTell runs the checks, and beside them the alerts.
func watchAndTell(ctx context.Context, p prober, j journal, a *alerts, hasSite bool) {
	told := &alerting{journal: j, alerts: a}
	told.w = newWatcher(p, told, hasSite)
	var wg sync.WaitGroup
	wg.Go(func() { a.run(ctx) })
	told.w.run(ctx)
	wg.Wait()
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
	if n.noIPv4 {
		fmt.Println(noIPv4)
		return nil
	}
	if n.offline {
		fmt.Println("This computer has no network at all.")
		return nil
	}
	rtt, ok := p.router(n.router, true)
	if n.router.IsValid() {
		line("Router", ok, fmt.Sprintf("answers in %.1f ms", millis(rtt)), "doesn't answer")
	} else {
		line("Router", false, "", "can't be found")
	}
	if n.vpn {
		line("Provider", false, "", "hidden, because internet traffic goes through a VPN")
	} else {
		at := p.findProvider(n.router)
		line("Provider", at > 0, fmt.Sprintf("answers, %d steps away", at), "can't be checked: nothing recognizable answers")
	}
	answered := 0
	for i := range publicServices {
		if _, ok := p.public(i, true); ok {
			answered++
		}
	}
	line("Internet", answered > 0, fmt.Sprintf("%d of %d services answer", answered, len(publicServices)), "doesn't answer")
	line("Name lookups", p.lookup(), "work", "don't work")
	if hasSite {
		line("Your site", p.site(), "answers", "doesn't answer")
	}
	return nil
}
