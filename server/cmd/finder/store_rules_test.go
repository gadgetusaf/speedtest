package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

var fndstoreRulesNoon = time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

const (
	fndstoreRulesHour = ms(3_600_000)
	fndstoreRulesDay  = 24 * fndstoreRulesHour
)

func fndstoreRulesWrite(t *testing.T, dir, name, text string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func fndstoreRulesRead(t *testing.T, dir, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func fndstoreRulesGone(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("%s is still there (%v)", filepath.Base(path), err)
	}
}

func fndstoreRulesLoad(t *testing.T, dir string) results {
	t.Helper()
	r, err := load(dir, fndstoreRulesNoon)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func fndstoreRulesSame(t *testing.T, what string, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s:\n got %+v\nwant %+v", what, got, want)
	}
}

// fndstoreRulesStore is a store in a new folder, without the first prune.
func fndstoreRulesStore(t *testing.T) (*store, *[]string) {
	t.Helper()
	said := &[]string{}
	return &store{dir: t.TempDir(), shown: func(l string) { *said = append(*said, l) }, pruned: time.Now()}, said
}

func TestRulesTidyOutages_fndstoreRules(t *testing.T) {
	now := at(fndstoreRulesNoon)
	oldest := now - 90*fndstoreRulesDay
	for _, c := range []struct {
		name     string
		in, want []outage
	}{
		{"ended exactly 90 days ago stays", []outage{{Start: oldest - 5, End: oldest, Fault: onLine}}, []outage{{Start: oldest - 5, End: oldest, Fault: onLine}}},
		{"ended a moment earlier goes", []outage{{Start: oldest - 5, End: oldest - 1, Fault: onLine}}, []outage{}},
		{"longer one second wins", []outage{{Start: now - 100, End: now - 50, Fault: lookups}, {Start: now - 100, End: now - 40, Fault: beyond}}, []outage{{Start: now - 100, End: now - 40, Fault: beyond}}},
		{"longer one first wins", []outage{{Start: now - 100, End: now - 40, Fault: beyond}, {Start: now - 100, End: now - 50, Fault: lookups}}, []outage{{Start: now - 100, End: now - 40, Fault: beyond}}},
		{"overlapping ones stay apart, oldest first", []outage{{Start: now - 90, End: now - 40, Fault: siteDown}, {Start: now - 100, End: now - 40, Fault: lookups}}, []outage{{Start: now - 100, End: now - 40, Fault: lookups}, {Start: now - 90, End: now - 40, Fault: siteDown}}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := results{Outages: c.in}
			r.tidy(fndstoreRulesNoon)
			fndstoreRulesSame(t, "outages", r.Outages, c.want)
		})
	}
}

func TestRulesTidyHours_fndstoreRules(t *testing.T) {
	now := at(fndstoreRulesNoon)
	oldest := now - 90*fndstoreRulesDay
	for _, c := range []struct {
		name     string
		in, want []hour
	}{
		// An hour is only old once its end is.
		{"ended exactly 90 days ago stays", []hour{{At: oldest - fndstoreRulesHour, Rounds: 1}}, []hour{{At: oldest - fndstoreRulesHour, Rounds: 1}}},
		{"ended a moment earlier goes", []hour{{At: oldest - fndstoreRulesHour - 1, Rounds: 1}}, []hour{}},
		{"three parts, mixed with another hour",
			[]hour{{At: now, Watched: 1000, Rounds: 1}, {At: now - fndstoreRulesHour, Watched: 7, Rounds: 5}, {At: now, Watched: 200, Rounds: 2}, {At: now, Watched: 30, Rounds: 3}},
			[]hour{{At: now - fndstoreRulesHour, Watched: 7, Rounds: 5}, {At: now, Watched: 1230, Rounds: 6}}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := results{Hours: c.in}
			r.tidy(fndstoreRulesNoon)
			fndstoreRulesSame(t, "hours", r.Hours, c.want)
		})
	}
}

func TestRulesJoin_fndstoreRules(t *testing.T) {
	for _, c := range []struct {
		name       string
		a, b, want hour
	}{
		{"every count is added",
			hour{At: 9, Watched: 1000, Rounds: 100, Lost: 1, Router: 10, Provider: 20, VPN: 30, Steps: tally{{1, 2, 3}, {4, 5, 6}, {7, 8, 9}}},
			hour{At: 9, Watched: 2000, Rounds: 300, Lost: 4, Router: 50, Provider: 60, VPN: 70, Steps: tally{{10, 20, 30}, {40, 50, 60}, {70, 80, 90}}},
			hour{At: 9, Watched: 3000, Rounds: 400, Lost: 5, Router: 60, Provider: 80, VPN: 100, Steps: tally{{11, 22, 33}, {44, 55, 66}, {77, 88, 99}}}},
		{"pings weigh by rounds",
			hour{Rounds: 1, RouterPing: 4, InternetPing: 40, ProviderPing: 8},
			hour{Rounds: 3, RouterPing: 8, InternetPing: 20, ProviderPing: 16},
			hour{Rounds: 4, RouterPing: 7, InternetPing: 25, ProviderPing: 14}},
		// 0 means there is no ping, not a quick one.
		{"a missing ping doesn't pull the other down",
			hour{Rounds: 10, RouterPing: 0, InternetPing: 30, ProviderPing: 0},
			hour{Rounds: 90, RouterPing: 5, InternetPing: 0, ProviderPing: 0},
			hour{Rounds: 100, RouterPing: 5, InternetPing: 30, ProviderPing: 0}},
	} {
		t.Run(c.name, func(t *testing.T) { fndstoreRulesSame(t, "joined", join(c.a, c.b), c.want) })
	}
}

func TestRulesLoadLog_fndstoreRules(t *testing.T) {
	// The time of every line is long enough after 1970 to count as recent.
	const s = "1798455600000" // 11:00 on the day
	start := ms(1798455600000)
	good := outage{Start: start + 60_000, End: start + 61_000, Fault: beyond}
	const goodLine = `{"outage":{"start":1798455660000,"end":1798455661000,"fault":"beyond"}}` + "\n"
	for _, c := range []struct {
		name, line string
		outages    []outage
		hours      []hour
	}{
		{"an outage without a start", `{"outage":{"start":0,"end":` + s + `,"fault":"home"}}`, []outage{good}, []hour{}},
		{"an outage that ends before it starts", `{"outage":{"start":` + s + `,"end":1798455599999,"fault":"home"}}`, []outage{good}, []hour{}},
		{"an outage of no length counts", `{"outage":{"start":` + s + `,"end":` + s + `,"fault":"home"}}`, []outage{{Start: start, End: start, Fault: atHome}, good}, []hour{}},
		{"an hour without rounds", `{"hour":{"at":` + s + `,"watched":5,"rounds":0}}`, []outage{good}, []hour{}},
		{"one round is enough", `{"hour":{"at":` + s + `,"watched":5,"rounds":1}}`, []outage{good}, []hour{{At: start, Watched: 5, Rounds: 1}}},
		{"a damaged line", `{"hour":{"at":` + s + `,"wat` + "\x00\x00", []outage{good}, []hour{}},
		{"fields of a newer finder", `{"mood":"sunny","hour":{"at":` + s + `,"rounds":2,"jitter":3}}`, []outage{good}, []hour{{At: start, Rounds: 2}}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			fndstoreRulesWrite(t, dir, logName, `{"id":"abc"}`+"\n"+c.line+"\n"+goodLine)
			want := results{App: "speedtest-finder", Version: 1, ID: "abc", Made: at(fndstoreRulesNoon), Outages: c.outages, Hours: c.hours}
			fndstoreRulesSame(t, "loaded", fndstoreRulesLoad(t, dir), want)
		})
	}
}

func TestRulesLoadNow_fndstoreRules(t *testing.T) {
	h := at(fndstoreRulesNoon) - fndstoreRulesHour
	line := func(e entry) string {
		b, err := json.Marshal(e)
		if err != nil {
			t.Fatal(err)
		}
		return string(b) + "\n"
	}
	logged := outage{Start: h, End: h + 5000, Fault: onLine}
	for _, c := range []struct {
		name, now string
		outages   []outage
		hours     []hour
	}{
		{"a first hour, before the log has any", line(entry{Hour: &hour{At: h, Rounds: 9}}), []outage{logged}, []hour{{At: h, Rounds: 9}}},
		{"cut short", `{"hour":{"at":1798455600000,"rounds":9}`, []outage{logged}, []hour{}},
		{"its outage has ended since", line(entry{Outage: &outage{Start: h, End: h + 4000, Fault: unclear}}), []outage{logged}, []hour{}},
		// The log has the verdict on the whole outage.
		{"its outage ended right then", line(entry{Outage: &outage{Start: h, End: h + 5000, Fault: unclear}}), []outage{logged}, []hour{}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			fndstoreRulesWrite(t, dir, logName, line(entry{Outage: &logged}))
			fndstoreRulesWrite(t, dir, nowName, c.now)
			r := fndstoreRulesLoad(t, dir)
			fndstoreRulesSame(t, "outages", r.Outages, c.outages)
			fndstoreRulesSame(t, "hours", r.Hours, c.hours)
		})
	}
}

// The page reads this, so names matter, and what is unknown is left out.
func TestRulesExportFormat_fndstoreRules(t *testing.T) {
	r := results{App: "speedtest-finder", Version: 1, ID: "abc", Made: 7,
		Outages: []outage{{Start: 1, End: 2, Fault: atHome, Offline: true}, {Start: 3, End: 4, Fault: pastHome, VPN: true}},
		Hours: []hour{{At: 5, Watched: 6, Rounds: 7, Lost: 1, Router: 2, Provider: 3, VPN: 4, RouterPing: 1.5, InternetPing: 20},
			{At: 8, Rounds: 1, ProviderPing: 9.25, Steps: tally{{1, 0, 0}, {2, 1, 0}, {3, 1, 1}}}}}
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"app":"speedtest-finder","version":1,"id":"abc","made":7,` +
		`"outages":[{"start":1,"end":2,"fault":"home","offline":true},{"start":3,"end":4,"fault":"outside","vpn":true}],` +
		`"hours":[{"at":5,"watched":6,"rounds":7,"lost":1,"router":2,"provider":3,"vpn":4,"routerPing":1.5,"internetPing":20},` +
		`{"at":8,"watched":0,"rounds":1,"lost":0,"router":0,"provider":0,"vpn":0,"routerPing":0,"internetPing":0,"providerPing":9.25,"steps":[[1,0,0],[2,1,0],[3,1,1]]}]}`
	if string(b) != want {
		t.Errorf("export:\n got %s\nwant %s", b, want)
	}
}

func TestRulesLoadNothingYet_fndstoreRules(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "missing")
	want := results{App: "speedtest-finder", Version: 1, Made: at(fndstoreRulesNoon), Outages: []outage{}, Hours: []hour{}}
	fndstoreRulesSame(t, "loaded", fndstoreRulesLoad(t, dir), want)
	fndstoreRulesGone(t, dir) // reading makes no folder
}

func TestRulesLoadUnreadableLogIsNoEmptyOne_fndstoreRules(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, logName), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := load(dir, fndstoreRulesNoon); err == nil {
		t.Error("a log that can't be read was taken for an empty one")
	}
}

// A report is often made while the finder runs.
func TestRulesLoadChangesNoFile_fndstoreRules(t *testing.T) {
	dir := t.TempDir()
	const log, now = "{\"id\":\"abc\"}\nbroken\n", `{"hour":{"at":1798455600000,"rounds":3}}`
	fndstoreRulesWrite(t, dir, logName, log)
	fndstoreRulesWrite(t, dir, nowName, now)
	fndstoreRulesLoad(t, dir)
	if got := fndstoreRulesRead(t, dir, logName); got != log {
		t.Errorf("log became %q", got)
	}
	if got := fndstoreRulesRead(t, dir, nowName); got != now {
		t.Errorf("now became %q", got)
	}
}

func TestRulesPruneRewrites_fndstoreRules(t *testing.T) {
	s, _ := fndstoreRulesStore(t)
	fndstoreRulesWrite(t, s.dir, logName, `{"hour":{"at":1798455600000,"watched":10,"rounds":1}}
{"outage":{"start":1798455620000,"end":1798455630000,"fault":"dns"}}
half a li
{"id":"abc"}
{"outage":{"start":1700000000000,"end":1700000001000,"fault":"home"}}
{"outage":{"start":1798455600000,"end":1798455610000,"fault":"line"}}
`)
	fndstoreRulesWrite(t, s.dir, nowName, `{"hour":{"at":1798455600000,"watched":20,"rounds":2}}`)
	want := `{"id":"abc"}
{"outage":{"start":1798455600000,"end":1798455610000,"fault":"line"}}
{"outage":{"start":1798455620000,"end":1798455630000,"fault":"dns"}}
{"hour":{"at":1798455600000,"watched":30,"rounds":3,"lost":0,"router":0,"provider":0,"vpn":0,"routerPing":0,"internetPing":0}}
`
	for _, turn := range []string{"first", "second"} { // the second must not count anything again
		if err := s.prune(fndstoreRulesNoon); err != nil {
			t.Fatal(err)
		}
		if got := fndstoreRulesRead(t, s.dir, logName); got != want {
			t.Errorf("%s time:\n got %s\nwant %s", turn, got, want)
		}
		fndstoreRulesGone(t, filepath.Join(s.dir, nowName))
	}
}

func TestRulesNewFolder_fndstoreRules(t *testing.T) {
	base := t.TempDir()
	ids := map[string]string{}
	for _, name := range []string{"one", "two"} {
		dir := filepath.Join(base, "settings", name)
		_, unlock, err := openStore(dir, func(string) {})
		if err != nil {
			t.Fatal(err)
		}
		unlock()
		info, err := os.Stat(dir)
		if err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS != "windows" && info.Mode().Perm() != 0o700 {
			t.Errorf("%s: folder is %v, not just for its owner", name, info.Mode())
		}
		id := fndstoreRulesLoad(t, dir).ID
		// The page takes only 1 to 64 letters, digits, - and _.
		if id == "" || len(id) > 64 || strings.Trim(id, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") != "" {
			t.Errorf("%s: the page refuses id %q", name, id)
		}
		if other, ok := ids[id]; ok {
			t.Errorf("%s has the same id as %s: %q", name, other, id)
		}
		ids[id] = name
	}
}

func TestRulesSecondFinderIsTold_fndstoreRules(t *testing.T) {
	dir := t.TempDir()
	_, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	_, _, err = openStore(dir, func(string) {})
	if want := "is another finder already running? Couldn't lock " + dir + ": "; err == nil || !strings.HasPrefix(err.Error(), want) {
		t.Errorf("got %v, want %q and the reason", err, want)
	}
}

func TestRulesFailedStartLetsGo_fndstoreRules(t *testing.T) {
	dir := t.TempDir()
	log := filepath.Join(dir, logName)
	if err := os.Mkdir(log, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, _, err := openStore(dir, func(string) {}); err == nil {
		t.Fatal("started with a log that can't be read")
	}
	if err := os.Remove(log); err != nil {
		t.Fatal(err)
	}
	_, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatalf("still locked: %v", err)
	}
	unlock()
}

func TestRulesOutageIsSaid_fndstoreRules(t *testing.T) {
	for _, c := range []struct {
		name string
		o    outage
		want string
	}{
		{"past a VPN", outage{Start: 1000, End: 61_000, Fault: pastHome, VPN: true}, "Outage over after 1 min. Your router works. The problem is after it, and may be the VPN."},
		{"without one", outage{Start: 1000, End: 4000, Fault: pastHome}, "Outage over after 3 s. Your router works. The problem is after it: the modem, the line or the provider."},
	} {
		t.Run(c.name, func(t *testing.T) {
			s, said := fndstoreRulesStore(t)
			s.outage(c.o)
			fndstoreRulesSame(t, "said", *said, []string{c.want})
		})
	}
}

func TestRulesNowIsReplaced_fndstoreRules(t *testing.T) {
	s, said := fndstoreRulesStore(t)
	h := at(fndstoreRulesNoon) - fndstoreRulesHour
	s.now(hour{At: h, Rounds: 1}, &outage{Start: h, End: h + 1000, Fault: atHome})
	s.now(hour{At: h, Rounds: 2}, nil)
	r := fndstoreRulesLoad(t, s.dir)
	fndstoreRulesSame(t, "hours", r.Hours, []hour{{At: h, Rounds: 2}})
	fndstoreRulesSame(t, "outages", r.Outages, []outage{})
	fndstoreRulesSame(t, "said", *said, []string{})
	if info, err := os.Stat(filepath.Join(s.dir, nowName)); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Errorf("now: %v, %v; only its owner may read it", info, err)
	}
}

func TestRulesHourIsCountedOnce_fndstoreRules(t *testing.T) {
	s, said := fndstoreRulesStore(t)
	h := hour{At: at(fndstoreRulesNoon) - fndstoreRulesHour, Watched: 60_000, Rounds: 30}
	s.now(h, nil)
	s.hour(h)
	fndstoreRulesSame(t, "hours", fndstoreRulesLoad(t, s.dir).Hours, []hour{h})
	fndstoreRulesGone(t, filepath.Join(s.dir, nowName))
	fndstoreRulesSame(t, "said", *said, []string{})
}

func TestRulesDailyPrune_fndstoreRules(t *testing.T) {
	for _, c := range []struct {
		name   string
		after  time.Duration
		pruned bool
	}{
		{"not at a day exactly", 24 * time.Hour, false},
		{"just past a day", 24*time.Hour + time.Millisecond, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			synctest.Test(t, func(t *testing.T) {
				s := &store{dir: dir, shown: func(l string) { t.Errorf("said %q", l) }, pruned: time.Now()}
				fndstoreRulesWrite(t, dir, logName, "{\"id\":\"abc\"}\ndamaged\n")
				time.Sleep(c.after)
				s.hour(hour{At: at(time.Now()), Rounds: 1})
				if pruned := !strings.Contains(fndstoreRulesRead(t, dir, logName), "damaged"); pruned != c.pruned {
					t.Errorf("pruned: %v, want %v", pruned, c.pruned)
				}
				if c.pruned && !s.pruned.Equal(time.Now()) {
					t.Errorf("the next day counts from %v, not from now", s.pruned)
				}
			})
		})
	}
}

func TestRulesComplainsOnce_fndstoreRules(t *testing.T) {
	s, said := fndstoreRulesStore(t)
	full := errors.New("disk full")
	for _, err := range []error{nil, full, full, errors.New("other"), nil, nil, full} {
		s.check(err)
	}
	const line = "Couldn't save results: disk full"
	fndstoreRulesSame(t, "said", *said, []string{line, line})
}

func TestRulesGoesOnAfterFailing_fndstoreRules(t *testing.T) {
	s, said := fndstoreRulesStore(t)
	dir := s.dir
	s.dir = filepath.Join(dir, "later")
	h := at(fndstoreRulesNoon) - fndstoreRulesHour
	first := outage{Start: h, End: h + 1000, Fault: onLine}
	s.outage(first)
	if len(*said) != 2 || !strings.HasPrefix((*said)[0], "Couldn't save results: ") || !strings.HasPrefix((*said)[1], "Outage over after 1 s. ") {
		t.Errorf("said %q, want the failure and then the outage", *said)
	}
	if err := os.Mkdir(s.dir, 0o700); err != nil {
		t.Fatal(err)
	}
	next := outage{Start: h + 5000, End: h + 6000, Fault: beyond}
	s.outage(next)
	fndstoreRulesSame(t, "outages", fndstoreRulesLoad(t, s.dir).Outages, []outage{first, next}) // the first was kept
}

func TestRulesReplace_fndstoreRules(t *testing.T) {
	t.Run("a longer file and a longer leftover", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "x")
		fndstoreRulesWrite(t, dir, "x", "a much longer text")
		fndstoreRulesWrite(t, dir, "x.new", "left by a power cut")
		if err := replace(path, []byte("short"), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := fndstoreRulesRead(t, dir, "x"); got != "short" {
			t.Errorf("got %q, want %q", got, "short")
		}
		fndstoreRulesGone(t, path+".new")
	})
	t.Run("a failure keeps the old file", func(t *testing.T) {
		dir := t.TempDir()
		fndstoreRulesWrite(t, dir, "x", "old")
		if err := os.Mkdir(filepath.Join(dir, "x.new"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := replace(filepath.Join(dir, "x"), []byte("new"), 0o600); err == nil {
			t.Error("no error, though nothing could be written")
		}
		if got := fndstoreRulesRead(t, dir, "x"); got != "old" {
			t.Errorf("got %q, want the old file", got)
		}
	})
}

func TestRulesDefaultDir_fndstoreRules(t *testing.T) {
	t.Run("set", func(t *testing.T) {
		t.Setenv("FINDER_DIR", "/data")
		if got, err := defaultDir(); got != "/data" || err != nil {
			t.Errorf("got %q, %v, want /data", got, err)
		}
	})
	t.Run("empty is not set", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("FINDER_DIR", "")
		t.Setenv("HOME", home)
		t.Setenv("XDG_CONFIG_HOME", "")
		t.Setenv("AppData", home)
		want := filepath.Join(home, "speedtest-finder")
		switch {
		case runtime.GOOS == "darwin":
			want = filepath.Join(home, "Library", "Application Support", "speedtest-finder")
		case runtime.GOOS == "linux" && os.Geteuid() == 0:
			want = "/var/lib/speedtest-finder"
		case runtime.GOOS != "windows":
			want = filepath.Join(home, ".config", "speedtest-finder")
		}
		if got, err := defaultDir(); got != want || err != nil {
			t.Errorf("got %q, %v, want %q", got, err, want)
		}
	})
}

// now.json has the only copy of the hour if the log couldn't take it.
func TestRulesFailedHourKeepsNow_fndstoreRules(t *testing.T) {
	s, _ := fndstoreRulesStore(t)
	h := hour{At: at(fndstoreRulesNoon) - fndstoreRulesHour, Watched: 3_600_000, Rounds: 1800}
	s.now(h, nil)
	log := filepath.Join(s.dir, logName)
	if err := os.Mkdir(log, 0o700); err != nil { // can't be written to
		t.Fatal(err)
	}
	s.hour(h)
	if err := os.Remove(log); err != nil {
		t.Fatal(err)
	}
	fndstoreRulesSame(t, "hours", fndstoreRulesLoad(t, s.dir).Hours, []hour{h})
}

// A disk that fills up takes part of a line. Once it has room again, the next line counts.
func TestRulesLineAfterAPartialOne_fndstoreRules(t *testing.T) {
	s, _ := fndstoreRulesStore(t)
	fndstoreRulesWrite(t, s.dir, logName, "{\"id\":\"abc\"}\n"+`{"outage":{"start":17`)
	s.broken = true // as after that write
	h := at(fndstoreRulesNoon) - fndstoreRulesHour
	next := outage{Start: h, End: h + 1000, Fault: beyond}
	s.outage(next)
	fndstoreRulesSame(t, "outages", fndstoreRulesLoad(t, s.dir).Outages, []outage{next})
}

// Damaged lines are skipped and cleaned up, however long: a power cut can leave a run of zeros.
func TestRulesLongDamagedLine_fndstoreRules(t *testing.T) {
	dir := t.TempDir()
	fndstoreRulesWrite(t, dir, logName, "{\"id\":\"abc\"}\n"+strings.Repeat("\x00", 70_000)+"\n"+`{"hour":{"at":1798455600000,"rounds":3}}`+"\n")
	r, err := load(dir, fndstoreRulesNoon)
	if err != nil {
		t.Fatal(err)
	}
	fndstoreRulesSame(t, "hours", r.Hours, []hour{{At: 1798455600000, Rounds: 3}})
}
