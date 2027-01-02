package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// fndstoreSequenceBox is a results folder on a made-up clock that starts at an hour.
type fndstoreSequenceBox struct {
	*testing.T
	dir  string
	base ms // the hour in which the test starts
	said []string
}

func fndstoreSequenceIn(t *testing.T, test func(b *fndstoreSequenceBox)) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "finder")
	synctest.Test(t, func(t *testing.T) {
		test(&fndstoreSequenceBox{T: t, dir: dir, base: at(time.Now().Truncate(time.Hour))})
	})
}

func (b *fndstoreSequenceBox) path(name string) string { return filepath.Join(b.dir, name) }

// open starts a finder, which lets go of the folder at the end of the test.
func (b *fndstoreSequenceBox) open() (*store, func()) {
	b.Helper()
	s, unlock, err := openStore(b.dir, func(l string) { b.said = append(b.said, l) })
	if err != nil {
		b.Fatalf("openStore: %v", err)
	}
	unlock = sync.OnceFunc(unlock)
	b.Cleanup(unlock)
	return s, unlock
}

func (b *fndstoreSequenceBox) write(name, text string) {
	b.Helper()
	if err := os.MkdirAll(b.dir, 0o700); err != nil {
		b.Fatal(err)
	}
	if err := os.WriteFile(b.path(name), []byte(text), 0o600); err != nil {
		b.Fatal(err)
	}
}

func (b *fndstoreSequenceBox) read(name string) string {
	b.Helper()
	text, err := os.ReadFile(b.path(name))
	if err != nil {
		b.Fatal(err)
	}
	return string(text)
}

func (b *fndstoreSequenceBox) must(err error) {
	b.Helper()
	if err != nil {
		b.Fatal(err)
	}
}

func (b *fndstoreSequenceBox) gone(name string) {
	b.Helper()
	if _, err := os.Lstat(b.path(name)); !os.IsNotExist(err) {
		b.Errorf("%s is still there (%v)", name, err)
	}
}

// block puts a folder where a file should be, so that saving fails, whoever runs this.
func (b *fndstoreSequenceBox) block(name string) (unblock func()) {
	b.Helper()
	b.must(os.MkdirAll(filepath.Join(b.path(name), "full"), 0o700))
	return func() { b.Helper(); b.must(os.RemoveAll(b.path(name))) }
}

// cantRemove is what the system says about a file in the folder that is in the way.
func (b *fndstoreSequenceBox) cantRemove(name string) error {
	b.Helper()
	root, err := os.OpenRoot(b.dir)
	b.must(err)
	defer root.Close()
	err = root.Remove(name)
	if err == nil {
		b.Fatalf("%s could be removed", name)
	}
	return err
}

func (b *fndstoreSequenceBox) results() results {
	b.Helper()
	r, err := load(b.dir, time.Now())
	if err != nil {
		b.Fatalf("load: %v", err)
	}
	return r
}

func (b *fndstoreSequenceBox) wantOutages(want ...outage) {
	b.Helper()
	if got := b.results().Outages; len(got) != len(want) || len(want) > 0 && !reflect.DeepEqual(got, want) {
		b.Errorf("outages:\n got %+v\nwant %+v", got, want)
	}
}

func (b *fndstoreSequenceBox) wantHours(want ...hour) {
	b.Helper()
	if got := b.results().Hours; len(got) != len(want) || len(want) > 0 && !reflect.DeepEqual(got, want) {
		b.Errorf("hours:\n got %+v\nwant %+v", got, want)
	}
}

func (b *fndstoreSequenceBox) wantSaid(want ...string) {
	b.Helper()
	if len(b.said) != len(want) || len(want) > 0 && !reflect.DeepEqual(b.said, want) {
		b.Errorf("said:\n got %q\nwant %q", b.said, want)
	}
}

func fndstoreSequenceLine(e entry) string {
	b, err := json.Marshal(e)
	if err != nil {
		panic(err)
	}
	return string(b) + "\n"
}

func fndstoreSequenceNow(h *hour, o *outage) string {
	return strings.TrimSuffix(fndstoreSequenceLine(entry{Outage: o, Hour: h}), "\n")
}

// What a crash or power cut can leave behind, and what the next start makes of it.
func TestSequenceAfterACrashfndstore(t *testing.T) {
	type left struct {
		name    string
		files   func(base ms) map[string]string
		outages func(base ms) []outage
		hours   func(base ms) []hour
	}
	id := fndstoreSequenceLine(entry{ID: "KEEP"})
	one := func(base ms) outage { return outage{Start: base + 1000, End: base + 9000, Fault: onLine} }
	h := func(base ms) hour { return hour{At: base, Watched: 60_000, Rounds: 30, InternetPing: 12} }
	for _, c := range []left{
		{"the first minute, before the log had anything", func(b ms) map[string]string {
			o, h := one(b), h(b)
			return map[string]string{logName: id, nowName: fndstoreSequenceNow(&h, &o)}
		}, func(b ms) []outage { return []outage{one(b)} }, func(b ms) []hour { return []hour{h(b)} }},
		{"halfway through rewriting the log", func(b ms) map[string]string {
			o, h := one(b), h(b)
			return map[string]string{
				logName: id + fndstoreSequenceLine(entry{Outage: &o}) + fndstoreSequenceLine(entry{Hour: &h}),
				// Longer than the new log will be: none of it may show through.
				logName + ".new": strings.Repeat(fndstoreSequenceLine(entry{ID: "WRONG"}), 200) + `{"outa`,
			}
		}, func(b ms) []outage { return []outage{one(b)} }, func(b ms) []hour { return []hour{h(b)} }},
		{"halfway through noting the hour under way", func(b ms) map[string]string {
			o, h := one(b), h(b)
			return map[string]string{logName: id + fndstoreSequenceLine(entry{Outage: &o}), nowName: fndstoreSequenceNow(&h, nil)[:40]}
		}, func(b ms) []outage { return []outage{one(b)} }, func(ms) []hour { return nil }},
		{"after an outage ended, before the next note", func(b ms) map[string]string {
			early, o := one(b), one(b)
			early.End, early.Fault = b+3000, unclear // the first checks weren't sure yet
			h := h(b)
			return map[string]string{logName: id + fndstoreSequenceLine(entry{Outage: &o}), nowName: fndstoreSequenceNow(&h, &early)}
		}, func(b ms) []outage { return []outage{one(b)} }, func(b ms) []hour { return []hour{h(b)} }},
		{"twice in one outage", func(b ms) map[string]string {
			early, o := one(b), one(b)
			early.End, early.Fault = b+3000, unclear
			h := h(b)
			return map[string]string{logName: id + fndstoreSequenceLine(entry{Outage: &early}), nowName: fndstoreSequenceNow(&h, &o)}
		}, func(b ms) []outage { return []outage{one(b)} }, func(b ms) []hour { return []hour{h(b)} }},
		{"a torn line, with good ones after it", func(b ms) map[string]string {
			o, h := one(b), h(b)
			return map[string]string{logName: id + `{"hour":{"at":17` + "\n" + fndstoreSequenceLine(entry{Outage: &o}) + fndstoreSequenceLine(entry{Hour: &h})}
		}, func(b ms) []outage { return []outage{one(b)} }, func(b ms) []hour { return []hour{h(b)} }},
		{"zeros where the last line should be", func(b ms) map[string]string {
			o := one(b)
			return map[string]string{logName: id + fndstoreSequenceLine(entry{Outage: &o}) + strings.Repeat("\x00", 4096)}
		}, func(b ms) []outage { return []outage{one(b)} }, func(ms) []hour { return nil }},
		{"an outage that ends before it starts, as the clock was set back", func(b ms) map[string]string {
			o, wrong := one(b), outage{Start: b + 5000, End: b + 4000, Fault: atHome}
			return map[string]string{logName: id + fndstoreSequenceLine(entry{Outage: &wrong}) + fndstoreSequenceLine(entry{Outage: &o})}
		}, func(b ms) []outage { return []outage{one(b)} }, func(ms) []hour { return nil }},
	} {
		t.Run(c.name, func(t *testing.T) {
			fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
				for name, text := range c.files(b.base) {
					b.write(name, text)
				}
				_, unlock := b.open()
				b.gone(nowName)
				b.gone(logName + ".new")
				b.wantOutages(c.outages(b.base)...)
				b.wantHours(c.hours(b.base)...)
				if id := b.results().ID; id != "KEEP" {
					b.Errorf("the id became %q", id)
				}
				for i, l := range strings.Split(strings.TrimSuffix(b.read(logName), "\n"), "\n") {
					if !json.Valid([]byte(l)) {
						b.Errorf("line %d is still damaged: %.60q", i+1, l)
					}
				}
				// Starting once more changes nothing.
				before := b.read(logName)
				unlock()
				b.open()
				if after := b.read(logName); after != before {
					b.Errorf("the next start changed the log:\n%s\nto\n%s", before, after)
				}
			})
		})
	}
}

func TestSequenceLostIDIsReplacedOncefndstore(t *testing.T) {
	fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
		o := outage{Start: b.base, End: b.base + 1, Fault: beyond}
		// Random ids have no 0, so a new one can't contain this by chance.
		b.write(logName, `{"id":"H0L`+"\n"+fndstoreSequenceLine(entry{Outage: &o}))
		_, unlock := b.open()
		id := b.results().ID
		if len(id) < 20 || strings.Contains(id, "H0L") {
			b.Errorf("the new id is %q", id)
		}
		unlock()
		b.open()
		if again := b.results().ID; again != id {
			b.Errorf("the id went from %q to %q", id, again)
		}
		b.wantOutages(o)
	})
}

func TestSequenceLockfndstore(t *testing.T) {
	quiet := func(string) {}
	t.Run("a second finder is refused and changes nothing", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			s.now(hour{At: b.base, Rounds: 5}, nil)
			log, now := b.read(logName), b.read(nowName)
			// Being refused must not free the folder for a third one either.
			for i := range 2 {
				s2, unlock, err := openStore(b.dir, quiet)
				want := "is another finder already running? Couldn't lock " + b.dir + ": "
				if err == nil || !strings.HasPrefix(err.Error(), want) {
					b.Fatalf("try %d: got %v, want %q...", i+1, err, want)
				}
				if s2 != nil || unlock != nil {
					b.Errorf("try %d: got a store along with the error", i+1)
				}
			}
			if b.read(logName) != log || b.read(nowName) != now {
				b.Error("the refused finder changed the files of the running one")
			}
		})
	})
	t.Run("many at once", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			var won atomic.Int32
			var wg sync.WaitGroup
			ready := make(chan struct{})
			for range 8 {
				wg.Go(func() {
					<-ready
					if _, unlock, err := openStore(b.dir, quiet); err == nil {
						won.Add(1)
						b.Cleanup(unlock)
					}
				})
			}
			close(ready)
			wg.Wait()
			if won.Load() != 1 {
				b.Errorf("%d of 8 finders got the folder, want 1", won.Load())
			}
		})
	})
	t.Run("a failed start lets go", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			unblock := b.block(logName)
			if s, _, err := openStore(b.dir, quiet); err == nil || s != nil || strings.Contains(err.Error(), "another finder") {
				b.Fatalf("got store %v and error %v, want only that the log can't be read", s, err)
			}
			unblock()
			b.open()
		})
	})
	t.Run("a file where the folder should be", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			b.must(os.WriteFile(b.dir, []byte("mine"), 0o600))
			if s, unlock, err := openStore(b.dir, quiet); err == nil || s != nil || unlock != nil {
				b.Errorf("got store %v and error %v", s, err)
			}
			if got, _ := os.ReadFile(b.dir); string(got) != "mine" {
				b.Errorf("the file now has %q", got)
			}
		})
	})
}

// A start that can't rewrite the log must leave everything for the next one.
func TestSequenceFailedStartKeepsResultsfndstore(t *testing.T) {
	for _, blocked := range []string{logName + ".new", nowName + "/full"} {
		t.Run(blocked, func(t *testing.T) {
			fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
				o, h := outage{Start: b.base, End: b.base + 5000, Fault: onLine}, hour{At: b.base, Rounds: 7, Watched: 14_000}
				b.write(logName, fndstoreSequenceLine(entry{ID: "KEEP"})+fndstoreSequenceLine(entry{Outage: &o}))
				if blocked == logName+".new" {
					b.write(nowName, fndstoreSequenceNow(&h, nil))
				} else { // the note can't be read or removed; the log can
					b.write(logName, b.read(logName)+fndstoreSequenceLine(entry{Hour: &h}))
				}
				unblock := b.block(strings.TrimSuffix(blocked, "/full"))
				if s, _, err := openStore(b.dir, func(string) {}); err == nil || s != nil {
					b.Fatalf("got store %v and error %v", s, err)
				}
				unblock()
				b.open()
				b.wantOutages(o)
				b.wantHours(h)
				if id := b.results().ID; id != "KEEP" {
					b.Errorf("the id became %q", id)
				}
			})
		})
	}
}

func TestSequenceDailyPrunefndstore(t *testing.T) {
	// Two parts of an hour are two lines until the log is rewritten.
	parts := func(b *fndstoreSequenceBox) int { return strings.Count(b.read(logName), `{"hour":`) }
	for _, c := range []struct {
		name string
		wait time.Duration
		want int
	}{
		// The first time comes an hour after the start, and after that it is once a day.
		{"not after exactly an hour", time.Hour, 3},
		{"a moment later", time.Hour + time.Millisecond, 2},
	} {
		t.Run(c.name, func(t *testing.T) {
			fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
				s, _ := b.open()
				s.hour(hour{At: b.base, Rounds: 1})
				s.hour(hour{At: b.base, Rounds: 2})
				time.Sleep(c.wait)
				s.hour(hour{At: b.base + 86_400_000, Rounds: 4})
				if got := parts(b); got != c.want {
					b.Errorf("%d lines with hours, want %d", got, c.want)
				}
				b.wantHours(hour{At: b.base, Rounds: 3}, hour{At: b.base + 86_400_000, Rounds: 4})
			})
		})
	}
	t.Run("once a day, not each hour after the first day", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			time.Sleep(25 * time.Hour)
			s.hour(hour{At: b.base, Rounds: 1})
			time.Sleep(time.Hour)
			s.hour(hour{At: b.base, Rounds: 1})
			if got := parts(b); got != 2 {
				b.Errorf("%d lines with hours, want 2: the log was rewritten again within the day", got)
			}
		})
	})
	t.Run("drops what became old while running", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			first, later := outage{Start: b.base, End: b.base + 1000, Fault: atHome}, outage{Start: b.base + 5*86_400_000, End: b.base + 5*86_400_000 + 1000, Fault: beyond}
			s.outage(first)
			s.outage(later)
			time.Sleep(91 * 24 * time.Hour)
			s.hour(hour{At: at(time.Now()), Rounds: 1})
			log := b.read(logName)
			if strings.Contains(log, `"fault":"home"`) || !strings.Contains(log, `"fault":"beyond"`) {
				b.Errorf("after 91 days the log should have only the later outage:\n%s", log)
			}
		})
	})
	t.Run("fails, then is tried again the next hour", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			unblock := b.block(logName + ".new")
			cause := b.cantRemove(logName + ".new")
			time.Sleep(25 * time.Hour)
			s.hour(hour{At: b.base, Rounds: 1})
			b.wantSaid("Couldn't save results: " + cause.Error())
			b.wantHours(hour{At: b.base, Rounds: 1})
			unblock()
			time.Sleep(time.Hour)
			s.hour(hour{At: b.base, Rounds: 2})
			if got := parts(b); got != 1 {
				b.Errorf("%d lines with hours, want 1: the log wasn't rewritten", got)
			}
			b.wantHours(hour{At: b.base, Rounds: 3})
		})
	})
}

func TestSequenceClockfndstore(t *testing.T) {
	t.Run("starts at 1970, as on a Raspberry Pi", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			o, h := outage{Start: b.base, End: b.base + 1000, Fault: onLine}, hour{At: b.base, Rounds: 9}
			b.write(logName, fndstoreSequenceLine(entry{ID: "KEEP"})+fndstoreSequenceLine(entry{Outage: &o})+fndstoreSequenceLine(entry{Hour: &h}))
			s := &store{dir: b.dir, shown: func(string) {}}
			b.must(s.prune(time.Unix(30, 0)))
			b.wantOutages(o)
			b.wantHours(h)
		})
	})
	t.Run("the hour that daylight saving repeats", func(t *testing.T) {
		// 1:30 comes twice on this night, an hour apart.
		summer, winter := time.FixedZone("EDT", -4*3600), time.FixedZone("EST", -5*3600)
		a := at(time.Date(2026, 11, 1, 1, 0, 0, 0, summer))
		z := at(time.Date(2026, 11, 1, 1, 0, 0, 0, winter))
		r := results{Hours: []hour{{At: z, Rounds: 20}, {At: a, Rounds: 10}, {At: z, Rounds: 1}}}
		r.tidy(time.Date(2026, 11, 2, 0, 0, 0, 0, winter))
		if want := []hour{{At: a, Rounds: 10}, {At: z, Rounds: 21}}; !reflect.DeepEqual(r.Hours, want) {
			t.Errorf("got %+v, want %+v", r.Hours, want)
		}
	})
	t.Run("an outage reaching into the 90 days", func(t *testing.T) {
		limit := at(noon.Add(-90 * 24 * time.Hour))
		in := outage{Start: limit - 3_600_000, End: limit, Fault: onLine}
		out := outage{Start: limit - 7_200_000, End: limit - 1, Fault: onLine}
		r := results{Outages: []outage{in, out}}
		r.tidy(noon)
		if want := []outage{in}; !reflect.DeepEqual(r.Outages, want) {
			t.Errorf("got %+v, want %+v", r.Outages, want)
		}
	})
	t.Run("an hour partly in the 90 days", func(t *testing.T) {
		now := noon.Add(30 * time.Minute)
		first := at(noon.Add(-90 * 24 * time.Hour)) // half of it is within
		r := results{Hours: []hour{{At: first, Rounds: 5}, {At: first - 3_600_000, Rounds: 6}}}
		r.tidy(now)
		if want := []hour{{At: first, Rounds: 5}}; !reflect.DeepEqual(r.Hours, want) {
			t.Errorf("got %+v, want %+v", r.Hours, want)
		}
	})
}

// An hour interrupted by sleep or restarts is saved in parts.
func TestSequencePartsOfAnHourfndstore(t *testing.T) {
	t.Run("three restarts", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			for _, h := range []hour{
				{Watched: 20_000, Rounds: 10, Lost: 1, Router: 10, Provider: 9, VPN: 0, RouterPing: 2, InternetPing: 10, ProviderPing: 6},
				{Watched: 60_000, Rounds: 30, Lost: 2, Router: 20, Provider: 8, VPN: 4, RouterPing: 6, InternetPing: 30, ProviderPing: 10},
				{Watched: 80_000, Rounds: 40, Lost: 4, Router: 30, Provider: 7, VPN: 5, RouterPing: 9, InternetPing: 45, ProviderPing: 21},
			} {
				h.At = b.base
				s, unlock := b.open()
				s.hour(h)
				unlock()
			}
			// Pings are weighted by rounds: (2*10+6*30)/40 = 5, then (5*40+9*40)/80 = 7.
			b.wantHours(hour{At: b.base, Watched: 160_000, Rounds: 80, Lost: 7, Router: 60, Provider: 24, VPN: 9, RouterPing: 7, InternetPing: 35, ProviderPing: 15})
		})
	})
	t.Run("a part without any ping back", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			s.hour(hour{At: b.base, Rounds: 10, InternetPing: 20, RouterPing: 0})
			s.hour(hour{At: b.base, Rounds: 90, InternetPing: 0, RouterPing: 3})
			b.wantHours(hour{At: b.base, Rounds: 100, InternetPing: 20, RouterPing: 3})
		})
	})
	t.Run("steps add up in their own places", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			s.hour(hour{At: b.base, Rounds: 1, Steps: tally{{1, 2, 3}, {4, 5, 6}, {7, 8, 9}}})
			s.hour(hour{At: b.base, Rounds: 1, Steps: tally{{10, 20, 30}, {40, 50, 60}, {70, 80, 90}}})
			b.wantHours(hour{At: b.base, Rounds: 2, Steps: tally{{11, 22, 33}, {44, 55, 66}, {77, 88, 99}}})
		})
	})
	t.Run("written out of order", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			// The clock was set back twice.
			var hours []hour
			var outages []outage
			for i := range ms(3) {
				hours = append(hours, hour{At: b.base + i*3_600_000, Rounds: int(i) + 1})
				outages = append(outages, outage{Start: b.base + i*3_600_000, End: b.base + i*3_600_000 + 1000, Fault: atHome})
			}
			for _, i := range []int{2, 0, 1} {
				s.hour(hours[i])
				s.outage(outages[i])
			}
			b.wantHours(hours...)
			b.wantOutages(outages...)
		})
	})
}

func TestSequenceNotesfndstore(t *testing.T) {
	t.Run("only the latest counts", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			o := outage{Start: b.base, End: b.base + 60_000, Fault: siteDown, Offline: true, VPN: true}
			s.now(hour{At: b.base, Rounds: 30, Watched: 60_000, InternetPing: 12.34, RouterPing: 1.23}, &o)
			s.now(hour{At: b.base, Rounds: 31}, nil) // shorter: nothing of the first may stay
			b.wantHours(hour{At: b.base, Rounds: 31})
			b.wantOutages()
			b.gone(nowName + ".new")
		})
	})
	t.Run("the finished hour replaces its note", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			s.now(hour{At: b.base, Rounds: 1700}, nil)
			s.hour(hour{At: b.base, Rounds: 1800})
			b.gone(nowName)
			b.wantHours(hour{At: b.base, Rounds: 1800})
			b.wantSaid()
		})
	})
	t.Run("an hour that never had a note", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			s.hour(hour{At: b.base, Rounds: 3})
			b.wantSaid()
		})
	})
	t.Run("a failed note keeps the one before", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			s.now(hour{At: b.base, Rounds: 30}, nil)
			b.block(nowName + ".new")
			cause := b.cantRemove(nowName + ".new")
			s.now(hour{At: b.base, Rounds: 60}, nil)
			b.wantSaid("Couldn't save results: " + cause.Error())
			b.wantHours(hour{At: b.base, Rounds: 30})
		})
	})
	t.Run("a note that can't be removed", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			b.block(nowName)
			s.hour(hour{At: b.base, Rounds: 8})
			if len(b.said) != 1 || !strings.HasPrefix(b.said[0], "Couldn't save results: ") || !strings.Contains(b.said[0], nowName) {
				b.Errorf("said %q, want one complaint about %s", b.said, nowName)
			}
			b.wantHours(hour{At: b.base, Rounds: 8})
		})
	})
}

func TestSequenceSavingFailsfndstore(t *testing.T) {
	t.Run("complains once each time it breaks", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			o := outage{Start: b.base, End: b.base + 5000, Fault: lookups}
			over := "Outage over after 5 s. The internet works, but looking up website names (DNS) doesn't."
			var complaint string
			broken := func() {
				b.must(os.Rename(b.path(logName), b.path("aside")))
				unblock := b.block(logName)
				_, cause := os.OpenFile(b.path(logName), os.O_WRONLY, 0)
				complaint = "Couldn't save results: " + cause.Error()
				s.outage(o)
				s.outage(o)
				s.outage(o)
				unblock()
				b.must(os.Rename(b.path("aside"), b.path(logName)))
			}
			broken()
			s.outage(o) // works again
			broken()
			b.wantSaid(complaint, over, over, over, over, complaint, over, over, over)
			b.wantOutages(o)
		})
	})
	t.Run("the folder disappears and comes back", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("Windows doesn't let go of a folder with an open file")
		}
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, unlock := b.open()
			b.must(os.Rename(b.dir, b.dir+"-unplugged"))
			s.now(hour{At: b.base, Rounds: 1}, nil)
			if len(b.said) != 1 || !strings.HasPrefix(b.said[0], "Couldn't save results: ") {
				b.Errorf("said %q, want one complaint", b.said)
			}
			b.must(os.Mkdir(b.dir, 0o700)) // empty, without a log
			o := outage{Start: b.base, End: b.base + 5000, Fault: beyond}
			s.outage(o)
			b.wantOutages(o)
			unlock()
			b.open()
			b.wantOutages(o)
			if b.results().ID == "" {
				b.Error("the new log has no id")
			}
		})
	})
}

// "finder report" and "finder export" read while the finder goes on writing.
func TestSequenceReadingWhileWritingfndstore(t *testing.T) {
	fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
		s, _ := b.open()
		id := b.results().ID
		var saved atomic.Int64
		var wg sync.WaitGroup
		done := make(chan struct{})
		for range 2 {
			wg.Go(func() {
				for {
					atLeast := saved.Load()
					r, err := load(b.dir, time.Now())
					if err != nil || r.ID != id || int64(len(r.Outages)) < atLeast {
						b.Errorf("read %d outages with id %q and error %v, want at least %d with id %q", len(r.Outages), r.ID, err, atLeast, id)
						return
					}
					select {
					case <-done:
						return
					default:
						time.Sleep(time.Millisecond) // the clock is made up: this lets all three go on together
					}
				}
			})
		}
		for i := range ms(40) {
			time.Sleep(time.Millisecond)
			s.append(entry{Outage: &outage{Start: b.base + i, End: b.base + i, Fault: atHome}})
			saved.Add(1)
			if i%4 == 0 {
				if err := s.prune(time.Now()); err != nil {
					b.Errorf("prune %d: %v", i, err)
				}
			}
		}
		close(done)
		wg.Wait()
		b.wantSaid()
	})
}

// The watcher and the store together, on a made-up connection.
func TestSequenceWatchingfndstore(t *testing.T) {
	start := func(b *fndstoreSequenceBox, cuts ...cut) (stop func()) {
		s, unlock := b.open()
		ctx, cancel := context.WithCancel(b.Context())
		done := make(chan struct{})
		w := newWatcher(&fakeNet{start: time.Now(), cuts: cuts}, s, false)
		go func() { defer close(done); w.run(ctx) }()
		return func() {
			cancel()
			<-done
			unlock()
			time.Sleep(2 * slowWait) // lookups under way finish by themselves
		}
	}
	t.Run("stopped during an outage", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			stop := start(b, cut{"line", 5 * time.Minute, time.Hour})
			time.Sleep(15 * time.Minute)
			stop()
			b.gone(nowName)
			r := b.results()
			if len(r.Outages) != 1 || r.Outages[0].Fault != onLine {
				b.Fatalf("outages: %+v, want one on the line", r.Outages)
			}
			if long := (r.Outages[0].End - r.Outages[0].Start).dur(); long < 10*time.Minute-5*time.Second || long > 10*time.Minute+5*time.Second {
				b.Errorf("it lasted %v, want about 10 min", long)
			}
			if last := b.said[len(b.said)-1]; !strings.HasPrefix(last, "Outage over after ") {
				b.Errorf("the last words are %q", last)
			}
		})
	})
	t.Run("power cut during an outage", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			stop := start(b, cut{"line", 5 * time.Minute, time.Hour})
			time.Sleep(15*time.Minute + 500*time.Millisecond)
			synctest.Wait()
			// What is on the disk at this moment is all that the next start has.
			disk := map[string]string{logName: b.read(logName), nowName: b.read(nowName)}
			stop()
			for name, text := range disk {
				b.write(name, text)
			}
			b.open()
			r := b.results()
			if len(r.Outages) != 1 || r.Outages[0].Fault != onLine {
				b.Fatalf("outages: %+v, want one on the line", r.Outages)
			}
			if long := (r.Outages[0].End - r.Outages[0].Start).dur(); long < 9*time.Minute-10*time.Second || long > 10*time.Minute+5*time.Second {
				b.Errorf("%v of 10 min was kept, want all but the last minute", long)
			}
			if len(r.Hours) != 1 || r.Hours[0].Watched < 14*60_000-10_000 || r.Hours[0].Watched > 15*60_000+1000 {
				b.Errorf("hours: %+v, want one, watched for 14 to 15 min", r.Hours)
			}
		})
	})
	t.Run("stopped and started within the hour", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			for range 3 {
				stop := start(b)
				time.Sleep(10 * time.Minute)
				stop()
				time.Sleep(5 * time.Minute)
			}
			r := b.results()
			if len(r.Hours) != 1 || r.Hours[0].At != b.base {
				b.Fatalf("hours: %+v, want only the first", r.Hours)
			}
			if got := r.Hours[0].Watched.dur(); got < 30*time.Minute-10*time.Second || got > 30*time.Minute {
				b.Errorf("watched for %v, want about 30 min without the breaks", got)
			}
			b.wantOutages()
		})
	})
}

func TestSequenceKnownBugsfndstore(t *testing.T) {
	t.Run("an hour that couldn't be saved keeps its note", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, unlock := b.open()
			s.now(hour{At: b.base, Rounds: 1790}, nil)
			b.must(os.Rename(b.path(logName), b.path("aside")))
			unblock := b.block(logName)
			s.hour(hour{At: b.base, Rounds: 1800})
			unblock()
			b.must(os.Rename(b.path("aside"), b.path(logName)))
			unlock()
			b.open()
			if h := b.results().Hours; len(h) != 1 || h[0].Rounds < 1790 {
				b.Errorf("hours: %+v, want the noted one with 1790 rounds", h)
			}
		})
	})
	t.Run("saving goes on after a line was cut short", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, _ := b.open()
			b.write(logName, b.read(logName)+`{"outage":{"start":17`) // what a full disk leaves
			s.broken = true
			o := outage{Start: b.base, End: b.base + 5000, Fault: onLine}
			s.outage(o) // there is room again
			b.wantOutages(o)
		})
	})
	t.Run("a power cut just after the hour, during an outage", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, unlock := b.open()
			o := outage{Start: b.base, End: b.base + 50*60_000, Fault: onLine}
			s.now(hour{At: b.base, Rounds: 3000}, &o)
			s.hour(hour{At: b.base, Rounds: 3010})
			unlock()
			b.open()
			b.wantOutages(o)
		})
	})
	t.Run("a power cut between saving the hour and removing its note", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			s, unlock := b.open()
			h := hour{At: b.base, Rounds: 1800, Watched: 3_600_000}
			s.now(h, nil)
			note := b.read(nowName)
			s.hour(h)
			unlock()
			b.write(nowName, note)
			b.open()
			b.wantHours(h)
		})
	})
	t.Run("a long damaged line", func(t *testing.T) {
		fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
			o := outage{Start: b.base, End: b.base + 5000, Fault: onLine}
			b.write(logName, fndstoreSequenceLine(entry{ID: "KEEP"})+strings.Repeat("\x00", 64<<10)+"\n"+fndstoreSequenceLine(entry{Outage: &o}))
			b.open()
			b.wantOutages(o)
		})
	})
	t.Run("an export that fails cleans up", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "results")
		if err := os.Mkdir(target, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := replace(target, []byte("{}"), 0o600); err == nil {
			t.Error("replaced a folder")
		}
		files, err := os.ReadDir(dir)
		if err != nil || len(files) != 1 {
			t.Errorf("left %v (%v), want only the folder", fmt.Sprint(files), err)
		}
	})
}
