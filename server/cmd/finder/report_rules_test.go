package main

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	fndreportRulesSecond ms = 1000
	fndreportRulesMinute    = 60 * fndreportRulesSecond
	fndreportRulesHour      = 60 * fndreportRulesMinute
	fndreportRulesDay       = 24 * fndreportRulesHour

	fndreportRulesNoRouter   = "Your router doesn't answer reliably, so problems at home may be listed as unclear."
	fndreportRulesNoProvider = "The provider's first step doesn't answer reliably, so problems there are listed as after your router."
	fndreportRulesVPN        = "This computer sends its internet traffic through a VPN, which hides the provider. For that, run the finder on a computer without one."
	fndreportRulesNothing    = "Nothing recorded in this period. Start watching with: finder run\n"
)

// The report is in local time, so these times are too: they print the same in any zone.
var fndreportRulesNow = time.Date(2026, 12, 28, 12, 0, 0, 0, time.Local)

// fndreportRulesAgo is a moment before now.
func fndreportRulesAgo(m ms) ms { return at(fndreportRulesNow) - m }

// fndreportRulesGood is a full hour in which every step could be checked.
func fndreportRulesGood(ago ms) hour {
	return hour{At: fndreportRulesAgo(ago), Watched: fndreportRulesHour, Rounds: 1800, Router: 1800, Provider: 1800, RouterPing: 2, InternetPing: 15}
}

func fndreportRulesPrint(r results, days int) string {
	var b strings.Builder
	report(&b, r, days, fndreportRulesNow)
	return b.String()
}

func fndreportRulesSame(t *testing.T, got, want string) {
	t.Helper()
	if got != want {
		t.Errorf("got:\n%s\nwant:\n%s", got, want)
	}
}

// fndreportRulesLine returns the only line that starts like this, or "" if there is none.
func fndreportRulesLine(t *testing.T, text, start string) string {
	t.Helper()
	found := ""
	for line := range strings.Lines(text) {
		if strings.HasPrefix(line, start) {
			if found != "" {
				t.Errorf("more than one line starts with %q in:\n%s", start, text)
			}
			found = strings.TrimSuffix(line, "\n")
		}
	}
	return found
}

func TestRulesLasted_fndreport(t *testing.T) {
	for _, c := range []struct {
		name string
		m    ms
		want string
	}{
		{"never zero", 0, "1 s"},
		{"just under half a second more", 1499, "1 s"},
		{"half a second more", 1500, "2 s"},
		{"first that rounds to a minute", 59_500, "1 min"},
		{"first that rounds to an hour", fndreportRulesHour - 500, "1 h"},
		{"seconds are left out after an hour", fndreportRulesHour + 59*fndreportRulesSecond, "1 h"},
		{"hours and minutes", 2*fndreportRulesHour + 10*fndreportRulesMinute, "2 h 10 min"},
		{"last in hours", 2*fndreportRulesDay - 501, "47 h 59 min"},
		{"first in days", 2*fndreportRulesDay - 500, "2 days"},
		{"days and hours", 89*fndreportRulesDay + 23*fndreportRulesHour + 59*fndreportRulesMinute, "89 days 23 h"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := lasted(c.m); got != c.want {
				t.Errorf("lasted(%d) = %q, want %q", c.m, got, c.want)
			}
		})
	}
}

func TestRulesExplain_fndreport(t *testing.T) {
	for _, c := range []struct {
		name  string
		fault fault
		vpn   bool
		want  string
	}{
		// A VPN can only be to blame for what is after the router.
		{"home with a VPN", atHome, true, "The problem is at home: this computer's Wi-Fi or cable, or the router."},
		{"line", onLine, false, "Your router works, but the provider doesn't answer: the modem, the line or the provider."},
		{"beyond", beyond, false, "Your line to the provider works. The problem is in the provider's network or beyond."},
		{"after the router", pastHome, false, "Your router works. The problem is after it: the modem, the line or the provider."},
		{"after the router with a VPN", pastHome, true, "Your router works. The problem is after it, and may be the VPN."},
		{"lookups", lookups, false, "The internet works, but looking up website names (DNS) doesn't."},
		{"site", siteDown, false, "The internet works, but your site doesn't answer."},
		{"unclear", unclear, false, "Your router doesn't answer pings, so it isn't clear where the problem is."},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := explain(c.fault, c.vpn); got != c.want {
				t.Errorf("explain(%q, %v) = %q, want %q", c.fault, c.vpn, got, c.want)
			}
		})
	}
}

func TestRulesLimits_fndreport(t *testing.T) {
	for _, c := range []struct {
		name                  string
		router, provider, vpn int // of 1000 rounds
		want                  []string
	}{
		{"half is enough for both", 500, 500, 0, nil},
		{"router just under half", 499, 1000, 0, []string{fndreportRulesNoRouter}},
		{"provider just under half", 1000, 499, 0, []string{fndreportRulesNoProvider}},
		{"VPN half the time isn't the reason", 1000, 499, 500, []string{fndreportRulesNoProvider}},
		{"VPN most of the time is", 1000, 499, 501, []string{fndreportRulesVPN}},
		{"VPN and a silent router", 0, 0, 1000, []string{fndreportRulesNoRouter, fndreportRulesVPN}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := limits(hour{Rounds: 1000, Router: c.router, Provider: c.provider, VPN: c.vpn}); !slices.Equal(got, c.want) {
				t.Errorf("router %d, provider %d, VPN %d of 1000:\ngot  %q\nwant %q", c.router, c.provider, c.vpn, got, c.want)
			}
		})
	}
}

func TestRulesReport_fndreport(t *testing.T) {
	t.Run("every kind of outage in full", func(t *testing.T) {
		r := results{Hours: []hour{fndreportRulesGood(3 * fndreportRulesHour)}}
		// Oldest first, as they are stored, and in another order than the totals.
		for i, f := range []fault{siteDown, lookups, unclear, beyond, pastHome, onLine, atHome, onLine} {
			start := fndreportRulesAgo(3*fndreportRulesHour) + ms(i)*fndreportRulesMinute
			r.Outages = append(r.Outages, outage{Start: start, End: start + ms(i+3)*fndreportRulesSecond, Fault: f, Offline: f == atHome})
		}
		fndreportRulesSame(t, fndreportRulesPrint(r, 30), `Watched for 1 h since Mon Dec 28.

Where the problem was          Outages   In total
At home                              1   9 s
Modem, line or provider              2   18 s
After your router                    1   7 s
Provider's network or beyond         1   6 s
Unclear                              1   5 s
Name lookups (DNS)                   1   4 s
Your site                            1   3 s

Started              Lasted       Where
Mon Dec 28 09:07:00  10 s         Modem, line or provider
Mon Dec 28 09:06:00  9 s          At home (this computer had no network)
Mon Dec 28 09:05:00  8 s          Modem, line or provider
Mon Dec 28 09:04:00  7 s          After your router
Mon Dec 28 09:03:00  6 s          Provider's network or beyond
Mon Dec 28 09:02:00  5 s          Unclear
Mon Dec 28 09:01:00  4 s          Name lookups (DNS)
Mon Dec 28 09:00:00  3 s          Your site

Typical ping: 15 ms to the internet, 2.0 ms to your router. Lost pings: 0.0%.
`)
	})

	t.Run("a fault it doesn't know is counted as unclear", func(t *testing.T) {
		start := fndreportRulesAgo(2 * fndreportRulesHour)
		got := fndreportRulesPrint(results{
			Hours:   []hour{fndreportRulesGood(2 * fndreportRulesHour)},
			Outages: []outage{{Start: start, End: start + 4000, Fault: "newer"}, {Start: start + 9000, End: start + 12_000, Fault: unclear}},
		}, 30)
		if line := fndreportRulesLine(t, got, "Unclear"); line != "Unclear                              2   7 s" {
			t.Errorf("%q in:\n%s", line, got)
		}
	})

	t.Run("short outages are added up before rounding", func(t *testing.T) {
		start := fndreportRulesAgo(2 * fndreportRulesHour)
		r := results{Hours: []hour{fndreportRulesGood(2 * fndreportRulesHour)}}
		for i := range ms(3) {
			r.Outages = append(r.Outages, outage{Start: start + i*10_000, End: start + i*10_000 + 1400, Fault: beyond})
		}
		got := fndreportRulesPrint(r, 30)
		if line := fndreportRulesLine(t, got, "Provider's"); line != "Provider's network or beyond         3   4 s" { // 4.2, not 3 times 1
			t.Errorf("%q in:\n%s", line, got)
		}
	})

	for _, c := range []struct {
		n       int
		earlier string
	}{{20, ""}, {21, "and 1 earlier"}} {
		t.Run(fmt.Sprintf("%d outages", c.n), func(t *testing.T) {
			r := results{Hours: []hour{fndreportRulesGood(2 * fndreportRulesHour)}}
			for i := range c.n {
				start := fndreportRulesAgo(2*fndreportRulesHour) + ms(i)*fndreportRulesMinute
				r.Outages = append(r.Outages, outage{Start: start, End: start + 2000, Fault: onLine})
			}
			got := fndreportRulesPrint(r, 30)
			var rows []string
			for line := range strings.Lines(got) {
				if strings.HasPrefix(line, "Mon Dec 28 10:") {
					rows = append(rows, line[11:19])
				}
			}
			var want []string
			for i := c.n - 1; i >= c.n-20; i-- { // the latest 20, newest first
				want = append(want, fmt.Sprintf("10:%02d:00", i))
			}
			if !slices.Equal(rows, want) {
				t.Errorf("listed %q, want %q", rows, want)
			}
			if line := fndreportRulesLine(t, got, "and "); line != c.earlier {
				t.Errorf("%q, want %q", line, c.earlier)
			}
			// The totals still have all of them.
			if line, want := fndreportRulesLine(t, got, "Modem"), fmt.Sprintf("Modem, line or provider %14d   %s", c.n, lasted(ms(c.n)*2000)); line != want {
				t.Errorf("%q, want %q", line, want)
			}
		})
	}
}

func TestRulesPeriod_fndreport(t *testing.T) {
	from := fndreportRulesAgo(2 * fndreportRulesDay)

	t.Run("an outage that ended before it is left out", func(t *testing.T) {
		got := fndreportRulesPrint(results{
			Hours:   []hour{fndreportRulesGood(fndreportRulesHour)},
			Outages: []outage{{Start: from - 5000, End: from - 1, Fault: onLine}},
		}, 2)
		if fndreportRulesLine(t, got, "No outages.") == "" {
			t.Errorf("ended 1 ms before the period:\n%s", got)
		}
	})

	t.Run("an outage that reaches into it counts whole", func(t *testing.T) {
		got := fndreportRulesPrint(results{
			Hours:   []hour{fndreportRulesGood(fndreportRulesHour)},
			Outages: []outage{{Start: from - 5000, End: from, Fault: onLine}},
		}, 2)
		if line := fndreportRulesLine(t, got, "Sat Dec 26"); line != "Sat Dec 26 11:59:55  5 s          Modem, line or provider" {
			t.Errorf("%q in:\n%s", line, got)
		}
	})

	t.Run("an hour that ended as it began is left out", func(t *testing.T) {
		h := fndreportRulesGood(0)
		h.At = from - fndreportRulesHour
		fndreportRulesSame(t, fndreportRulesPrint(results{Hours: []hour{h}}, 2), fndreportRulesNothing)
	})

	t.Run("an hour that reaches into it counts", func(t *testing.T) {
		h := fndreportRulesGood(0)
		h.At = from - fndreportRulesHour + 1
		got := fndreportRulesPrint(results{Hours: []hour{h}}, 2)
		if line := fndreportRulesLine(t, got, "Watched"); line != "Watched for 1 h since Sat Dec 26." {
			t.Errorf("%q in:\n%s", line, got)
		}
	})

	t.Run("older hours change nothing", func(t *testing.T) {
		old := hour{
			At: from - fndreportRulesDay, Watched: fndreportRulesHour, Rounds: 1800, Lost: 900, VPN: 1800, RouterPing: 90, InternetPing: 900,
			Steps: tally{{1800, 900, 0}, {1800, 900, 0}, {1800, 900, 0}},
		}
		a, b := fndreportRulesGood(fndreportRulesDay), fndreportRulesGood(fndreportRulesHour)
		fndreportRulesSame(t, fndreportRulesPrint(results{Hours: []hour{old, a, b}}, 2), `Watched for 2 h since Sun Dec 27.

No outages.

Typical ping: 15 ms to the internet, 2.0 ms to your router. Lost pings: 0.0%.
`)
	})

	t.Run("outages without any watched hour", func(t *testing.T) {
		r := results{Outages: []outage{{Start: from + 1, End: from + 2, Fault: atHome}}}
		fndreportRulesSame(t, fndreportRulesPrint(r, 2), `Where the problem was          Outages   In total
At home                              1   1 s

Started              Lasted       Where
`+(from+1).time().Format("Mon Jan 2 15:04:05")+`  1 s          At home
`)
	})

	t.Run("the results stay as they were", func(t *testing.T) {
		r := results{Hours: []hour{fndreportRulesGood(fndreportRulesHour)}, Outages: []outage{
			{Start: from - 9000, End: from - 8000, Fault: atHome}, {Start: from + 1000, End: from + 2000, Fault: beyond},
		}}
		before := slices.Clone(r.Outages)
		fndreportRulesPrint(r, 2)
		if !slices.Equal(r.Outages, before) {
			t.Errorf("got %v, want %v", r.Outages, before)
		}
	})
}

func TestRulesPings_fndreport(t *testing.T) {
	line := func(t *testing.T, hours ...hour) string {
		t.Helper()
		for i := range hours {
			hours[i].At = fndreportRulesAgo(ms(len(hours)-i) * fndreportRulesHour)
		}
		return fndreportRulesLine(t, fndreportRulesPrint(results{Hours: hours}, 30), "Typical ping")
	}
	for _, c := range []struct {
		name  string
		hours []hour
		want  string
	}{
		{"a silent router isn't mentioned", []hour{{Rounds: 100, InternetPing: 19.6}},
			"Typical ping: 20 ms to the internet. Lost pings: 0.0%."},
		{"without internet there is no ping to speak of", []hour{{Rounds: 100, RouterPing: 3}}, ""},
		{"hours without an answer don't lower it", []hour{{Rounds: 100}, {Rounds: 100}, {Rounds: 100, RouterPing: 1.26, InternetPing: 31}},
			"Typical ping: 31 ms to the internet, 1.3 ms to your router. Lost pings: 0.0%."},
		{"one bad hour doesn't move it", []hour{{Rounds: 100, RouterPing: 80, InternetPing: 900}, {Rounds: 100, RouterPing: 2, InternetPing: 12}, {Rounds: 100, RouterPing: 3, InternetPing: 14}},
			"Typical ping: 14 ms to the internet, 3.0 ms to your router. Lost pings: 0.0%."},
		{"loss is a share of all pings, not of hours", []hour{{Rounds: 100, Lost: 10, InternetPing: 10}, {Rounds: 1900, Lost: 14, InternetPing: 10}},
			"Typical ping: 10 ms to the internet. Lost pings: 1.2%."},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := line(t, c.hours...); got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}

func TestRulesJustStarted_fndreport(t *testing.T) {
	const young = "It has only just started, so it can't yet tell which steps it can check."
	for _, c := range []struct {
		name   string
		rounds []int // in each hour
		want   string
	}{
		{"29 rounds", []int{29}, young + "\n"},
		{"30 rounds over two hours", []int{14, 16}, fndreportRulesNoRouter + "\n" + fndreportRulesNoProvider + "\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			var r results
			for i, n := range c.rounds {
				r.Hours = append(r.Hours, hour{At: fndreportRulesAgo(ms(len(c.rounds)-i) * fndreportRulesHour), Watched: fndreportRulesMinute / 2, Rounds: n})
			}
			_, end, _ := strings.Cut(fndreportRulesPrint(r, 30), "No outages.\n\n")
			fndreportRulesSame(t, end, c.want)
		})
	}
}

func TestRulesTroublesComeBeforeLimits_fndreport(t *testing.T) {
	h := fndreportRulesGood(fndreportRulesHour)
	h.Provider = 0
	h.Steps = tally{{1800, 0, 0}, {0, 0, 0}, {1800, 0, 0}}
	_, end, _ := strings.Cut(fndreportRulesPrint(results{Hours: []hour{h, h}}, 30), "Lost pings: 0.0%.\n")
	fndreportRulesSame(t, end, `In none of 2 hours 1% or more of pings got lost.
In none of 2 hours 5% or more of pings took 60 ms longer than usual.
`+fndreportRulesNoProvider+"\n")
}

// The README has people set TZ, so that times are those on their clock.
func TestRulesLocalTime_fndreport(t *testing.T) {
	was := time.Local
	defer func() { time.Local = was }()
	time.Local = time.FixedZone("", -5*3600)
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	start := at(time.Date(2026, 12, 28, 3, 4, 5, 0, time.UTC))
	var b strings.Builder
	report(&b, results{
		Hours:   []hour{{At: at(time.Date(2026, 12, 28, 3, 0, 0, 0, time.UTC)), Watched: fndreportRulesHour, Rounds: 1800}},
		Outages: []outage{{Start: start, End: start + 7000, Fault: atHome}},
	}, 30, now)
	if got := fndreportRulesLine(t, b.String(), "Watched"); got != "Watched for 1 h since Sun Dec 27." {
		t.Errorf("%q", got)
	}
	if got := fndreportRulesLine(t, b.String(), "Sun Dec 27"); got != "Sun Dec 27 22:04:05  7 s          At home" {
		t.Errorf("%q in:\n%s", got, &b)
	}
}
