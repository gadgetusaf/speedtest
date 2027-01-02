package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"maps"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// What the server remembers besides the test log: small JSON files in one folder,
// each written whole, so that a crash leaves either the old or the new one.

// openFolder makes the folder if needed, and makes sure it can be written.
func openFolder(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".try-*")
	if err != nil {
		return err
	}
	return cmp.Or(f.Close(), os.Remove(f.Name()))
}

func writeWhole(path string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return writeBytes(path, append(b, '\n'))
}

func writeBytes(path string, b []byte) error {
	f, err := os.OpenFile(path+".new", os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	err = cmp.Or(err, f.Sync())
	err = cmp.Or(err, f.Close())
	if err == nil {
		err = moveOver(path)
	}
	if err != nil {
		os.Remove(path + ".new")
	}
	return err
}

// moveOver puts the new file in the old one's place, also for a power cut that comes next.
func moveOver(path string) error {
	err := os.Rename(path+".new", path)
	if d, e := os.Open(filepath.Dir(path)); err == nil && e == nil {
		d.Sync() // Windows can't, and the file is there anyway
		d.Close()
	}
	return err
}

// readWhole leaves v alone if there is no such file. One that can't be read is
// set aside, as a site that is down helps nobody.
func readWhole(path string, v any) error {
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if errors.Is(err, fs.ErrPermission) {
		return fmt.Errorf("%w. All files there must belong to the user that runs the server, in Docker 65532. The README says how to put a copy back", err)
	}
	if err != nil {
		return err
	}
	if err := json.Unmarshal(b, v); err != nil {
		log.Printf("warning: %s is damaged, so the server goes on without what was in it. The file is now called %[1]s.damaged: %v", path, err)
		return cmp.Or(os.Rename(path, path+".damaged"), errDamaged)
	}
	return nil
}

var errDamaged = errors.New("damaged")

// saved is a map that is always the same on the disk.
type saved[V any] struct {
	path string
	disk sync.Mutex // held while the file is written; reading never waits for that
	mu   sync.RWMutex
	all  map[string]V // replaced as a whole, never changed

	aside  bool // the file was damaged at this start, and set aside
	broken bool // it was said that the file can't be written; guarded by disk
}

func openSaved[V any](dir, name string) (*saved[V], error) {
	s := &saved[V]{path: filepath.Join(dir, name)}
	os.Remove(s.path + ".new") // what a crash left may hold what was deleted since
	err := readWhole(s.path, &s.all)
	s.aside = errors.Is(err, errDamaged)
	if s.all == nil || s.aside {
		s.all = map[string]V{}
	}
	if err != nil && !s.aside {
		return nil, err
	}
	return s, nil
}

func (s *saved[V]) now() map[string]V {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.all
}

// change works on a copy, which only counts once it is on the disk.
func (s *saved[V]) change(edit func(map[string]V) error) error {
	s.disk.Lock()
	defer s.disk.Unlock()
	next := maps.Clone(s.now())
	if err := edit(next); err != nil {
		return err
	}
	if err := writeWhole(s.path, next); err != nil {
		if !s.broken { // what is over is tried again each minute
			log.Printf("a change couldn't be saved: %v", err)
		}
		s.broken = true
		return fmt.Errorf("it couldn't be saved: %w", err)
	}
	s.broken = false
	s.mu.Lock()
	defer s.mu.Unlock()
	s.all = next
	return nil
}

// drop deletes those that are over, and leaves the disk alone if there are none.
func (s *saved[V]) drop(over func(string, V) bool) {
	any := false
	for k, v := range s.now() {
		any = any || over(k, v)
	}
	if any {
		s.change(func(m map[string]V) error { maps.DeleteFunc(m, over); return nil })
	}
}

// dropDamaged deletes a file that was set aside, once all in it is over. It was last written
// before that, so then it counts from there.
func (s *saved[V]) dropDamaged(now time.Time, days int) {
	damaged := s.path + ".damaged"
	if f, err := os.Stat(damaged); err == nil && !now.UTC().Before(f.ModTime().UTC().AddDate(0, 0, days)) {
		os.Remove(damaged)
	}
}

const (
	clockSettles = time.Hour      // so long the server runs with a clock that looks wrong before it deletes old things
	longBreak    = 48 * time.Hour // the totals are saved once a day at least
)

// clockCheck knows when the folder was last in use before this start. A computer without a battery
// can start years off, and what such a clock deletes is gone for good.
type clockCheck struct {
	last, start time.Time
	waited      time.Duration // how long earlier starts ran with a clock that looked wrong
}

// checkClock reads when that was from the totals. Until the clock is believed, they keep the time
// from before, or a second start would find nothing odd. Call it before they are saved again.
func checkClock(dir string, now time.Time) clockCheck {
	path := filepath.Join(dir, totalsName)
	f, err := os.Stat(path)
	if err != nil {
		return clockCheck{}
	}
	c := clockCheck{last: f.ModTime(), start: now} // all there is from before the totals had the time
	var t totalsFile
	if b, err := os.ReadFile(path); err == nil && json.Unmarshal(b, &t) == nil && !t.LastUsed.IsZero() {
		c.last = t.LastUsed
		if c.odd(now) { // or the clock is right again, and another time it is wrong counts anew
			c.waited = time.Duration(min(max(0, t.Waited), int64(clockSettles/time.Second))) * time.Second
		}
	}
	return c
}

// ran is how long the server ran since the clock began to look wrong. It is measured without the
// clock, which may be set meanwhile.
func (c clockCheck) ran(now time.Time) time.Duration { return c.waited + max(0, now.Sub(c.start)) }

// odd says if the clock looks wrong, so that deleting should wait. A long break looks the same,
// so it only waits for a while: what was promised to be deleted must go. Restarts don't begin
// that while anew, or many of them would put it off forever.
func (c clockCheck) odd(now time.Time) bool {
	if c.last.IsZero() || c.ran(now) >= clockSettles {
		return false
	}
	return now.Before(c.last.Add(-time.Hour)) || now.After(c.last.Add(longBreak))
}

// holdsData says if a file of a feature that is off still has something in it, or may have, as it
// can't be read.
func holdsData(path string) bool {
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrPermission) {
		return true
	}
	b = bytes.TrimSpace(b)
	return err == nil && len(b) > 0 && !bytes.Equal(b, []byte("{}"))
}

// totalsFile lets the counts go on after a restart, and the daily limit hold.
type totalsFile struct {
	Since time.Time `json:"since"` // when counting began
	dayCount
	// The day that was counted before a start with another one. If the clock was wrong then, that
	// day goes on once it is right.
	Other dayCount `json:"otherDay,omitzero"`
	// For clockCheck. Older files have neither.
	LastUsed time.Time `json:"lastUsed,omitzero"` // by a clock that didn't look wrong
	Waited   int64     `json:"waited,omitempty"`  // seconds that the server ran since then with one that did
	// Everything so far.
	Started   int64 `json:"started"`
	Completed int64 `json:"completed"`
	Sent      int64 `json:"sent"`
	Received  int64 `json:"received"`
	Refused   int64 `json:"refused"`
}

// dayCount is a day so far, UTC.
type dayCount struct {
	Day          string `json:"day"`
	BytesToday   int64  `json:"bytesToday"`
	StartedToday int64  `json:"startedToday"`
}

const totalsName = "totals.json"

// restore goes on from what was saved. Call it before the first test.
func (g *registry) restore(dir string, now time.Time) error {
	clock := checkClock(dir, now)
	var t totalsFile
	if err := readWhole(filepath.Join(dir, totalsName), &t); err != nil && !errors.Is(err, errDamaged) {
		return err
	}
	for _, n := range []*int64{&t.BytesToday, &t.StartedToday, &t.Other.BytesToday, &t.Other.StartedToday, &t.Started, &t.Completed, &t.Sent, &t.Received, &t.Refused} {
		*n = max(0, *n)
	}
	if t.Since.IsZero() {
		t.Since = now.UTC()
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.before, g.clock = t, clock
	g.other = t.Other
	switch today := now.UTC().Format(time.DateOnly); today {
	case t.Day:
		g.goOn(t.dayCount)
	case t.Other.Day:
		g.goOn(t.Other)
		g.other = dayCount{}
	default:
		// A day that was counted with a clock that looked wrong isn't the one to keep.
		if t.Waited == 0 || t.Other.Day == "" {
			g.other = t.dayCount
		}
	}
	return nil
}

// goOn continues a day: what moved before counts as moved today, though not since the restart.
func (g *registry) goOn(d dayCount) {
	g.day, g.dayStart, g.dayStarted = d.Day, -d.BytesToday, -d.StartedToday
}

// allTotals is everything since counting began.
func (g *registry) allTotals(now time.Time) totalsFile {
	t := g.totals(now)
	g.mu.Lock()
	defer g.mu.Unlock()
	all := g.before
	all.dayCount = dayCount{g.day, t.today, t.startedToday}
	all.Other = g.other
	if g.other.Day != "" { // if the clock is set back to it, all of this moved on that day
		all.Other.BytesToday += t.sent + t.received + g.extra.Load()
		all.Other.StartedToday += t.started
	}
	all.LastUsed, all.Waited = now.UTC(), 0
	if g.clock.odd(now) {
		all.LastUsed, all.Waited = g.clock.last.UTC(), int64(g.clock.ran(now)/time.Second)
	}
	all.Started += t.started
	all.Completed += t.completed
	all.Sent += t.sent
	all.Received += t.received
	for _, n := range g.refused {
		all.Refused += n
	}
	return all
}

// keepTotals saves the counts whenever they changed, and once more when told to stop.
func (g *registry) keepTotals(dir string, every time.Duration, stop <-chan struct{}) {
	var last totalsFile
	failed := false
	save := func() {
		t := g.allTotals(time.Now())
		changed := t
		changed.LastUsed, changed.Waited = time.Time{}, t.Waited/60 // these alone are worth a write a minute at most
		if changed == last {
			return
		}
		err := writeWhole(filepath.Join(dir, totalsName), t)
		if err == nil {
			last = changed
		} else if !failed {
			log.Printf("the totals couldn't be saved, so a restart would lose them: %v", err)
		}
		failed = err != nil
	}
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
			save()
		case <-stop:
			last = totalsFile{} // the time of this is news too
			save()
			return
		}
	}
}
