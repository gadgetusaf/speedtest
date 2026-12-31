package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
	_ "time/tzdata" // the clock changes below must not depend on the computer
)

const (
	fndreportSequenceMinute = 60_000
	fndreportSequenceHour   = 60 * fndreportSequenceMinute
	fndreportSequenceTable  = "Where the problem was          Outages   In total"
	fndreportSequenceHead   = "Started              Lasted       Where"
)

// fndreportSequenceZone lets the test run in a time zone.
func fndreportSequenceZone(t *testing.T, name string) *time.Location {
	t.Helper()
	zone, err := time.LoadLocation(name)
	if err != nil {
		t.Fatal(err)
	}
	before := time.Local
	time.Local = zone
	t.Cleanup(func() { time.Local = before })
	return zone
}

func fndreportSequenceText(r results, days int, now time.Time) string {
	var b strings.Builder
	report(&b, r, days, now)
	return b.String()
}

// fndreportSequenceCalm is an hour in which everything answered.
func fndreportSequenceCalm(start time.Time) hour {
	return hour{At: at(start), Watched: fndreportSequenceHour, Rounds: 1800, Router: 1800, Provider: 1800, RouterPing: 3, InternetPing: 20}
}

func fndreportSequenceSame(t *testing.T, got, want string) {
	t.Helper()
	if got != want {
		t.Errorf("got:\n%s\nwant:\n%s", got, want)
	}
}

// fndreportSequenceLines wants these whole lines, each once and in this order.
func fndreportSequenceLines(t *testing.T, text string, want ...string) {
	t.Helper()
	last := -1
	lines := strings.Split(text, "\n")
	for _, w := range want {
		i := slices.Index(lines, w)
		if i < 0 {
			t.Errorf("no line %q in:\n%s", w, text)
			continue
		}
		if slices.Contains(lines[i+1:], w) {
			t.Errorf("line %q is there twice in:\n%s", w, text)
		}
		if i < last {
			t.Errorf("line %q is too early in:\n%s", w, text)
		}
		last = i
	}
}

// fndreportSequenceWithout wants none of these words.
func fndreportSequenceWithout(t *testing.T, text string, words ...string) {
	t.Helper()
	for _, w := range words {
		if strings.Contains(text, w) {
			t.Errorf("%q should not be in:\n%s", w, text)
		}
	}
}

func TestSequenceLasted_fndreport(t *testing.T) {
	const day = 24 * fndreportSequenceHour
	for _, c := range []struct {
		name   string
		length ms
		want   string
	}{
		{"the clock was set back", -5 * fndreportSequenceMinute, "1 s"},
		{"just under a minute", 59_499, "59 s"},
		{"rounds up to a minute", 59_500, "1 min"},
		{"rounds up to an hour", fndreportSequenceHour - 500, "1 h"},
		{"seconds past the hour", fndreportSequenceHour + 59_000, "1 h"},
		{"rounds up to two days", 2*day - 500, "2 days"},
		{"as long as results are kept", 89*day + 23*fndreportSequenceHour, "89 days 23 h"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := lasted(c.length); got != c.want {
				t.Errorf("lasted(%d) = %q, want %q", c.length, got, c.want)
			}
		})
	}
}

// What lies on the edge of the period.
func TestSequencePeriod_fndreport(t *testing.T) {
	fndreportSequenceZone(t, "UTC")
	recent := fndreportSequenceCalm(noon.Add(-time.Hour))
	from := noon.Add(-24 * time.Hour)

	t.Run("an hour that ended as the period began", func(t *testing.T) {
		r := results{Hours: []hour{fndreportSequenceCalm(from.Add(-time.Hour)), recent}}
		fndreportSequenceLines(t, fndreportSequenceText(r, 1, noon), "Watched for 1 h since Mon Dec 28.")
	})
	t.Run("an hour that reaches a moment into the period", func(t *testing.T) {
		r := results{Hours: []hour{fndreportSequenceCalm(from.Add(-time.Hour)), recent}}
		fndreportSequenceLines(t, fndreportSequenceText(r, 1, noon.Add(-time.Millisecond)), "Watched for 2 h since Sun Dec 27.")
	})
	t.Run("an outage that ended just before", func(t *testing.T) {
		r := results{Hours: []hour{recent}, Outages: []outage{{Start: at(from) - 5000, End: at(from) - 1, Fault: onLine}}}
		fndreportSequenceLines(t, fndreportSequenceText(r, 1, noon), "No outages.")
	})
	t.Run("an outage from long before that reaches into it", func(t *testing.T) {
		start := time.Date(2026, 12, 25, 9, 30, 0, 0, time.UTC)
		r := results{Hours: []hour{recent}, Outages: []outage{{Start: at(start), End: at(from), Fault: beyond}}}
		fndreportSequenceLines(t, fndreportSequenceText(r, 1, noon),
			"Provider's network or beyond         1   2 days 2 h",
			"Fri Dec 25 09:30:00  2 days 2 h   Provider's network or beyond")
	})
	t.Run("watched before, but not in the period", func(t *testing.T) {
		old := noon.Add(-72 * time.Hour)
		r := results{Hours: []hour{fndreportSequenceCalm(old)}, Outages: []outage{{Start: at(old), End: at(old) + 1000, Fault: onLine}}}
		fndreportSequenceSame(t, fndreportSequenceText(r, 1, noon), "Nothing recorded in this period. Start watching with: finder run\n")
		fndreportSequenceLines(t, fndreportSequenceText(r, 4, noon), "Watched for 1 h since Fri Dec 25.")
	})
	t.Run("far more days than are kept", func(t *testing.T) {
		r := results{Hours: []hour{recent}}
		for _, days := range []int{106_751, 106_752, 200_000, 999_999} {
			if got := fndreportSequenceText(r, days, noon); !strings.HasPrefix(got, "Watched for 1 h since Mon Dec 28.\n") {
				t.Errorf("-days %d:\n%s", days, got)
			}
		}
	})
}

// The clock on the wall jumps, and lengths must not.
func TestSequenceClockChanges_fndreport(t *testing.T) {
	for _, c := range []struct {
		name, zone string
		start      time.Time // UTC
		length     time.Duration
		want       string
	}{
		{"an hour happens twice", "Europe/Berlin", time.Date(2026, 10, 25, 0, 30, 0, 0, time.UTC), time.Hour, "Sun Oct 25 02:30:00  1 h          Unclear"},
		{"an hour is left out", "Europe/Berlin", time.Date(2026, 3, 29, 0, 59, 30, 0, time.UTC), time.Minute, "Sun Mar 29 01:59:30  1 min        Unclear"},
	} {
		t.Run(c.name, func(t *testing.T) {
			fndreportSequenceZone(t, c.zone)
			r := results{
				Hours:   []hour{fndreportSequenceCalm(c.start.Truncate(time.Hour))},
				Outages: []outage{{Start: at(c.start), End: at(c.start.Add(c.length)), Fault: unclear}},
			}
			fndreportSequenceLines(t, fndreportSequenceText(r, 1, c.start.Add(3*time.Hour)), c.want)
		})
	}
	t.Run("the day it began is the day at home", func(t *testing.T) {
		start := time.Date(2026, 12, 27, 20, 0, 0, 0, time.UTC)
		r := results{Hours: []hour{fndreportSequenceCalm(start)}}
		for zone, want := range map[string]string{"Asia/Tokyo": "Watched for 1 h since Mon Dec 28.", "America/New_York": "Watched for 1 h since Sun Dec 27."} {
			fndreportSequenceZone(t, zone)
			if got, _, _ := strings.Cut(fndreportSequenceText(r, 1, noon), "\n"); got != want {
				t.Errorf("%s: %q, want %q", zone, got, want)
			}
		}
	})
}

// Several outages, in the order they are told.
func TestSequenceOutages_fndreport(t *testing.T) {
	fndreportSequenceZone(t, "UTC")
	began := noon.Add(-3 * time.Hour)
	hours := []hour{fndreportSequenceCalm(began), fndreportSequenceCalm(began.Add(time.Hour))}
	text := func(outages ...outage) string {
		return fndreportSequenceText(results{Hours: hours, Outages: outages}, 30, noon)
	}
	// Outage n starts n minutes after nine and takes n seconds.
	many := func(n int) (all []outage) {
		for i := 1; i <= n; i++ {
			start := at(began) + ms(i*fndreportSequenceMinute)
			all = append(all, outage{Start: start, End: start + ms(i*1000), Fault: onLine})
		}
		return all
	}
	started := func(text string) (minutes []int) {
		for _, line := range strings.Split(text, "\n") {
			if rest, ok := strings.CutPrefix(line, "Mon Dec 28 09:"); ok {
				n, _ := strconv.Atoi(rest[:2])
				minutes = append(minutes, n)
			}
		}
		return minutes
	}

	t.Run("exactly as many as are listed", func(t *testing.T) {
		got := text(many(20)...)
		if m := started(got); len(m) != 20 || m[0] != 20 || m[19] != 1 {
			t.Errorf("listed %v, want 20 down to 1", m)
		}
		fndreportSequenceWithout(t, got, "earlier")
	})
	t.Run("more than are listed", func(t *testing.T) {
		got := text(many(23)...)
		if m := started(got); len(m) != 20 || m[0] != 23 || m[19] != 4 {
			t.Errorf("listed %v, want 23 down to 4", m)
		}
		// 1 + 2 + ... + 23 s, with those that aren't listed.
		fndreportSequenceLines(t, got, "Modem, line or provider             23   4 min 36 s", "and 3 earlier")
	})
	t.Run("kinds keep their order and don't mix", func(t *testing.T) {
		s := at(began)
		got := text(
			outage{Start: s, End: s + 1000, Fault: siteDown}, outage{Start: s + 10_000, End: s + 12_000, Fault: lookups},
			outage{Start: s + 20_000, End: s + 23_000, Fault: beyond}, outage{Start: s + 30_000, End: s + 34_000, Fault: siteDown},
			outage{Start: s + 40_000, End: s + 46_000, Fault: atHome})
		_, table, _ := strings.Cut(got, fndreportSequenceTable+"\n")
		table, _, _ = strings.Cut(table, "\n\n")
		fndreportSequenceSame(t, table, `At home                              1   6 s
Provider's network or beyond         1   3 s
Name lookups (DNS)                   1   2 s
Your site                            2   5 s`)
	})
	t.Run("many short ones add up before rounding", func(t *testing.T) {
		s := at(began)
		got := text(outage{Start: s, End: s + 1400, Fault: atHome}, outage{Start: s + 5000, End: s + 6400, Fault: atHome}, outage{Start: s + 9000, End: s + 10_400, Fault: atHome})
		fndreportSequenceLines(t, got, "At home                              3   4 s", "Mon Dec 28 09:00:09  1 s          At home", "Mon Dec 28 09:00:00  1 s          At home")
	})
	t.Run("a kind from a newer finder", func(t *testing.T) {
		s := at(began)
		got := text(outage{Start: s, End: s + 2000, Fault: "cable"}, outage{Start: s + 5000, End: s + 8000, Fault: unclear})
		fndreportSequenceLines(t, got, "Unclear                              2   5 s", "Mon Dec 28 09:00:05  3 s          Unclear", "Mon Dec 28 09:00:00  2 s          Unclear")
	})
	t.Run("no network is noted for that outage only", func(t *testing.T) {
		s := at(began)
		got := text(outage{Start: s, End: s + 2000, Fault: atHome}, outage{Start: s + 5000, End: s + 8000, Fault: atHome, Offline: true}, outage{Start: s + 20_000, End: s + 24_000, Fault: atHome})
		_, list, _ := strings.Cut(got, fndreportSequenceHead+"\n")
		list, _, _ = strings.Cut(list, "\n\n")
		fndreportSequenceSame(t, list, `Mon Dec 28 09:00:20  4 s          At home
Mon Dec 28 09:00:05  3 s          At home (this computer had no network)
Mon Dec 28 09:00:00  2 s          At home`)
	})
}

// Hours that differ: a break, a restart, a VPN that comes and goes.
func TestSequenceHours_fndreport(t *testing.T) {
	fndreportSequenceZone(t, "UTC")
	// tell reports on these hours, one after the other, without the first lines.
	tell := func(hours ...hour) string {
		for i := range hours {
			hours[i].At = at(noon.Add(time.Duration(i-len(hours)) * time.Hour))
			hours[i].Watched = fndreportSequenceHour
		}
		_, rest, _ := strings.Cut(fndreportSequenceText(results{Hours: hours}, 30, noon), "No outages.\n\n")
		return rest
	}
	const (
		vpn      = "This computer sends its internet traffic through a VPN, which hides the provider. For that, run the finder on a computer without one.\n"
		router   = "Your router doesn't answer reliably, so problems at home may be listed as unclear.\n"
		provider = "The provider's first step doesn't answer reliably, so problems there are listed as after your router.\n"
		fresh    = "It has only just started, so it can't yet tell which steps it can check.\n"
	)
	for _, c := range []struct {
		name  string
		hours []hour
		want  string
	}{
		{"a short hour weighs less for lost pings", []hour{{Rounds: 1800, Router: 1800, Provider: 1800, InternetPing: 20}, {Rounds: 200, Lost: 100, Router: 200, Provider: 200, InternetPing: 20}},
			"Typical ping: 20 ms to the internet. Lost pings: 5.0%.\n"},
		{"hours without internet have no ping", []hour{{Rounds: 1800, Router: 1800, Provider: 1800}, {Rounds: 1800, Router: 1800, Provider: 1800, RouterPing: 2.5, InternetPing: 30}, {Rounds: 1800, Router: 1800, Provider: 1800}},
			"Typical ping: 30 ms to the internet, 2.5 ms to your router. Lost pings: 0.0%.\n"},
		{"one slow hour isn't typical", []hour{{Rounds: 60, Router: 60, Provider: 60, RouterPing: 90, InternetPing: 900}, {Rounds: 60, Router: 60, Provider: 60, RouterPing: 1, InternetPing: 10}, {Rounds: 60, Router: 60, Provider: 60, RouterPing: 2, InternetPing: 12}},
			"Typical ping: 12 ms to the internet, 2.0 ms to your router. Lost pings: 0.0%.\n"},
		{"never any internet", []hour{{Rounds: 1800, Router: 1800, Provider: 1800, RouterPing: 2}}, ""},
		{"a round short of knowing", []hour{{Rounds: 29}}, fresh},
		{"just enough to know", []hour{{Rounds: 30}}, router + provider},
		{"started just before the hour", []hour{{Rounds: 20, Router: 10, Provider: 10}, {Rounds: 10, Router: 10, Provider: 10}}, ""},
		{"a VPN for less than half the time", []hour{{Rounds: 60, Router: 60, VPN: 60}, {Rounds: 90, Router: 90, Provider: 90}}, ""},
		{"a VPN for more than half the time", []hour{{Rounds: 60, Router: 60, Provider: 60}, {Rounds: 90, Router: 90, VPN: 90}}, vpn},
		{"a router that stopped answering", []hour{{Rounds: 60, Router: 60, Provider: 60}, {Rounds: 61, Provider: 61}}, router},
		{"a provider that stopped answering", []hour{{Rounds: 60, Router: 60, Provider: 60}, {Rounds: 61, Router: 61}}, provider},
	} {
		t.Run(c.name, func(t *testing.T) { fndreportSequenceSame(t, tell(c.hours...), c.want) })
	}
}

func fndreportSequenceBusy() results {
	r := results{}
	faults := faultNames[:len(faultNames)-1] // the last is IPv6 alone, which has a line of its own
	for i := range 40 {
		start := noon.Add(time.Duration(i-40) * time.Hour)
		h := fndreportSequenceCalm(start)
		h.InternetPing, h.RouterPing = float64(100-i), float64(50-i)
		h.Steps = tally{{1800, 0, 0}, {1800, 50, 0}, {1800, 52, 0}}
		r.Hours = append(r.Hours, h)
		r.Outages = append(r.Outages, outage{Start: at(start), End: at(start) + ms(1000*(i+1)), Fault: faults[i%len(faults)].fault})
	}
	return r
}

func TestSequenceAskedAgain_fndreport(t *testing.T) {
	fndreportSequenceZone(t, "UTC")
	t.Run("a short period first takes nothing from a long one", func(t *testing.T) {
		r := fndreportSequenceBusy()
		long := fndreportSequenceText(r, 30, noon)
		short := fndreportSequenceText(r, 1, noon)
		fndreportSequenceLines(t, short, "Watched for 24 h since Sun Dec 27.", "and 4 earlier")
		fndreportSequenceLines(t, long, "Watched for 40 h since Sat Dec 26.", "and 20 earlier")
		if !reflect.DeepEqual(r, fndreportSequenceBusy()) {
			t.Error("reporting changed the results")
		}
		fndreportSequenceSame(t, fndreportSequenceText(r, 30, noon), long)
	})
	t.Run("several at once", func(t *testing.T) {
		r := fndreportSequenceBusy()
		var got [8]string
		var wg sync.WaitGroup
		for i := range got {
			wg.Go(func() { got[i] = fndreportSequenceText(r, 1+i%2*29, noon) })
		}
		wg.Wait()
		for i := range got {
			fndreportSequenceSame(t, got[i], fndreportSequenceText(fndreportSequenceBusy(), 1+i%2*29, noon))
		}
	})
	t.Run("a log out of order, with an outage saved halfway", func(t *testing.T) {
		dir := t.TempDir()
		h := noon.Add(-time.Hour)
		later, earlier := outage{Start: at(h) + 60_000, End: at(h) + 90_000, Fault: beyond}, outage{Start: at(h), End: at(h) + 5000, Fault: atHome}
		half := later
		half.End, half.Fault = at(h)+70_000, onLine
		calm := fndreportSequenceCalm(h)
		var log []byte
		for _, e := range []entry{{Outage: &later}, {Hour: &calm}, {Outage: &earlier}} {
			b, _ := json.Marshal(e)
			log = append(append(log, b...), '\n')
		}
		now, _ := json.Marshal(entry{Outage: &half})
		if err := os.WriteFile(filepath.Join(dir, logName), log, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, nowName), now, 0o600); err != nil {
			t.Fatal(err)
		}
		r, err := load(dir, noon)
		if err != nil {
			t.Fatal(err)
		}
		fndreportSequenceSame(t, fndreportSequenceText(r, 30, noon), `Watched for 1 h since Mon Dec 28.

Where the problem was          Outages   In total
At home                              1   5 s
Provider's network or beyond         1   30 s

Started              Lasted       Where
Mon Dec 28 11:01:00  30 s         Provider's network or beyond
Mon Dec 28 11:00:00  5 s          At home

Typical ping: 20 ms to the internet, 3.0 ms to your router. Lost pings: 0.0%.
`)
	})
}

// fndreportSequenceNet can lose its VPN, and sleep in the middle of a round.
type fndreportSequenceNet struct {
	*fakeNet
	vpnUntil, sleepAt, sleepFor time.Duration
}

func (n *fndreportSequenceNet) network() network {
	if n.sleepFor > 0 && time.Since(n.start) >= n.sleepAt {
		time.Sleep(n.sleepFor)
		n.sleepFor = 0
	}
	s := n.fakeNet.network()
	s.vpn = time.Since(n.start) < n.vpnUntil
	return s
}

// fndreportSequenceRun watches for a while, as "finder run" does, in a synctest bubble.
// After `peek` it calls look, as another program would, while the watching goes on.
func fndreportSequenceRun(t *testing.T, dir string, n *fndreportSequenceNet, length, peek time.Duration, look func()) (said []string) {
	t.Helper()
	s, unlock, err := openStore(dir, func(l string) { said = append(said, l) })
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	n.start = time.Now()
	ctx, cancel := context.WithTimeout(t.Context(), length-time.Millisecond)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		newWatcher(n, s, false).run(ctx)
	}()
	if look != nil {
		time.Sleep(peek)
		look()
	}
	<-done
	time.Sleep(2 * slowWait) // lookups under way finish by themselves
	return said
}

func fndreportSequenceFrom(t *testing.T, dir string) string {
	t.Helper()
	r, err := load(dir, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return fndreportSequenceText(r, 30, time.Now())
}

func fndreportSequenceCut(what string, from, to time.Duration) *fndreportSequenceNet {
	return &fndreportSequenceNet{fakeNet: &fakeNet{cuts: []cut{{what, from, to}}}}
}

// From the watching to the words. The made-up clock starts on Saturday, January 1, 2000,
// and there is a round every two seconds, or every second during an outage.
func TestSequenceWatched_fndreport(t *testing.T) {
	fndreportSequenceZone(t, "UTC")
	const (
		line = "Your router works, but the provider doesn't answer: the modem, the line or the provider."
		ping = "Typical ping: 25 ms to the internet, 3.0 ms to your router. Lost pings: 0.0%."
	)
	run := func(name string, f func(t *testing.T, dir string)) {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			synctest.Test(t, func(t *testing.T) { f(t, dir) })
		})
	}

	run("stopped after half a minute", func(t *testing.T, dir string) {
		fndreportSequenceRun(t, dir, &fndreportSequenceNet{fakeNet: &fakeNet{}}, 40*time.Second, 0, nil)
		fndreportSequenceSame(t, fndreportSequenceFrom(t, dir), "Watched for 38 s since Sat Jan 1.\n\nNo outages.\n\n"+ping+
			"\nIt has only just started, so it can't yet tell which steps it can check.\n")
	})
	run("an outage that came and went", func(t *testing.T, dir string) {
		said := fndreportSequenceRun(t, dir, fndreportSequenceCut("line", seconds(59), seconds(159)), 10*time.Minute, 0, nil)
		if want := []string{"The internet stopped answering. " + line, "Outage over after 1 min 40 s. " + line}; !slices.Equal(said, want) {
			t.Errorf("said %q, want %q", said, want)
		}
		fndreportSequenceSame(t, fndreportSequenceFrom(t, dir), "Watched for 9 min 59 s since Sat Jan 1.\n\n"+fndreportSequenceTable+`
Modem, line or provider              1   1 min 40 s

`+fndreportSequenceHead+`
Sat Jan 1 00:00:59   1 min 40 s   Modem, line or provider

`+ping+"\n")
	})
	run("asked during an outage and after it", func(t *testing.T, dir string) {
		var during string
		fndreportSequenceRun(t, dir, fndreportSequenceCut("line", seconds(59), seconds(259)), 6*time.Minute, seconds(185.5), func() { during = fndreportSequenceFrom(t, dir) })
		// What is under way is saved once a minute, last after three.
		fndreportSequenceLines(t, during, "Watched for 3 min since Sat Jan 1.", "Sat Jan 1 00:00:59   2 min 1 s    Modem, line or provider")
		fndreportSequenceLines(t, fndreportSequenceFrom(t, dir),
			"Modem, line or provider              1   3 min 20 s", "Sat Jan 1 00:00:59   3 min 20 s   Modem, line or provider")
	})
	run("stopped during an outage", func(t *testing.T, dir string) {
		fndreportSequenceRun(t, dir, fndreportSequenceCut("line", seconds(59), time.Hour), seconds(120.5), 0, nil)
		fndreportSequenceLines(t, fndreportSequenceFrom(t, dir), "Watched for 2 min since Sat Jan 1.",
			"Modem, line or provider              1   1 min 1 s", "Sat Jan 1 00:00:59   1 min 1 s    Modem, line or provider")
	})
	run("a power cut during an outage, then started again", func(t *testing.T, dir string) {
		after := filepath.Join(dir, "after")
		fndreportSequenceRun(t, filepath.Join(dir, "before"), fndreportSequenceCut("line", seconds(59), time.Hour), seconds(200), seconds(185.5), func() {
			os.Mkdir(after, 0o700)
			for _, name := range []string{logName, nowName} { // not the lock, which Windows lets nobody read
				b, err := os.ReadFile(filepath.Join(dir, "before", name))
				if err == nil {
					err = os.WriteFile(filepath.Join(after, name), b, 0o600)
				}
				if err != nil {
					t.Error(err)
				}
			}
		})
		fndreportSequenceRun(t, after, &fndreportSequenceNet{fakeNet: &fakeNet{}}, 2*time.Minute, 0, nil)
		// Three minutes had been saved, and the last round starts after 1 min 58 s.
		fndreportSequenceLines(t, fndreportSequenceFrom(t, after), "Watched for 4 min 58 s since Sat Jan 1.",
			"Modem, line or provider              1   2 min 1 s", "Sat Jan 1 00:00:59   2 min 1 s    Modem, line or provider")
	})
	run("asleep for hours during an outage", func(t *testing.T, dir string) {
		n := fndreportSequenceCut("line", seconds(59), 4*time.Hour)
		n.sleepAt, n.sleepFor = seconds(90), 3*time.Hour
		fndreportSequenceRun(t, dir, n, 3*time.Hour+2*time.Minute, 0, nil)
		fndreportSequenceLines(t, fndreportSequenceFrom(t, dir), "Watched for 1 min 30 s since Sat Jan 1.",
			"Modem, line or provider              1   31 s", "Sat Jan 1 00:00:59   31 s         Modem, line or provider")
	})
	run("the cable pulled and put back", func(t *testing.T, dir string) {
		said := fndreportSequenceRun(t, dir, fndreportSequenceCut("unplugged", seconds(59), seconds(89)), 3*time.Minute, 0, nil)
		const home = "The problem is at home: this computer's Wi-Fi or cable, or the router."
		if want := []string{"The internet stopped answering. " + home, "Outage over after 30 s. " + home}; !slices.Equal(said, want) {
			t.Errorf("said %q, want %q", said, want)
		}
		fndreportSequenceLines(t, fndreportSequenceFrom(t, dir), "Sat Jan 1 00:00:59   30 s         At home (this computer had no network)")
	})
	run("the VPN goes away during an outage", func(t *testing.T, dir string) {
		n := fndreportSequenceCut("line", seconds(59), seconds(159))
		n.vpnUntil = seconds(90)
		said := fndreportSequenceRun(t, dir, n, 10*time.Minute, 0, nil)
		const vpn = "Your router works. The problem is after it, and may be the VPN."
		if want := []string{"The internet stopped answering. " + vpn, "Outage over after 1 min 40 s. " + vpn}; !slices.Equal(said, want) {
			t.Errorf("said %q, want %q", said, want)
		}
		got := fndreportSequenceFrom(t, dir)
		fndreportSequenceLines(t, got, "Sat Jan 1 00:00:59   1 min 40 s   After your router")
		fndreportSequenceWithout(t, got, "through a VPN")
	})
	run("an outage across the full hour", func(t *testing.T, dir string) {
		time.Sleep(59 * time.Minute)
		fndreportSequenceRun(t, dir, fndreportSequenceCut("line", seconds(39), seconds(79)), 2*time.Minute, 0, nil)
		fndreportSequenceLines(t, fndreportSequenceFrom(t, dir), "Watched for 1 min 59 s since Sat Jan 1.",
			"Modem, line or provider              1   40 s", "Sat Jan 1 00:59:39   40 s         Modem, line or provider")
	})
	run("stopped while name lookups fail", func(t *testing.T, dir string) {
		fndreportSequenceRun(t, dir, fndreportSequenceCut("dns", seconds(59), time.Hour), 5*time.Minute, 0, nil)
		// Asked after 44 s, when it worked, and after 66 s; the last round starts after 298 s.
		fndreportSequenceLines(t, fndreportSequenceFrom(t, dir), "Name lookups (DNS)                   1   4 min 3 s", "Sat Jan 1 00:00:55   4 min 3 s    Name lookups (DNS)")
	})
	run("asked while name lookups fail", func(t *testing.T, dir string) {
		var during string
		fndreportSequenceRun(t, dir, fndreportSequenceCut("dns", seconds(59), time.Hour), 11*time.Minute, seconds(600.5), func() { during = fndreportSequenceFrom(t, dir) })
		fndreportSequenceWithout(t, during, "No outages.")
		if !strings.Contains(during, "Name lookups (DNS)                   1   ") {
			t.Errorf("ten minutes without name lookups aren't in:\n%s", during)
		}
	})
}
