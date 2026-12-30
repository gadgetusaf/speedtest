package main

import (
	"fmt"
	"io"
	"slices"
	"time"
)

// explain says where an outage was, for a line of its own.
func explain(f fault, vpn bool) string {
	switch f {
	case atHome:
		return "The problem is at home: this computer's Wi-Fi or cable, or the router."
	case onLine:
		return "Your router works, but the provider doesn't answer: the modem, the line or the provider."
	case beyond:
		return "Your line to the provider works. The problem is in the provider's network or beyond."
	case pastHome:
		if vpn {
			return "Your router works. The problem is after it, and may be the VPN."
		}
		return "Your router works. The problem is after it: the modem, the line or the provider."
	case lookups:
		return "The internet works, but looking up website names (DNS) doesn't."
	case siteDown:
		return "The internet works, but your site doesn't answer."
	}
	return "Your router doesn't answer pings, so it isn't clear where the problem is."
}

var faultNames = []struct {
	fault fault
	name  string
}{
	{atHome, "At home"}, {onLine, "Modem, line or provider"}, {pastHome, "After your router"}, {beyond, "Provider's network or beyond"},
	{unclear, "Unclear"}, {lookups, "Name lookups (DNS)"}, {siteDown, "Your site"},
}

func (f fault) String() string {
	for _, n := range faultNames {
		if n.fault == f {
			return n.name
		}
	}
	return "Unclear"
}

// lasted writes 3 s, 1 min 5 s or 2 h 10 min.
func lasted(m ms) string {
	s := max(1, int(m.dur().Round(time.Second).Seconds()))
	two := func(a int, x string, b int, y string) string {
		if b == 0 {
			return fmt.Sprintf("%d %s", a, x)
		}
		return fmt.Sprintf("%d %s %d %s", a, x, b, y)
	}
	switch {
	case s < 60:
		return fmt.Sprintf("%d s", s)
	case s < 3600:
		return two(s/60, "min", s%60, "s")
	case s < 48*3600:
		return two(s/3600, "h", s/60%60, "min")
	}
	return two(s/86400, "days", s/3600%24, "h")
}

const (
	listed  = 20
	settled = 30 // rounds before it is clear which steps answer
)

// report prints the last days in words.
func report(out io.Writer, r results, days int, now time.Time) {
	from := at(now.Add(-time.Duration(min(days, 90)) * 24 * time.Hour)) // no more is kept
	var sum hour
	var routerPings, publicPings []float64
	var first ms
	var hours []hour
	for _, h := range r.Hours {
		if h.At+ms(time.Hour.Milliseconds()) <= from {
			continue
		}
		if first == 0 {
			first = h.At
		}
		sum = join(sum, h)
		hours = append(hours, h)
		if h.RouterPing > 0 {
			routerPings = append(routerPings, h.RouterPing)
		}
		if h.InternetPing > 0 {
			publicPings = append(publicPings, h.InternetPing)
		}
	}
	outages := slices.DeleteFunc(slices.Clone(r.Outages), func(o outage) bool { return o.End < from })
	tests := slices.DeleteFunc(slices.Clone(r.Tests), func(t speedTest) bool { return t.At < from })
	if sum.Rounds == 0 && len(outages) == 0 && len(tests) == 0 {
		fmt.Fprintln(out, "Nothing recorded in this period. Start watching with: finder run")
		return
	}
	const stamp = "Mon Jan 2 15:04:05"
	if sum.Rounds > 0 { // a power cut can lose the hour of an outage
		fmt.Fprintf(out, "Watched for %s since %s.\n\n", lasted(sum.Watched), first.time().Format("Mon Jan 2"))
	}

	if len(outages) == 0 && sum.Rounds > 0 {
		fmt.Fprintln(out, "No outages.")
	} else if len(outages) > 0 {
		fmt.Fprintf(out, "%-30s %7s   %s\n", "Where the problem was", "Outages", "In total")
		for _, n := range faultNames {
			count, total := 0, ms(0)
			for _, o := range outages {
				if o.Fault.String() == n.name {
					count++
					total += o.End - o.Start
				}
			}
			if count > 0 {
				fmt.Fprintf(out, "%-30s %7d   %s\n", n.name, count, lasted(total))
			}
		}
		fmt.Fprintf(out, "\n%-20s %-12s %s\n", "Started", "Lasted", "Where")
		for _, o := range slices.Backward(outages[max(0, len(outages)-listed):]) {
			note := ""
			if o.Offline {
				note = " (this computer had no network)"
			}
			fmt.Fprintf(out, "%-20s %-12s %s%s\n", o.Start.time().Format(stamp), lasted(o.End-o.Start), o.Fault, note)
		}
		if n := len(outages) - listed; n > 0 {
			fmt.Fprintf(out, "and %d earlier\n", n)
		}
	}

	speeds := testsText(tests)
	if sum.Rounds > 0 || len(speeds) > 0 {
		fmt.Fprintln(out)
	}
	for _, line := range speeds {
		fmt.Fprintln(out, line)
	}
	if sum.Rounds == 0 {
		return
	}
	if len(publicPings) > 0 {
		fmt.Fprintf(out, "Typical ping: %.0f ms to the internet", median(publicPings))
		if len(routerPings) > 0 {
			fmt.Fprintf(out, ", %.1f ms to your router", median(routerPings))
		}
		fmt.Fprintf(out, ". Lost pings: %.1f%%.\n", 100*float64(sum.Lost)/float64(sum.Rounds))
	}
	for _, line := range troubles(hours, r.Hours) {
		fmt.Fprintln(out, line)
	}
	for _, line := range useText(hours, r.Hours) {
		fmt.Fprintln(out, line)
	}
	for _, line := range namesText(hours, outages) {
		fmt.Fprintln(out, line)
	}
	if sum.Rounds < settled {
		fmt.Fprintln(out, "It has only just started, so it can't yet tell which steps it can check.")
		return
	}
	for _, line := range limits(sum) {
		fmt.Fprintln(out, line)
	}
}

// limits says what the finder couldn't check, and so couldn't blame.
func limits(h hour) []string {
	var out []string
	share := func(n int) float64 { return float64(n) / float64(h.Rounds) }
	if share(h.Router) < 0.5 {
		out = append(out, "Your router doesn't answer reliably, so problems at home may be listed as unclear.")
	}
	switch {
	case share(h.VPN) > 0.5:
		out = append(out, "This computer sends its internet traffic through a VPN, which hides the provider. For that, run the finder on a computer without one.")
	case share(h.Provider) < 0.5:
		out = append(out, "The provider's first step doesn't answer reliably, so problems there are listed as after your router.")
	}
	return out
}
