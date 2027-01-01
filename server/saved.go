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
}

func openSaved[V any](dir, name string) (*saved[V], error) {
	s := &saved[V]{path: filepath.Join(dir, name)}
	os.Remove(s.path + ".new") // what a crash left may hold what was deleted since
	err := readWhole(s.path, &s.all)
	if s.all == nil || errors.Is(err, errDamaged) {
		s.all = map[string]V{}
	}
	if err != nil && !errors.Is(err, errDamaged) {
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
		log.Printf("a change couldn't be saved: %v", err)
		return fmt.Errorf("it couldn't be saved: %w", err)
	}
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
	clockSettles = time.Hour      // so long a clock that looks wrong keeps old things from being deleted
	longBreak    = 48 * time.Hour // the totals are saved once a day at least
)

// clockCheck knows when the folder was last in use before this start. A computer without a battery
// can start years off, and what such a clock deletes is gone for good.
type clockCheck struct{ last, start time.Time }

func checkClock(dir string, now time.Time) clockCheck {
	f, err := os.Stat(filepath.Join(dir, totalsName))
	if err != nil {
		return clockCheck{}
	}
	return clockCheck{f.ModTime(), now}
}

// odd says if the clock looks wrong, so that deleting should wait. A long break looks the same,
// so it only waits for a while: what was promised to be deleted must go.
func (c clockCheck) odd(now time.Time) bool {
	if c.last.IsZero() || now.Sub(c.start) >= clockSettles { // measured without the clock, which may be set meanwhile
		return false
	}
	return now.Before(c.last.Add(-time.Hour)) || now.After(c.last.Add(longBreak))
}

// holdsData says if a file of a feature that is off still has something in it.
func holdsData(path string) bool {
	b, err := os.ReadFile(path)
	b = bytes.TrimSpace(b)
	return err == nil && len(b) > 0 && !bytes.Equal(b, []byte("{}"))
}

// totalsFile lets the counts go on after a restart, and the daily limit hold.
type totalsFile struct {
	Since time.Time `json:"since"` // when counting began
	// The day so far, UTC.
	Day          string `json:"day"`
	BytesToday   int64  `json:"bytesToday"`
	StartedToday int64  `json:"startedToday"`
	// Everything so far.
	Started   int64 `json:"started"`
	Completed int64 `json:"completed"`
	Sent      int64 `json:"sent"`
	Received  int64 `json:"received"`
	Refused   int64 `json:"refused"`
}

const totalsName = "totals.json"

// restore goes on from what was saved. Call it before the first test.
func (g *registry) restore(dir string, now time.Time) error {
	var t totalsFile
	if err := readWhole(filepath.Join(dir, totalsName), &t); err != nil && !errors.Is(err, errDamaged) {
		return err
	}
	for _, n := range []*int64{&t.BytesToday, &t.StartedToday, &t.Started, &t.Completed, &t.Sent, &t.Received, &t.Refused} {
		*n = max(0, *n)
	}
	if t.Since.IsZero() {
		t.Since = now.UTC()
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.before = t
	if t.Day == now.UTC().Format(time.DateOnly) {
		// What moved before counts as moved today, though not since the restart.
		g.day, g.dayStart, g.dayStarted = t.Day, -t.BytesToday, -t.StartedToday
	}
	return nil
}

// allTotals is everything since counting began.
func (g *registry) allTotals(now time.Time) totalsFile {
	t := g.totals(now)
	g.mu.Lock()
	defer g.mu.Unlock()
	all := g.before
	all.Day, all.BytesToday, all.StartedToday = g.day, t.today, t.startedToday
	all.Started += t.started
	all.Completed += t.completed
	all.Sent += t.sent
	all.Received += t.received
	for _, n := range g.refused {
		all.Refused += n
	}
	return all
}

// keepTotals saves the counts whenever they changed, until told to stop.
func (g *registry) keepTotals(dir string, every time.Duration, stop <-chan struct{}) {
	var last totalsFile
	failed := false
	save := func() {
		t := g.allTotals(time.Now())
		if t == last {
			return
		}
		err := writeWhole(filepath.Join(dir, totalsName), t)
		if err == nil {
			last = t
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
			save()
			return
		}
	}
}
