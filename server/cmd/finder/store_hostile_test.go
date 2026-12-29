package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"math/rand/v2"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// fndstoreHostileNow is the time these tests load at, and fndstoreHostileH an hour before it.
var fndstoreHostileNow = time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

const fndstoreHostileH ms = 1798452000000 // 2026-12-28 10:00 UTC

// fndstoreHostileGood is a log with one id, one outage and one hour.
const (
	fndstoreHostileID     = `{"id":"MYFINDER"}`
	fndstoreHostileOutage = `{"outage":{"start":1798452001000,"end":1798452031000,"fault":"line"}}`
	fndstoreHostileHour   = `{"hour":{"at":1798452000000,"watched":60000,"rounds":30,"lost":1,"router":30,"provider":20,"vpn":0,"routerPing":2.5,"internetPing":10}}`
)

func fndstoreHostileOutages() []outage {
	return []outage{{Start: fndstoreHostileH + 1000, End: fndstoreHostileH + 31_000, Fault: onLine}}
}

func fndstoreHostileHours() []hour {
	return []hour{{At: fndstoreHostileH, Watched: 60_000, Rounds: 30, Lost: 1, Router: 30, Provider: 20, RouterPing: 2.5, InternetPing: 10}}
}

func fndstoreHostileWrite(t *testing.T, dir, name, text string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func fndstoreHostileRead(t *testing.T, dir, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// fndstoreHostileBlock puts a folder with something in it where a file should go,
// which stops writing and removing on every system, even for root.
func fndstoreHostileBlock(t *testing.T, dir, name string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, name, "in the way"), 0o700); err != nil {
		t.Fatal(err)
	}
}

func fndstoreHostileUnblock(t *testing.T, dir, name string) {
	t.Helper()
	if err := os.RemoveAll(filepath.Join(dir, name)); err != nil {
		t.Fatal(err)
	}
}

func fndstoreHostileLoad(t *testing.T, dir string) results {
	t.Helper()
	r, err := load(dir, fndstoreHostileNow)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	return r
}

func fndstoreHostileCheck(t *testing.T, input string, r results, id string, outages []outage, hours []hour) {
	t.Helper()
	if len(input) > 300 {
		input = input[:300] + "..."
	}
	if r.ID != id {
		t.Errorf("id %q, want %q, from:\n%q", r.ID, id, input)
	}
	if !reflect.DeepEqual(r.Outages, outages) {
		t.Errorf("outages %+v\nwant %+v, from:\n%q", r.Outages, outages, input)
	}
	if !reflect.DeepEqual(r.Hours, hours) {
		t.Errorf("hours %+v\nwant %+v, from:\n%q", r.Hours, hours, input)
	}
}

// Damage in the middle of the log costs that line and nothing else.
func TestHostileLog_fndstoreHostile(t *testing.T) {
	for _, c := range []struct{ name, bad string }{
		{"zeros left by a power cut", strings.Repeat("\x00", 4096)},
		{"JSON that isn't an entry", "null\n[]\n5\n\"outage\"\ntrue\n{}\n\n   "},
		{"fields of the wrong type or size", `{"outage":{"start":1798452100000,"end":1798452200000,"fault":7}}` + "\n" + `{"hour":{"at":1798452000000,"rounds":30,"watched":60000,"internetPing":"10"}}` + "\n" + `{"outage":{"start":1798452100000,"end":99999999999999999999,"fault":"line"}}` + "\n" + `{"hour":{"at":1798452000000,"rounds":30,"internetPing":1e999}}`},
		{"ids that aren't one", `{"id":["OTHER"]}` + "\n" + `{"id":""}`},
		{"two lines run together", fndstoreHostileOutage + fndstoreHostileHour},
		{"outages at impossible times", `{"outage":{"start":1798452100000,"end":1798452099999,"fault":"line"}}` + "\n" + `{"outage":{"end":1798452200000,"fault":"line"}}` + "\n" + `{"outage":{"start":-5,"end":1798452200000,"fault":"line"}}`},
		{"hours without rounds", `{"hour":{"at":1798452000000,"watched":60000,"lost":9}}` + "\n" + `{"hour":{"at":1798452000000,"watched":60000,"rounds":-30}}`},
		{"a long damaged line", strings.Repeat("x", 60_000)},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			log := strings.Join([]string{fndstoreHostileID, fndstoreHostileOutage, c.bad, fndstoreHostileHour, ""}, "\n")
			fndstoreHostileWrite(t, dir, logName, log)
			fndstoreHostileCheck(t, log, fndstoreHostileLoad(t, dir), "MYFINDER", fndstoreHostileOutages(), fndstoreHostileHours())
		})
	}

	t.Run("an endless damaged line", func(t *testing.T) {
		dir := t.TempDir()
		log := strings.Join([]string{fndstoreHostileID, fndstoreHostileOutage, strings.Repeat("\x00", 70_000), fndstoreHostileHour, ""}, "\n")
		fndstoreHostileWrite(t, dir, logName, log)
		fndstoreHostileCheck(t, log, fndstoreHostileLoad(t, dir), "MYFINDER", fndstoreHostileOutages(), fndstoreHostileHours())
	})

	t.Run("nothing but damage is an empty export", func(t *testing.T) {
		dir := t.TempDir()
		fndstoreHostileWrite(t, dir, logName, "\xff\xfe\x00garbage\n{{{\n")
		b, err := json.Marshal(fndstoreHostileLoad(t, dir))
		want := `{"app":"speedtest-finder","version":1,"id":"","made":1798459200000,"outages":[],"hours":[]}`
		if err != nil || string(b) != want {
			t.Errorf("got %s, %v\nwant %s", b, err, want)
		}
	})
}

// Lines from an older or a newer finder still count.
func TestHostileFormats_fndstoreHostile(t *testing.T) {
	bare := hour{At: fndstoreHostileH, Rounds: 30}
	full := bare
	full.Steps = tally{{30, 1, 2}, {}, {30, 3, 4}}
	short := bare
	short.At += 3_600_000
	short.Steps = tally{{30, 1, 0}, {}, {}}
	for _, c := range []struct {
		name, line string
		outages    []outage
		hours      []hour
	}{
		{"an old hour without the later fields", `{"hour":{"at":1798452000000,"rounds":30}}`, []outage{}, []hour{bare}},
		{"fields from a newer finder", `{"v":9,"outage":{"start":1798452001000,"end":1798452031000,"fault":"line","why":{"a":[1]}},"hour":null}`, fndstoreHostileOutages(), []hour{}},
		{"more or fewer steps than are known", `{"hour":{"at":1798452000000,"rounds":30,"steps":[[30,1,2,99],[0,0,0],[30,3,4],[9,9,9]]}}` + "\n" + `{"hour":{"at":1798455600000,"rounds":30,"steps":[[30,1]]}}`, []outage{}, []hour{full, short}},
		{"a fault from a newer finder", `{"outage":{"start":1798452001000,"end":1798452031000,"fault":"satellite"}}`,
			[]outage{{Start: fndstoreHostileH + 1000, End: fndstoreHostileH + 31_000, Fault: "satellite"}}, []hour{}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			fndstoreHostileWrite(t, dir, logName, c.line+"\r\n") // as if edited on Windows
			fndstoreHostileCheck(t, c.line, fndstoreHostileLoad(t, dir), "", c.outages, c.hours)
		})
	}
}

// A bad now.json never harms what is in the log.
func TestHostileNowFile_fndstoreHostile(t *testing.T) {
	log := strings.Join([]string{fndstoreHostileID, fndstoreHostileOutage, fndstoreHostileHour, ""}, "\n")
	later := outage{Start: fndstoreHostileH + 90_000, End: fndstoreHostileH + 95_000, Fault: atHome}
	for _, c := range []struct {
		name, now string
		outages   []outage
	}{
		{"an hour of the wrong type", `{"outage":{"start":1798452090000,"end":1798452095000,"fault":"home"},"hour":[]}`, fndstoreHostileOutages()},
		{"someone else's id", `{"id":"OTHER"}`, fndstoreHostileOutages()},
		{"an outage with an hour that has no rounds yet", `{"outage":{"start":1798452090000,"end":1798452095000,"fault":"home"},"hour":{"at":1798452000000,"rounds":0,"watched":7}}`, append(fndstoreHostileOutages(), later)},
		{"an earlier state of an outage in the log", `{"outage":{"start":1798452001000,"end":1798452005000,"fault":"home"}}`, fndstoreHostileOutages()},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			fndstoreHostileWrite(t, dir, logName, log)
			fndstoreHostileWrite(t, dir, nowName, c.now)
			fndstoreHostileCheck(t, c.now, fndstoreHostileLoad(t, dir), "MYFINDER", c.outages, fndstoreHostileHours())
		})
	}

	t.Run("a folder in its place", func(t *testing.T) {
		dir := t.TempDir()
		fndstoreHostileWrite(t, dir, logName, log)
		fndstoreHostileBlock(t, dir, nowName)
		fndstoreHostileCheck(t, log, fndstoreHostileLoad(t, dir), "MYFINDER", fndstoreHostileOutages(), fndstoreHostileHours())
	})

	t.Run("the log is gone", func(t *testing.T) {
		dir := t.TempDir()
		now := strings.TrimSuffix(fndstoreHostileOutage, "}") + "," + strings.TrimPrefix(fndstoreHostileHour, "{")
		fndstoreHostileWrite(t, dir, nowName, now)
		fndstoreHostileCheck(t, now, fndstoreHostileLoad(t, dir), "", fndstoreHostileOutages(), fndstoreHostileHours())
	})
}

// fndstoreHostileOpen opens a store and collects what it says.
func fndstoreHostileOpen(t *testing.T, dir string) (*store, *[]string) {
	t.Helper()
	said := &[]string{}
	s, unlock, err := openStore(dir, func(l string) { *said = append(*said, l) })
	if err != nil {
		t.Fatalf("openStore(%q): %v", dir, err)
	}
	t.Cleanup(unlock)
	return s, said
}

func TestHostileOpen_fndstoreHostile(t *testing.T) {
	t.Run("only looking makes no folder", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "none")
		fndstoreHostileCheck(t, dir, fndstoreHostileLoad(t, dir), "", []outage{}, []hour{})
		if _, err := os.Stat(dir); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("load made %s: %v", dir, err)
		}
	})

	t.Run("the log can't be read", func(t *testing.T) {
		dir := t.TempDir()
		fndstoreHostileBlock(t, dir, logName)
		if r, err := load(dir, fndstoreHostileNow); err == nil {
			t.Errorf("load said nothing was wrong: %+v", r)
		}
		if _, _, err := openStore(dir, func(string) {}); err == nil {
			t.Fatal("openStore said nothing was wrong")
		}
		// It must have let go of the folder, or fixing the log wouldn't help.
		fndstoreHostileUnblock(t, dir, logName)
		fndstoreHostileOpen(t, dir)
	})

	t.Run("the lock can't be made", func(t *testing.T) {
		dir := t.TempDir()
		fndstoreHostileBlock(t, dir, "lock")
		fndstoreHostileWrite(t, dir, logName, "keep me")
		_, _, err := openStore(dir, func(string) {})
		if want := "is another finder already running? Couldn't lock " + dir + ": "; err == nil || !strings.HasPrefix(err.Error(), want) {
			t.Errorf("got %v, want %q...", err, want)
		}
		if got := fndstoreHostileRead(t, dir, logName); got != "keep me" {
			t.Errorf("the log was changed without the lock: %q", got)
		}
	})

	t.Run("a folder with an odd name", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "100%d %s Zoë 测速 \u202e🛜", "in")
		s, said := fndstoreHostileOpen(t, dir)
		fndstoreHostileUnblock(t, dir, logName)
		fndstoreHostileBlock(t, dir, logName)
		s.append(entry{ID: "X"})
		if want := "Couldn't save results: open " + filepath.Join(dir, logName) + ": "; len(*said) != 1 || !strings.HasPrefix((*said)[0], want) {
			t.Errorf("said %q, want one %q...", *said, want)
		}
	})

	t.Run("a new id if the old one is damaged", func(t *testing.T) {
		ids := map[string]bool{}
		for range 3 {
			dir := t.TempDir()
			fndstoreHostileWrite(t, dir, logName, `{"id":"MYFIN`+"\n")
			fndstoreHostileOpen(t, dir)
			id := fndstoreHostileLoad(t, dir).ID
			if len(id) < 20 || ids[id] {
				t.Errorf("id %q is short or not unique among %v", id, ids)
			}
			ids[id] = true
		}
	})
}

func TestHostilePrune_fndstoreHostile(t *testing.T) {
	t.Run("damage is cleaned away", func(t *testing.T) {
		dir := t.TempDir()
		fndstoreHostileWrite(t, dir, logName, strings.Join([]string{"\x00\x00", fndstoreHostileHour, "{", fndstoreHostileID, `{"hour":{"at":5}}`, fndstoreHostileOutage, `{"outage":{"sta`}, "\n"))
		s := &store{dir: dir, shown: func(string) {}}
		if err := s.prune(fndstoreHostileNow); err != nil {
			t.Fatal(err)
		}
		want := strings.Join([]string{fndstoreHostileID, fndstoreHostileOutage, fndstoreHostileHour, ""}, "\n")
		if got := fndstoreHostileRead(t, dir, logName); got != want {
			t.Errorf("got:\n%s\nwant:\n%s", got, want)
		}
	})

	t.Run("text can't add lines of its own", func(t *testing.T) {
		dir := t.TempDir()
		id := "A\n" + fndstoreHostileOutage + "\n</script>\u2028\"\\"
		o := outage{Start: fndstoreHostileH, End: fndstoreHostileH, Fault: fault("x\r\n" + fndstoreHostileHour + "\n")}
		s := &store{dir: dir, shown: func(string) {}}
		s.append(entry{ID: id})
		s.append(entry{Outage: &o})
		if err := s.prune(fndstoreHostileNow); err != nil {
			t.Fatal(err)
		}
		fndstoreHostileCheck(t, id, fndstoreHostileLoad(t, dir), id, []outage{o}, []hour{})
	})

	t.Run("no room for the new log", func(t *testing.T) {
		dir := t.TempDir()
		log, now := fndstoreHostileID+"\n{torn\n"+fndstoreHostileHour+"\n", fndstoreHostileOutage
		fndstoreHostileWrite(t, dir, logName, log)
		fndstoreHostileWrite(t, dir, nowName, now)
		fndstoreHostileBlock(t, dir, logName+".new")
		s := &store{dir: dir, shown: func(string) {}}
		if err := s.prune(fndstoreHostileNow); err == nil {
			t.Error("prune said nothing was wrong")
		}
		if got := fndstoreHostileRead(t, dir, logName); got != log {
			t.Errorf("the log is now %q", got)
		}
		if got := fndstoreHostileRead(t, dir, nowName); got != now {
			t.Errorf("now.json is now %q", got)
		}
		if !s.pruned.IsZero() {
			t.Errorf("it counts as pruned at %v", s.pruned)
		}
	})

	t.Run("now.json can't be removed", func(t *testing.T) {
		dir := t.TempDir()
		fndstoreHostileBlock(t, dir, nowName)
		s := &store{dir: dir, shown: func(string) {}}
		// If this went unnoticed, a leftover hour would be counted again at every start.
		if err := s.prune(fndstoreHostileNow); err == nil {
			t.Error("prune said nothing was wrong")
		}
	})

	t.Run("a failed daily clean-up is tried again", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			dir := t.TempDir()
			s, said := fndstoreHostileOpen(t, dir)
			time.Sleep(25 * time.Hour)
			fndstoreHostileBlock(t, dir, logName+".new")
			s.append(entry{Outage: &outage{Start: 1, End: 2}}) // long ago
			h := at(time.Now().Truncate(time.Hour))
			s.hour(hour{At: h, Rounds: 1})
			if len(*said) != 1 || !strings.HasPrefix((*said)[0], "Couldn't save results: ") {
				t.Errorf("said %q, want one complaint", *said)
			}
			fndstoreHostileUnblock(t, dir, logName+".new")
			time.Sleep(time.Hour)
			s.hour(hour{At: h + 3_600_000, Rounds: 1})
			if got := fndstoreHostileRead(t, dir, logName); strings.Contains(got, "outage") || strings.Count(got, `"hour"`) != 2 {
				t.Errorf("not cleaned up an hour later:\n%s", got)
			}
			if len(*said) != 1 {
				t.Errorf("said %q", *said)
			}
		})
	})
}

func TestHostileReplace_fndstoreHostile(t *testing.T) {
	t.Run("a longer leftover from a crash", func(t *testing.T) {
		dir := t.TempDir()
		fndstoreHostileWrite(t, dir, "x.new", strings.Repeat("old", 1000))
		if err := replace(filepath.Join(dir, "x"), []byte("new"), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := fndstoreHostileRead(t, dir, "x"); got != "new" {
			t.Errorf("got %d bytes, want just %q", len(got), "new")
		}
	})
}

func TestHostileSaving_fndstoreHostile(t *testing.T) {
	const h = fndstoreHostileH
	start := func(t *testing.T) (*store, string, *[]string) {
		dir, said := t.TempDir(), &[]string{}
		return &store{dir: dir, shown: func(l string) { *said = append(*said, l) }, pruned: time.Now()}, dir, said
	}

	t.Run("complains once each time the disk fills up", func(t *testing.T) {
		s, dir, said := start(t)
		for i, blocked := range []bool{true, true, true, false, false, true, true} {
			fndstoreHostileUnblock(t, dir, logName)
			if blocked {
				fndstoreHostileBlock(t, dir, logName)
			}
			s.append(entry{Hour: &hour{At: h, Rounds: 1}})
			if want := []int{1, 1, 1, 1, 1, 2, 2}[i]; len(*said) != want {
				t.Errorf("after try %d: %d complaints, want %d: %q", i+1, len(*said), want, *said)
			}
		}
	})

	t.Run("an outage is still told if it can't be saved", func(t *testing.T) {
		s, dir, said := start(t)
		fndstoreHostileBlock(t, dir, logName)
		s.outage(outage{Start: h, End: h + 65_000, Fault: lookups})
		want := "Outage over after 1 min 5 s. The internet works, but looking up website names (DNS) doesn't."
		if len(*said) != 2 || !strings.HasPrefix((*said)[0], "Couldn't save results: ") || (*said)[1] != want {
			t.Errorf("said %q, want a complaint and %q", *said, want)
		}
	})

	t.Run("a number JSON can't hold leaves the log whole", func(t *testing.T) {
		s, dir, said := start(t)
		s.append(entry{Hour: &hour{At: h, Rounds: 1}})
		before := fndstoreHostileRead(t, dir, logName)
		for _, v := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
			s.append(entry{Hour: &hour{At: h, Rounds: 1, RouterPing: v}})
			if got := fndstoreHostileRead(t, dir, logName); got != before {
				t.Errorf("after a ping of %v the log is %q, want %q", v, got, before)
			}
		}
		if len(*said) != 1 || !strings.HasPrefix((*said)[0], "Couldn't save results: ") {
			t.Errorf("said %q, want one complaint", *said)
		}
	})

	t.Run("a number JSON can't hold leaves now.json whole", func(t *testing.T) {
		s, dir, said := start(t)
		good := hour{At: h, Watched: 5000, Rounds: 3}
		s.now(good, nil)
		s.now(hour{At: h, Watched: 9000, Rounds: 5, InternetPing: math.NaN()}, nil)
		fndstoreHostileCheck(t, "NaN", fndstoreHostileLoad(t, dir), "", []outage{}, []hour{good})
		if len(*said) != 1 {
			t.Errorf("said %q, want one complaint", *said)
		}
	})

	t.Run("now.json can't be written", func(t *testing.T) {
		s, dir, said := start(t)
		good := hour{At: h, Watched: 5000, Rounds: 3}
		s.now(good, nil)
		fndstoreHostileBlock(t, dir, nowName+".new")
		s.now(hour{At: h, Watched: 9000, Rounds: 5}, nil)
		fndstoreHostileCheck(t, "blocked", fndstoreHostileLoad(t, dir), "", []outage{}, []hour{good})
		if want := "Couldn't save results: open " + filepath.Join(dir, nowName) + ".new: "; len(*said) != 1 || !strings.HasPrefix((*said)[0], want) {
			t.Errorf("said %q, want one %q...", *said, want)
		}
	})

	t.Run("now.json can't be removed after an hour", func(t *testing.T) {
		s, dir, said := start(t)
		fndstoreHostileBlock(t, dir, nowName)
		s.hour(hour{At: h, Rounds: 2})
		fndstoreHostileCheck(t, "blocked", fndstoreHostileLoad(t, dir), "", []outage{}, []hour{{At: h, Rounds: 2}})
		if len(*said) != 1 || !strings.HasPrefix((*said)[0], "Couldn't save results: ") {
			t.Errorf("said %q, want one complaint", *said)
		}
	})

	t.Run("an hour that can't be added stays in now.json", func(t *testing.T) {
		s, dir, _ := start(t)
		h1 := hour{At: h, Watched: 3_540_000, Rounds: 1770}
		s.now(h1, nil)
		fndstoreHostileBlock(t, dir, logName)
		s.hour(hour{At: h, Watched: 3_600_000, Rounds: 1800})
		fndstoreHostileUnblock(t, dir, logName) // there is room again
		fndstoreHostileCheck(t, "blocked", fndstoreHostileLoad(t, dir), "", []outage{}, []hour{h1})
	})

	t.Run("a line cut short by a full disk costs only itself", func(t *testing.T) {
		s, dir, _ := start(t)
		// A full disk takes the first part of a line. Then there is room again.
		fndstoreHostileWrite(t, dir, logName, fndstoreHostileID+"\n"+fndstoreHostileOutage[:40])
		s.hour(fndstoreHostileHours()[0])
		fndstoreHostileCheck(t, "torn", fndstoreHostileLoad(t, dir), "MYFINDER", []outage{}, fndstoreHostileHours())
	})

	t.Run("an hour is counted once after a power cut", func(t *testing.T) {
		s, dir, _ := start(t)
		full := hour{At: h, Watched: 3_600_000, Rounds: 1800, Lost: 9}
		s.now(hour{At: h, Watched: 3_540_000, Rounds: 1770, Lost: 9}, nil)
		s.append(entry{Hour: &full}) // the first half of s.hour(full)
		fndstoreHostileCheck(t, "power cut", fndstoreHostileLoad(t, dir), "", []outage{}, []hour{full})
	})

	t.Run("bytes that aren't text", func(t *testing.T) {
		s, dir, _ := start(t)
		s.append(entry{Outage: &outage{Start: h, End: h + 1, Fault: "\xff\xfe\n"}})
		s.append(entry{Outage: &outage{Start: h + 5, End: h + 6, Fault: beyond}})
		want := []outage{{Start: h, End: h + 1, Fault: "\ufffd\ufffd\n"}, {Start: h + 5, End: h + 6, Fault: beyond}}
		fndstoreHostileCheck(t, "\xff\xfe", fndstoreHostileLoad(t, dir), "", want, []hour{})
	})
}

// fndstoreHostileSeeds runs an invariant over many random inputs, the same every time.
func fndstoreHostileSeeds(t *testing.T, n int, f func(t *testing.T, seed uint64, rnd *rand.Rand)) {
	t.Helper()
	for seed := range uint64(n) {
		if f(t, seed, rand.New(rand.NewPCG(seed, 7))); t.Failed() {
			t.Fatalf("with seed %d", seed)
		}
	}
}

// fndstoreHostileRandom makes results with doubles, in any order, some of them too old.
func fndstoreHostileRandom(rnd *rand.Rand) results {
	var r results
	for range rnd.IntN(30) {
		start := fndstoreHostileH - ms(rnd.IntN(100))*86_400_000 + ms(rnd.IntN(3))
		long := ms(rnd.IntN(4)) * 1000
		r.Outages = append(r.Outages, outage{Start: start, End: start + long, Fault: faultNames[int(long/1000)].fault, VPN: long > 1000})
	}
	for range rnd.IntN(30) {
		h := hour{At: fndstoreHostileH - ms(rnd.IntN(100*24/12))*12*3_600_000, Watched: ms(rnd.IntN(3_600_000)), Rounds: 1 + rnd.IntN(1800),
			Lost: rnd.IntN(9), Router: rnd.IntN(1800), Provider: rnd.IntN(1800), VPN: rnd.IntN(1800),
			// Quarters add up exactly, in any order.
			RouterPing: float64(rnd.IntN(20)) / 4, InternetPing: float64(rnd.IntN(400)) / 4}
		for i := range h.Steps {
			for j := range h.Steps[i] {
				h.Steps[i][j] = rnd.IntN(1800)
			}
		}
		r.Hours = append(r.Hours, h)
	}
	return r
}

func TestHostileInvariants_fndstoreHostile(t *testing.T) {
	oldest := at(fndstoreHostileNow.Add(-90 * 24 * time.Hour))

	t.Run("a log cut anywhere keeps its whole lines", func(t *testing.T) {
		dir := t.TempDir()
		log := strings.Join([]string{fndstoreHostileID, fndstoreHostileOutage, fndstoreHostileHour, ""}, "\n")
		for cut := range len(log) + 1 {
			fndstoreHostileWrite(t, dir, logName, log[:cut])
			id, outages, hours := "", []outage{}, []hour{}
			if cut >= len(fndstoreHostileID) {
				id = "MYFINDER"
			}
			if cut >= len(fndstoreHostileID)+1+len(fndstoreHostileOutage) {
				outages = fndstoreHostileOutages()
			}
			if cut >= len(log)-1 {
				hours = fndstoreHostileHours()
			}
			if fndstoreHostileCheck(t, log[:cut], fndstoreHostileLoad(t, dir), id, outages, hours); t.Failed() {
				t.Fatalf("cut after %d bytes", cut)
			}
		}
	})

	t.Run("random bytes between lines change nothing", func(t *testing.T) {
		dir := t.TempDir()
		fndstoreHostileSeeds(t, 200, func(t *testing.T, seed uint64, rnd *rand.Rand) {
			var b strings.Builder
			for _, line := range []string{fndstoreHostileID, fndstoreHostileOutage, fndstoreHostileHour} {
				for range rnd.IntN(200) {
					b.WriteByte(byte(rnd.IntN(256)))
				}
				b.WriteString("\n" + line + "\n")
			}
			fndstoreHostileWrite(t, dir, logName, b.String())
			fndstoreHostileCheck(t, b.String(), fndstoreHostileLoad(t, dir), "MYFINDER", fndstoreHostileOutages(), fndstoreHostileHours())
		})
	})

	t.Run("tidy sorts and leaves no doubles or old ones", func(t *testing.T) {
		fndstoreHostileSeeds(t, 300, func(t *testing.T, seed uint64, rnd *rand.Rand) {
			r := fndstoreHostileRandom(rnd)
			r.tidy(fndstoreHostileNow)
			for i, o := range r.Outages {
				if o.End < oldest || i > 0 && o.Start <= r.Outages[i-1].Start {
					t.Errorf("outage %d is old, double or out of order: %+v", i, r.Outages)
				}
			}
			for i, h := range r.Hours {
				if h.At+3_600_000 < oldest || i > 0 && h.At <= r.Hours[i-1].At {
					t.Errorf("hour %d is old, double or out of order: %+v", i, r.Hours)
				}
			}
		})
	})

	t.Run("tidy keeps the longest of each outage", func(t *testing.T) {
		fndstoreHostileSeeds(t, 300, func(t *testing.T, seed uint64, rnd *rand.Rand) {
			r := fndstoreHostileRandom(rnd)
			longest := map[ms]outage{}
			for _, o := range r.Outages {
				if have, ok := longest[o.Start]; o.End >= oldest && (!ok || o.End > have.End) {
					longest[o.Start] = o
				}
			}
			r.tidy(fndstoreHostileNow)
			got := map[ms]outage{}
			for _, o := range r.Outages {
				got[o.Start] = o
			}
			if !reflect.DeepEqual(got, longest) {
				t.Errorf("got %+v\nwant %+v", got, longest)
			}
		})
	})

	t.Run("tidy adds up the parts of an hour", func(t *testing.T) {
		type sums struct {
			watched                             ms
			rounds, lost, router, provider, vpn int
			steps                               tally
		}
		total := func(hours []hour) (s sums) {
			for _, h := range hours {
				if h.At < oldest-3_600_000 {
					continue
				}
				s.watched += h.Watched
				s.rounds += h.Rounds
				s.lost += h.Lost
				s.router += h.Router
				s.provider += h.Provider
				s.vpn += h.VPN
				for i := range h.Steps {
					for j := range h.Steps[i] {
						s.steps[i][j] += h.Steps[i][j]
					}
				}
			}
			return s
		}
		fndstoreHostileSeeds(t, 300, func(t *testing.T, seed uint64, rnd *rand.Rand) {
			r := fndstoreHostileRandom(rnd)
			want := total(r.Hours)
			r.tidy(fndstoreHostileNow)
			if got := total(r.Hours); got != want {
				t.Errorf("got %+v, want %+v", got, want)
			}
		})
	})

	t.Run("a joined ping lies between those that were measured", func(t *testing.T) {
		fndstoreHostileSeeds(t, 500, func(t *testing.T, seed uint64, rnd *rand.Rand) {
			ping := func() float64 {
				return []float64{0, 1e-9, 1e9, rnd.Float64() * 100}[rnd.IntN(4)]
			}
			a := hour{At: 1, Rounds: 1 + rnd.IntN(1800), RouterPing: ping(), InternetPing: ping(), ProviderPing: ping()}
			b := hour{At: 1, Rounds: 1 + rnd.IntN(1800), RouterPing: ping(), InternetPing: ping(), ProviderPing: ping()}
			got := join(a, b)
			for _, p := range [][3]float64{{a.RouterPing, b.RouterPing, got.RouterPing}, {a.InternetPing, b.InternetPing, got.InternetPing}, {a.ProviderPing, b.ProviderPing, got.ProviderPing}} {
				low, high := min(p[0], p[1]), max(p[0], p[1])
				if low == 0 { // not measured, which mustn't look like a fast ping
					low = high
				}
				if !(p[2] >= low*(1-1e-12) && p[2] <= high*(1+1e-12)) {
					t.Errorf("%v and %v join to %v, from %+v and %+v", p[0], p[1], p[2], a, b)
				}
			}
		})
	})

	t.Run("cleaning up doesn't change what is known", func(t *testing.T) {
		dir := t.TempDir()
		fndstoreHostileSeeds(t, 25, func(t *testing.T, seed uint64, rnd *rand.Rand) {
			r := fndstoreHostileRandom(rnd)
			lines := []string{fndstoreHostileID}
			for _, o := range r.Outages {
				b, _ := json.Marshal(entry{Outage: &o})
				lines = append(lines, string(b))
			}
			for _, h := range r.Hours {
				b, _ := json.Marshal(entry{Hour: &h})
				lines = append(lines, string(b))
			}
			rnd.Shuffle(len(lines), func(i, j int) { lines[i], lines[j] = lines[j], lines[i] })
			fndstoreHostileWrite(t, dir, logName, strings.Join(lines, "\n")+"\n")
			// The hour under way is in now.json, and must be counted once.
			fndstoreHostileWrite(t, dir, nowName, fndstoreHostileHour)
			before := fndstoreHostileLoad(t, dir)
			s := &store{dir: dir, shown: func(string) {}}
			for i := range 2 {
				if err := s.prune(fndstoreHostileNow); err != nil {
					t.Fatal(err)
				}
				if after := fndstoreHostileLoad(t, dir); !reflect.DeepEqual(after, before) {
					t.Errorf("after clean-up %d:\n%+v\nbefore:\n%+v", i+1, after, before)
				}
			}
		})
	})
}

func TestHostileTimes_fndstoreHostile(t *testing.T) {
	r := results{
		Outages: []outage{{Start: math.MinInt64, End: math.MinInt64 + 1}, {Start: 1, End: math.MaxInt64}, {Start: math.MaxInt64, End: math.MaxInt64}},
		Hours:   []hour{{At: math.MaxInt64, Rounds: 1}, {At: math.MinInt64, Rounds: 1}, {At: 0, Rounds: 1}},
	}
	r.tidy(fndstoreHostileNow)
	// The earliest and latest there are must not wrap around.
	var starts []string
	for _, o := range r.Outages {
		starts = append(starts, fmt.Sprint(o.Start))
	}
	if want := []string{"1", "9223372036854775807"}; !slices.Equal(starts, want) {
		t.Errorf("outages start at %v, want %v", starts, want)
	}
	if want := []hour{{At: math.MaxInt64, Rounds: 1}}; !reflect.DeepEqual(r.Hours, want) {
		t.Errorf("hours %+v, want %+v", r.Hours, want)
	}
}
