package main

import (
	"errors"
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	fndreportHostileNothing = "Nothing recorded in this period. Start watching with: finder run\n"
	fndreportHostileHour    = ms(3_600_000)
	fndreportHostileDay     = 24 * fndreportHostileHour
	// Ten o'clock on Monday December 28, 2026, two hours before noon.
	fndreportHostileTen = ms(1_798_452_000_000)
)

// fndreportHostileZone makes local time the same on every computer.
func fndreportHostileZone(t *testing.T, z *time.Location) {
	old := time.Local
	time.Local = z
	t.Cleanup(func() { time.Local = old })
}

func fndreportHostilePrint(r results, days int) string {
	var b strings.Builder
	report(&b, r, days, noon)
	return b.String()
}

// fndreportHostileGood is an hour in which every step answered.
func fndreportHostileGood(start ms) hour {
	return hour{At: start, Watched: fndreportHostileHour, Rounds: 1800, Router: 1800, Provider: 1800, RouterPing: 3, InternetPing: 20}
}

// fndreportHostileFiles prints the report on a folder with this log, and this now.json if any.
func fndreportHostileFiles(t *testing.T, dir, log, now string) string {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, logName), []byte(log), 0o600); err != nil {
		t.Fatal(err)
	}
	if now != "" {
		if err := os.WriteFile(filepath.Join(dir, nowName), []byte(now), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	r, err := load(dir, noon)
	if err != nil {
		t.Fatalf("can't load %.200q: %v", log, err)
	}
	return fndreportHostilePrint(r, 30)
}

func fndreportHostileSame(t *testing.T, input any, got, want string) {
	t.Helper()
	if got != want {
		t.Errorf("%.300v\ngot:\n%s\nwant:\n%s", input, got, want)
	}
}

func TestHostileLastedfndreport(t *testing.T) {
	const min, h = ms(60_000), fndreportHostileHour
	for _, c := range []struct {
		name string
		in   ms
		want string
	}{
		{"clock set back", -5 * min, "1 s"},
		{"no time at all", 0, "1 s"},
		{"never 60 s", 59_500, "1 min"},
		{"never 59 min 60 s", h - 500, "1 h"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := lasted(c.in); got != c.want {
				t.Errorf("lasted(%d) = %q, want %q", c.in, got, c.want)
			}
		})
	}
}

// What it says must be the length, less only the smaller units it leaves out.
func TestHostileLastedReadsBackfndreport(t *testing.T) {
	unit := map[string]int64{"s": 1, "min": 60, "h": 3600, "days": 86400}
	most := map[string]int64{"s": 60, "min": 60, "h": 48, "days": math.MaxInt64}
	rnd := rand.New(rand.NewPCG(1, 2))
	for range 20_000 {
		in := ms(rnd.Int64N(1 << (10 + rnd.IntN(28)))) // up to 8 years, short ones as often
		got := lasted(in)
		words := strings.Fields(got)
		if len(words) != 2 && len(words) != 4 {
			t.Fatalf("lasted(%d) = %q", in, got)
		}
		var sum int64
		for i := 0; i < len(words); i += 2 {
			n, err := strconv.ParseInt(words[i], 10, 64)
			u := words[i+1]
			if err != nil || unit[u] == 0 || n < 1 || n >= most[u] || i == 2 && u == "h" && n >= 24 {
				t.Fatalf("lasted(%d) = %q", in, got)
			}
			sum += n * unit[u]
		}
		exact := max(1, (int64(in)+500)/1000)
		left := int64(1)
		if exact >= 2*86400 {
			left = 3600
		} else if exact >= 3600 {
			left = 60
		}
		if sum > exact || exact-sum >= left {
			t.Fatalf("lasted(%d) = %q, which is %d s, not %d s", in, got, sum, exact)
		}
	}
}

func TestHostileExplainfndreport(t *testing.T) {
	const dunno = "Your router doesn't answer pings, so it isn't clear where the problem is."
	t.Run("a fault it doesn't know", func(t *testing.T) {
		for _, f := range []fault{"", "HOME", "home ", "\x1b[2J", "%s%n", "\xff"} {
			for _, vpn := range []bool{false, true} {
				if got := explain(f, vpn); got != dunno {
					t.Errorf("explain(%q, %v) = %q", f, vpn, got)
				}
			}
		}
	})
	t.Run("a VPN is only blamed after the router, or where nobody knows", func(t *testing.T) {
		for _, f := range []fault{atHome, onLine, beyond, lookups, siteDown} {
			if with, without := explain(f, true), explain(f, false); with != without || strings.Contains(with, "VPN") {
				t.Errorf("%q: with a VPN %q, without %q", f, with, without)
			}
		}
		if got := explain(pastHome, true); got != "Your router works. The problem is after it, and may be the VPN." {
			t.Errorf("after the router, with a VPN: %q", got)
		}
		if got := explain(unclear, true); got != "It isn't clear where the problem is, and it may be the VPN." {
			t.Errorf("unclear, with a VPN: %q", got)
		}
	})
	t.Run("no two faults look the same", func(t *testing.T) {
		names, texts := map[string]fault{}, map[string]fault{}
		for _, f := range []fault{atHome, onLine, pastHome, beyond, unclear, lookups, siteDown} {
			if other, ok := names[f.String()]; ok {
				t.Errorf("%q and %q are both called %q", f, other, f.String())
			}
			if other, ok := texts[explain(f, false)]; ok {
				t.Errorf("%q and %q are both explained with %q", f, other, explain(f, false))
			}
			names[f.String()], texts[explain(f, false)] = f, f
		}
	})
}

// Logs with something wrong in them, and the whole report on each.
func TestHostileLogfndreport(t *testing.T) {
	fndreportHostileZone(t, time.UTC)
	const (
		id     = `{"id":"A"}` + "\n"
		good   = `{"hour":{"at":1798452000000,"watched":3600000,"rounds":1800,"lost":18,"router":1800,"provider":1800,"vpn":0,"routerPing":3,"internetPing":20}}` + "\n"
		cut    = `{"outage":{"start":1798452060000,"end":1798452125000,"fault":"line"}}` + "\n"
		head   = "Watched for 1 h since Mon Dec 28.\n\n"
		pings  = "\nTypical ping: 20 ms to the internet, 3.0 ms to your router. Lost pings: 1.0%.\n"
		quiet  = head + "No outages.\n" + pings
		table  = "Where the problem was          Outages   In total\n"
		list   = "\nStarted              Lasted       Where\n"
		online = head + table + "Modem, line or provider              1   1 min 5 s\n" + list + "Mon Dec 28 10:01:00  1 min 5 s    Modem, line or provider\n" + pings
		dunno  = head + table + "Unclear                              1   1 min 5 s\n" + list + "Mon Dec 28 10:01:00  1 min 5 s    Unclear\n" + pings
	)
	for _, c := range []struct{ name, log, now, want string }{
		{"written before steps were counted", id + good + cut, "", online},
		{"nothing but junk", "\x00\x01\xff\xfe\n<html>\n[]\nnull\n\"hour\"\n{}\n", "", fndreportHostileNothing},
		{"junk between good lines", id + "\x00\x00\x00\xff\n" + good + "{\"hour\":\n\n]]]\n" + cut, "", online},
		{"Windows line ends", strings.ReplaceAll(id+good+cut, "\n", "\r\n"), "", online},
		{"terminal codes as the fault", good + strings.Replace(cut, `"line"`, `"\u001b[2J\u0007\nNo outages."`, 1), "", dunno},
		{"no fault", good + strings.Replace(cut, `,"fault":"line"`, "", 1), "", dunno},
		{"a number as the fault", good + strings.Replace(cut, `"line"`, `7`, 1), "", quiet},
		{"an outage that ends before it starts", good + strings.Replace(cut, `"end":1798452125000`, `"end":1798452059999`, 1), "", quiet},
		{"an endless ping", good + strings.Replace(good, `"internetPing":20`, `"internetPing":1e999`, 1), "", quiet},
		{"hours without a single round", good + `{"hour":{"at":1798448400000,"watched":3600000,"rounds":0,"lost":5}}` + "\n" + `{"hour":{"at":1798444800000,"watched":3600000,"rounds":-1800}}` + "\n", "", quiet},
		{"half a now.json", good + cut, `{"outage":{"start":1798452200000,"end":1798452300000,"fault":"home"},"hour":{"at":17984`, online},
		{"fields from a newer finder", strings.Replace(good, `"lost"`, `"jitter":{"p95":[1,2]},"lost"`, 1) + `{"note":"hello","outages":[1]}` + "\n" + strings.Replace(cut, `"fault"`, `"why":null,"fault"`, 1), "", online},
	} {
		t.Run(c.name, func(t *testing.T) {
			fndreportHostileSame(t, c.log, fndreportHostileFiles(t, t.TempDir(), c.log, c.now), c.want)
		})
	}
	t.Run("a long damaged line", func(t *testing.T) {
		log := good + strings.Repeat("\x00", 70_000) + "\n" + cut
		fndreportHostileSame(t, "70,000 zeros", fndreportHostileFiles(t, t.TempDir(), log, ""), online)
	})
	// A power cut can stop writing at any byte. Whole lines must count, and nothing else.
	t.Run("cut at every byte", func(t *testing.T) {
		dir := t.TempDir()
		all := good + cut
		for n := range len(all) + 1 {
			want := fndreportHostileNothing
			if n >= len(all)-1 { // the last line end may be missing
				want = online
			} else if n >= len(good)-1 {
				want = quiet
			}
			if got := fndreportHostileFiles(t, dir, all[:n], ""); got != want {
				t.Fatalf("cut after %d bytes: got:\n%s\nwant:\n%s", n, got, want)
			}
		}
	})
	t.Run("random damage never reaches the screen", func(t *testing.T) {
		dir := t.TempDir()
		rnd := rand.New(rand.NewPCG(3, 4))
		for i := range 400 {
			b := []byte(id + good + cut + good + cut)
			for range 1 + rnd.IntN(6) {
				b[rnd.IntN(len(b))] = byte(rnd.IntN(256))
			}
			got := fndreportHostileFiles(t, dir, string(b), "")
			bad := func(r rune) bool { return r != '\n' && !unicode.IsPrint(r) }
			if !utf8.ValidString(got) || strings.ContainsFunc(got, bad) || strings.Contains(got, "NaN") || strings.Contains(got, "%!") {
				t.Fatalf("damage %d: %q gives %q", i, b, got)
			}
			if got != fndreportHostileNothing && !strings.HasPrefix(got, "Watched for ") && !strings.HasPrefix(got, "Where the problem was ") {
				t.Fatalf("damage %d: %q gives %q", i, b, got)
			}
		}
	})
}

func TestHostilePingsfndreport(t *testing.T) {
	fndreportHostileZone(t, time.UTC)
	const quiet = "Watched for 5 h since Mon Dec 28.\n\nNo outages.\n\n"
	for _, c := range []struct {
		name             string
		internet, router [5]float64
		want             string
	}{
		{"impossible ones are left out", [5]float64{math.NaN(), -40, 0, 20, math.NaN()}, [5]float64{-1, math.NaN(), 0, 0, 3},
			"Typical ping: 20 ms to the internet, 3.0 ms to your router. Lost pings: 0.0%.\n"},
		{"a huge one doesn't count for more", [5]float64{20, 1e300, 21, 19, math.Inf(1)}, [5]float64{1e300, 2, 2, 2, 2},
			"Typical ping: 21 ms to the internet, 2.0 ms to your router. Lost pings: 0.0%.\n"},
		{"a router without any", [5]float64{20, 20, 20, 20, 20}, [5]float64{},
			"Typical ping: 20 ms to the internet. Lost pings: 0.0%.\n"},
		{"an internet without any", [5]float64{}, [5]float64{3, 3, 3, 3, 3}, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			var r results
			for i := range c.internet {
				h := fndreportHostileGood(fndreportHostileTen + ms(i-4)*fndreportHostileHour)
				h.InternetPing, h.RouterPing = c.internet[i], c.router[i]
				r.Hours = append(r.Hours, h)
			}
			fndreportHostileSame(t, c.internet, fndreportHostilePrint(r, 30), quiet+c.want)
		})
	}
	t.Run("the share of lost pings with huge counts", func(t *testing.T) {
		h := fndreportHostileGood(fndreportHostileTen)
		h.Rounds, h.Router, h.Provider, h.Lost = 1<<60, 1<<60, 1<<60, 1<<58
		if got := fndreportHostilePrint(results{Hours: []hour{h}}, 30); !strings.HasSuffix(got, " Lost pings: 25.0%.\n") {
			t.Errorf("a quarter of 2^60 lost:\n%s", got)
		}
	})
}

func TestHostileLimitsfndreport(t *testing.T) {
	const (
		router   = "Your router doesn't answer reliably, so problems at home may be listed as unclear."
		provider = "The provider's first step doesn't answer reliably, so problems there are listed as after your router."
		vpn      = "This computer sends its internet traffic through a VPN, which hides the provider. For that, run the finder on a computer without one."
	)
	for _, c := range []struct {
		name string
		in   hour
		want []string
	}{
		{"counts near the largest number", hour{Rounds: math.MaxInt, Router: math.MaxInt, Provider: math.MaxInt / 4}, []string{provider}},
		{"a VPN isn't blamed on the provider too", hour{Rounds: 1800, VPN: 1800}, []string{router, vpn}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := limits(c.in); !slices.Equal(got, c.want) {
				t.Errorf("limits(%+v) = %q, want %q", c.in, got, c.want)
			}
		})
	}
	t.Run("too few rounds to say", func(t *testing.T) {
		const early = "It has only just started, so it can't yet tell which steps it can check.\n"
		for rounds, want := range map[int]string{29: early, 30: router + "\n" + provider + "\n"} {
			got := fndreportHostilePrint(results{Hours: []hour{{At: fndreportHostileTen, Watched: 60_000, Rounds: rounds}}}, 30)
			if _, end, _ := strings.Cut(got, "No outages.\n\n"); end != want {
				t.Errorf("after %d rounds: %q, want %q", rounds, end, want)
			}
		}
	})
}

func TestHostilePeriodfndreport(t *testing.T) {
	fndreportHostileZone(t, time.UTC)
	from := at(noon) - fndreportHostileDay
	t.Run("an outage on the edge", func(t *testing.T) {
		r := results{Hours: []hour{fndreportHostileGood(fndreportHostileTen)}, Outages: []outage{
			{Start: from - 9000, End: from - 1, Fault: atHome}, {Start: from - 7000, End: from, Fault: beyond}}}
		got := fndreportHostilePrint(r, 1)
		if strings.Contains(got, "At home") || !strings.Contains(got, "Sun Dec 27 11:59:53  7 s          Provider's network or beyond\n") {
			t.Errorf("only the second reaches into the period:\n%s", got)
		}
	})
	t.Run("an hour on the edge", func(t *testing.T) {
		for start, want := range map[ms]string{
			from - fndreportHostileHour:     "Watched for 1 h since Mon Dec 28.",
			from - fndreportHostileHour + 1: "Watched for 2 h since Sun Dec 27.",
		} {
			r := results{Hours: []hour{fndreportHostileGood(start), fndreportHostileGood(fndreportHostileTen)}}
			if got, _, _ := strings.Cut(fndreportHostilePrint(r, 1), "\n"); got != want {
				t.Errorf("an hour that ends %d ms into the period: %q, want %q", start+fndreportHostileHour-from, got, want)
			}
		}
	})
	r := results{Hours: []hour{fndreportHostileGood(fndreportHostileTen)}}
	for _, c := range []struct {
		name string
		days int
	}{{"the longest that fits", 106_751}, {"far too many days", 200_000}} {
		t.Run(c.name, func(t *testing.T) {
			if got := fndreportHostilePrint(r, c.days); !strings.HasPrefix(got, "Watched for 1 h since Mon Dec 28.\n") {
				t.Errorf("%d days:\n%s", c.days, got)
			}
		})
	}
	t.Run("an outage whose hour was lost", func(t *testing.T) {
		got := fndreportHostileFiles(t, t.TempDir(), `{"outage":{"start":1798452060000,"end":1798452125000,"fault":"line"}}`+"\n", "")
		if !strings.Contains(got, "Mon Dec 28 10:01:00  1 min 5 s    Modem, line or provider\n") {
			t.Errorf("the outage is missing:\n%s", got)
		}
	})
	t.Run("the date of a far time zone", func(t *testing.T) {
		fndreportHostileZone(t, time.FixedZone("", 14*3600))
		r := r
		r.Outages = []outage{{Start: fndreportHostileTen, End: fndreportHostileTen + 3000, Fault: siteDown}}
		got := fndreportHostilePrint(r, 30)
		if !strings.HasPrefix(got, "Watched for 1 h since Tue Dec 29.\n") || !strings.Contains(got, "\nTue Dec 29 00:00:00  3 s          Your site\n") {
			t.Errorf("14 hours ahead:\n%s", got)
		}
	})
}

func TestHostileOutagesfndreport(t *testing.T) {
	fndreportHostileZone(t, time.UTC)
	hours := []hour{fndreportHostileGood(fndreportHostileTen)}
	row := regexp.MustCompile(`(?m)^(.{30}) +(\d+)   (.+)$`)
	line := regexp.MustCompile(`(?m)^(Mon Dec 28 \d\d:\d\d:\d\d)  (.{12}) (.+)$`)
	t.Run("a flood of them", func(t *testing.T) {
		r := results{Hours: hours}
		for i := range ms(100_000) {
			r.Outages = append(r.Outages, outage{Start: fndreportHostileTen + 10*i, End: fndreportHostileTen + 10*i + 9, Fault: lookups})
		}
		got := fndreportHostilePrint(r, 30)
		if n := len(line.FindAllString(got, -1)); n != 20 || !strings.Contains(got, "\nand 99980 earlier\n") {
			t.Errorf("listed %d of 100,000:\n%s", n, got)
		}
		// 100,000 times 9 ms. Rounding each up to a second would make it a day.
		if !strings.Contains(got, "\nName lookups (DNS)              100000   15 min\n") {
			t.Errorf("wrong total:\n%s", got)
		}
	})
	t.Run("a full list and one more", func(t *testing.T) {
		for n, want := range map[int]string{20: "", 21: "and 1 earlier\n"} {
			r := results{Hours: hours}
			for i := range n {
				r.Outages = append(r.Outages, outage{Start: fndreportHostileTen + ms(i)*1000, End: fndreportHostileTen + ms(i)*1000 + 500, Fault: atHome})
			}
			got := fndreportHostilePrint(r, 30)
			_, after, _ := strings.Cut(got, "\nMon Dec 28 10:00:"+fmt.Sprintf("%02d", n-20)+"  1 s          At home\n")
			if !strings.HasPrefix(after, want+"\nTypical ping") {
				t.Errorf("%d outages:\n%s", n, got)
			}
		}
	})
	t.Run("unknown faults join the unclear ones", func(t *testing.T) {
		r := results{Hours: hours}
		for i, f := range []fault{unclear, "\x1b[31m", "", "Hоme"} { // the last has a Cyrillic letter
			r.Outages = append(r.Outages, outage{Start: fndreportHostileTen + ms(i)*60_000, End: fndreportHostileTen + ms(i)*60_000 + 15_000, Fault: f})
		}
		rows := row.FindAllString(fndreportHostilePrint(r, 30), -1)
		if len(rows) != 1 || rows[0] != "Unclear                              4   1 min" {
			t.Errorf("%q", rows)
		}
	})
	// The export is made from the same lists, so a report mustn't change them.
	t.Run("the results stay as they were", func(t *testing.T) {
		old := outage{Start: 1000, End: 2000, Fault: atHome}
		fresh := outage{Start: fndreportHostileTen, End: fndreportHostileTen + 1, Fault: beyond}
		r := results{Hours: slices.Clone(hours), Outages: []outage{old, old, fresh}}
		fndreportHostilePrint(r, 30)
		if !slices.Equal(r.Outages, []outage{old, old, fresh}) || !slices.Equal(r.Hours, hours) {
			t.Errorf("now %+v", r)
		}
	})
	t.Run("random ones all add up", func(t *testing.T) {
		faults := []fault{atHome, onLine, pastHome, beyond, unclear, lookups, siteDown, "?", ""}
		rnd := rand.New(rand.NewPCG(5, 6))
		for i := range 200 {
			r := results{Hours: hours}
			count, total := map[string]int{}, map[string]ms{}
			start := fndreportHostileTen
			for range rnd.IntN(60) {
				o := outage{Start: start, End: start + ms(rnd.IntN(90_000)), Fault: faults[rnd.IntN(len(faults))], Offline: rnd.IntN(2) == 0}
				start = o.End + 1000 + ms(rnd.IntN(5000))
				r.Outages = append(r.Outages, o)
				count[o.Fault.String()]++
				total[o.Fault.String()] += o.End - o.Start
			}
			got := fndreportHostilePrint(r, 30)
			rows := row.FindAllStringSubmatch(got, -1)
			if len(rows) != len(count) {
				t.Fatalf("results %d: %d rows for %d faults:\n%s", i, len(rows), len(count), got)
			}
			for _, m := range rows {
				name := strings.TrimSpace(m[1])
				if m[2] != strconv.Itoa(count[name]) || m[3] != lasted(total[name]) {
					t.Fatalf("results %d: %q, want %d in %s", i, m[0], count[name], lasted(total[name]))
				}
			}
			listed := line.FindAllStringSubmatch(got, -1)
			if len(listed) != min(20, len(r.Outages)) {
				t.Fatalf("results %d: listed %d of %d", i, len(listed), len(r.Outages))
			}
			for j, m := range listed {
				o := r.Outages[len(r.Outages)-1-j] // newest first
				where := o.Fault.String()
				if o.Offline {
					where += " (this computer had no network)"
				}
				if m[1] != time.UnixMilli(int64(o.Start)).UTC().Format("Mon Jan 2 15:04:05") || strings.TrimSpace(m[2]) != lasted(o.End-o.Start) || m[3] != where {
					t.Fatalf("results %d, line %d: %q for %+v", i, j, m[0], o)
				}
			}
		}
	})
}

// fndreportHostileFull is a disk with room for only so many bytes.
type fndreportHostileFull struct {
	room int
	got  []byte
}

func (f *fndreportHostileFull) Write(b []byte) (int, error) {
	n := min(len(b), f.room-len(f.got))
	f.got = append(f.got, b[:n]...)
	if n < len(b) {
		return n, errors.New("no space left on device")
	}
	return n, nil
}

func TestHostileStoragefndreport(t *testing.T) {
	t.Run("a full disk", func(t *testing.T) {
		r := results{Hours: []hour{fndreportHostileGood(fndreportHostileTen)}, Outages: []outage{{Start: fndreportHostileTen, End: fndreportHostileTen + 5000, Fault: atHome}}}
		all := fndreportHostilePrint(r, 30)
		for room := range len(all) {
			f := &fndreportHostileFull{room: room}
			report(f, r, 30, noon)
			if string(f.got) != all[:room] {
				t.Fatalf("room for %d bytes: wrote %q", room, f.got)
			}
		}
	})
	t.Run("a folder in the log's place", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.Mkdir(filepath.Join(dir, logName), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := start([]string{"report", "-dir", dir}); err == nil {
			t.Error("it can't read the results, and doesn't say so")
		}
	})
	t.Run("no folder yet", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "not", "there")
		read, write, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer read.Close()
		stdout := os.Stdout
		os.Stdout = write
		err = start([]string{"report", "-dir", dir})
		os.Stdout = stdout
		write.Close()
		got, _ := io.ReadAll(read)
		if err != nil || string(got) != fndreportHostileNothing+"\nThis home isn't paired with a site.\nVersion that made this report: development build.\n" {
			t.Errorf("printed %q, error %v", got, err)
		}
		if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("reading made the folder: %v", err)
		}
	})
}
