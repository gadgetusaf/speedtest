package main

import (
	"bytes"
	"cmp"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"time"
)

const (
	keepFor    = 90 * 24 * time.Hour
	pruneEvery = 24 * time.Hour
	pruneFirst = time.Hour // after the start, as a clock may be years ahead until the network has set it
)

// store keeps the results in one folder: a log that is only added to, which is
// easy on SD cards, and a small file with the hour and outage under way.
type store struct {
	dir string
	// Speed tests end while the watcher goes on, and both save what they find.
	mu sync.Mutex
	// shown is where to print what happens.
	shown  func(string)
	pruned time.Time
	broken bool // saving failed, and that has been said
	// unsaved holds lines that the log couldn't take, to try again.
	unsaved []byte
	part    string // names the hour in now.json, so that it is counted once
	open    bool   // now.json holds an outage that is still going on
}

const (
	logName = "results.jsonl"
	nowName = "now.json"
)

// entry is one line of the log, with one of these set.
type entry struct {
	ID     string  `json:"id,omitempty"`
	Outage *outage `json:"outage,omitempty"`
	Hour   *hour   `json:"hour,omitempty"`
	// Part comes with an hour that was in now.json too, which may still be there.
	Part string `json:"part,omitempty"`
	// Test is a speed test. Finders from before skip it.
	Test *speedTest `json:"test,omitempty"`
}

// note is what now.json holds. Older finders saved one outage.
type note struct {
	Outage  *outage   `json:"outage,omitempty"`
	Outages []*outage `json:"outages,omitempty"`
	Hour    *hour     `json:"hour,omitempty"`
	Part    string    `json:"part,omitempty"`
}

// results is everything known, oldest first. It is also the export format.
type results struct {
	App     string `json:"app"`
	Version int    `json:"version"`
	// ID stays the same, so that a newer export replaces an older one.
	ID      string   `json:"id"`
	Made    ms       `json:"made"`
	Outages []outage `json:"outages"`
	Hours   []hour   `json:"hours"`
	// Tests is left out if there are none, as in files from before.
	Tests []speedTest `json:"tests,omitempty"`

	part string // of the hour that came from now.json
}

func defaultDir() (string, error) {
	if dir := os.Getenv("FINDER_DIR"); dir != "" { // the Docker image sets it
		return dir, nil
	}
	if runtime.GOOS == "linux" && os.Geteuid() == 0 {
		return "/var/lib/speedtest-finder", nil // where the installed one keeps them
	}
	if dir := systemDir(); dir != "" {
		return dir, nil
	}
	base, err := os.UserConfigDir()
	return filepath.Join(base, "speedtest-finder"), err
}

// howToRun says what starts a finder that uses what was just saved.
func howToRun() string {
	if runtime.GOOS == "linux" && os.Geteuid() != 0 && os.Getenv("FINDER_DIR") == "" {
		return "use \"finder run\", or \"sudo finder install\", which takes your results and settings along."
	}
	return "use \"finder install\" or \"finder run\"."
}

// patient tries again for a moment on Windows, which refuses to open or replace a
// file while a finder and a report are both using it.
func patient(use func() error) (err error) {
	for range 20 {
		if err = use(); err == nil || runtime.GOOS != "windows" || errors.Is(err, fs.ErrNotExist) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	return err
}

func read(path string) (b []byte, err error) {
	err = patient(func() (err error) { b, err = os.ReadFile(path); return err })
	return b, err
}

// load reads the log. A line cut short by a power cut is skipped.
func load(dir string, now time.Time) (results, error) {
	r, _, err := gather(dir, now)
	return r, err
}

// gather is load, and also returns what only now.json has.
func gather(dir string, now time.Time) (r results, rest []entry, err error) {
	r = results{App: "speedtest-finder", Version: 1, Made: at(now), Outages: []outage{}, Hours: []hour{}}
	// This comes first: an hour that moves to the log meanwhile is then seen twice, which
	// its part tells, and not missed.
	going, noteErr := read(filepath.Join(dir, nowName))
	b, err := read(filepath.Join(dir, logName))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return r, nil, err
	}
	add := func(e entry) {
		if e.ID != "" {
			r.ID = e.ID
		}
		if o := e.Outage; o != nil && o.Start > 0 && o.End >= o.Start {
			r.Outages = append(r.Outages, *o)
		}
		if h := e.Hour; h != nil && h.At > 0 && h.Rounds > 0 {
			r.Hours = append(r.Hours, *h)
		}
		if t := e.Test; t != nil && t.good() {
			r.Tests = append(r.Tests, *t)
		}
	}
	parts := map[string]bool{}
	for line := range bytes.Lines(b) {
		var e entry
		if json.Unmarshal(line, &e) == nil {
			add(e)
			parts[e.Part] = e.Part != ""
		}
	}
	// What was going on when it was last saved. It may be in the log by now.
	var last note
	if noteErr == nil && json.Unmarshal(going, &last) == nil {
		for _, o := range append(last.Outages, last.Outage) {
			if o != nil {
				rest = append(rest, entry{Outage: o})
			}
		}
		if r.part = last.Part; !parts[last.Part] && last.Hour != nil {
			rest = append(rest, entry{Hour: last.Hour, Part: last.Part})
		}
		for _, e := range rest {
			add(e)
		}
	}
	r.tidy(now)
	return r, rest, nil
}

// tidy sorts, drops what is old and joins parts of the same hour.
func (r *results) tidy(now time.Time) {
	oldest := at(now.Add(-keepFor))
	// One that was still going on may be here twice. Name lookups or the site can fail at
	// the same moment as something else.
	type key struct {
		start ms
		what  fault
	}
	byStart := map[key]outage{}
	for _, o := range r.Outages {
		k := key{o.Start, o.Fault.check()}
		if have, ok := byStart[k]; o.End >= oldest && (!ok || o.End > have.End) {
			byStart[k] = o
		}
	}
	r.Outages = slices.SortedFunc(maps.Values(byStart), func(a, b outage) int {
		return cmp.Or(cmp.Compare(a.Start, b.Start), cmp.Compare(a.Fault.check(), b.Fault.check()))
	})
	hours := map[ms]hour{}
	for _, h := range r.Hours {
		if h.At < oldest-ms(time.Hour.Milliseconds()) {
			continue
		}
		if a, ok := hours[h.At]; ok {
			h = join(a, h)
		}
		hours[h.At] = h
	}
	r.Hours = slices.SortedFunc(maps.Values(hours), func(a, b hour) int { return cmp.Compare(a.At, b.At) })
	tests := map[ms]speedTest{}
	for _, t := range r.Tests {
		if t.At >= oldest {
			tests[t.At] = t
		}
	}
	r.Tests = slices.SortedFunc(maps.Values(tests), func(a, b speedTest) int { return cmp.Compare(a.At, b.At) })
	if r.Outages == nil {
		r.Outages = []outage{}
	}
	if r.Hours == nil {
		r.Hours = []hour{}
	}
}

func join(a, b hour) hour {
	mean := func(x, y float64) float64 {
		if x == 0 || y == 0 {
			return x + y
		}
		return (x*float64(a.Rounds) + y*float64(b.Rounds)) / float64(a.Rounds+b.Rounds)
	}
	steps := a.Steps
	for i := range steps {
		for j := range steps[i] {
			steps[i][j] += b.Steps[i][j]
		}
	}
	return hour{
		At: a.At, Watched: a.Watched + b.Watched, Rounds: a.Rounds + b.Rounds, Lost: a.Lost + b.Lost,
		Router: a.Router + b.Router, Provider: a.Provider + b.Provider, VPN: a.VPN + b.VPN, OnlySix: a.OnlySix + b.OnlySix, Six: a.Six + b.Six,
		RouterPing: mean(a.RouterPing, b.RouterPing), InternetPing: mean(a.InternetPing, b.InternetPing),
		ProviderPing: mean(a.ProviderPing, b.ProviderPing), Steps: steps, Names: joinNames(a.Names, b.Names), Use: a.Use.add(b.Use),
	}
}

// openStore prepares the folder. Only one finder may use it at a time.
func openStore(dir string, shown func(string)) (*store, func(), error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, nil, err
	}
	unlock, err := lock(filepath.Join(dir, "lock"))
	// The installer takes the lock for a moment, to see if anyone has it.
	// Windows also says "access denied" for files that are only busy.
	theirs := func() bool { return errors.Is(err, fs.ErrPermission) && runtime.GOOS != "windows" }
	for try := 1; try < 5 && err != nil && !theirs(); try++ {
		time.Sleep(50 * time.Millisecond)
		unlock, err = lock(filepath.Join(dir, "lock"))
	}
	if theirs() {
		return nil, nil, fmt.Errorf("%s belongs to someone else, perhaps after running with sudo: %w", dir, err)
	}
	if noRoom(err) || readOnly(err) {
		return nil, nil, fmt.Errorf("couldn't lock %s: %w", dir, err)
	}
	if err != nil {
		return nil, nil, fmt.Errorf("is another finder already running? Couldn't lock %s: %w", dir, err)
	}
	s := &store{dir: dir, shown: shown, pruned: time.Now().Add(pruneFirst - pruneEvery)}
	// Nothing is dropped for its age yet: once a wrong clock has dated a new result, all the others
	// look old. Reports leave old ones out anyway.
	all, err := load(dir, time.UnixMilli(0))
	if err == nil {
		err = s.rewrite(all)
	}
	if noRoom(err) { // it must still watch, as there may be room again later
		err = s.postpone(time.Now(), err)
	}
	if err != nil {
		unlock()
		return nil, nil, err
	}
	return s, unlock, nil
}

// newest is when the last of the results was; 0 if there are none.
func (r *results) newest() (t ms) {
	for _, o := range r.Outages {
		t = max(t, o.End)
	}
	for _, h := range r.Hours {
		t = max(t, h.At)
	}
	for _, x := range r.Tests {
		t = max(t, x.At)
	}
	return
}

// prune rewrites the log without old results.
func (s *store) prune(now time.Time) error {
	r, err := load(s.dir, now)
	if err == nil && r.newest() == 0 {
		// All of it is old. The computer may have been off for that long, but its clock may also
		// have started years ahead. Until there are new results, what is on the disk stays.
		if all, _ := load(s.dir, time.UnixMilli(0)); all.newest() > 0 {
			r, err = load(s.dir, time.UnixMilli(int64(all.newest())))
		}
	}
	if err != nil {
		return err
	}
	if err := s.rewrite(r); err != nil {
		return err
	}
	s.pruned = now
	return nil
}

// rewrite makes these the whole log, without joined or damaged lines.
func (s *store) rewrite(r results) error {
	if r.ID == "" {
		r.ID = rand.Text()
	}
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.Encode(entry{ID: r.ID, Part: r.part})
	for i := range r.Outages {
		enc.Encode(entry{Outage: &r.Outages[i]})
	}
	for i := range r.Hours {
		enc.Encode(entry{Hour: &r.Hours[i]})
	}
	for i := range r.Tests {
		enc.Encode(entry{Test: &r.Tests[i]})
	}
	// After "sudo finder run", the installed finder must still be able to read it.
	if err := savePrivately(s.dir, logName, b.Bytes()); err != nil {
		return err
	}
	if err := os.Remove(filepath.Join(s.dir, nowName)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// postpone lets a finder start on a full disk. What only now.json has goes to the log as soon
// as there is room, and before now.json is replaced.
func (s *store) postpone(now time.Time, why error) error {
	r, rest, err := gather(s.dir, now)
	if err != nil {
		return err
	}
	if r.ID == "" {
		rest = append([]entry{{ID: rand.Text()}}, rest...)
	}
	for _, e := range rest {
		b, err := json.Marshal(e)
		if err != nil {
			return err
		}
		s.unsaved = append(append(s.unsaved, b...), '\n')
	}
	s.check(why)
	return nil
}

// replace never leaves a half-written file behind.
func replace(path string, b []byte, mode os.FileMode) error {
	// A crash can leave one behind, and after "sudo finder run" it may be root's. A new file
	// also gets the right mode, and isn't written through a link.
	if info, err := os.Lstat(path + ".new"); err == nil && !info.IsDir() {
		os.Remove(path + ".new")
	}
	f, err := os.OpenFile(path+".new", os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	if err == nil {
		err = settle(f)
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err == nil {
		err = patient(func() error { return os.Rename(path+".new", path) })
	}
	if err != nil {
		os.Remove(path + ".new")
	}
	return err
}

func (s *store) append(e entry) {
	if e.Hour != nil {
		e.Part, s.part = s.part, ""
	}
	b, err := json.Marshal(e)
	if err == nil {
		s.unsaved = append(append(s.unsaved, b...), '\n')
		err = s.flush()
	}
	s.check(err)
}

// settle waits until a file is on the disk itself. Tests replace it.
var settle = (*os.File).Sync

// flush adds the unsaved lines to the log: all of them, or none if there is no room.
func (s *store) flush() error {
	path := filepath.Join(s.dir, logName)
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if errors.Is(err, fs.ErrNotExist) {
		if err = savePrivately(s.dir, logName, nil); err == nil { // a new one is for the folder's owner too
			f, err = os.OpenFile(path, os.O_RDWR, 0)
		}
	}
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	b, size := s.unsaved, info.Size()
	last := []byte{'\n'}
	if size > 0 {
		f.ReadAt(last, size-1)
	}
	if last[0] != '\n' { // a power cut left half a line
		b = append([]byte{'\n'}, b...)
	}
	_, err = f.WriteAt(b, size)
	if err == nil {
		err = settle(f) // now.json may be removed next, which a power cut mustn't keep without this
	}
	if err != nil {
		f.Truncate(size)
		return err
	}
	s.unsaved = nil
	return f.Close()
}

// check complains once, and goes on: the disk may have room again later.
func (s *store) check(err error) {
	if err != nil && !s.broken {
		s.say("Couldn't save results: %v", err)
	}
	s.broken = err != nil
}

func (s *store) outage(o outage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.append(entry{Outage: &o})
	s.open = false
	s.say("Outage over after %s. %s", lasted(o.End-o.Start), explain(o.Fault, o.VPN))
}

func (s *store) speed(t speedTest) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.append(entry{Test: &t})
}

func (s *store) hour(h hour) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.append(entry{Hour: &h})
	if s.broken {
		return // now.json has the only copy
	}
	if !s.open {
		if err := os.Remove(filepath.Join(s.dir, nowName)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			s.check(err)
		}
	}
	if now := time.Now(); now.Sub(s.pruned) > pruneEvery {
		s.check(s.prune(now))
	}
}

func (s *store) now(h hour, open ...*outage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.unsaved) > 0 {
		if err := s.flush(); err != nil {
			s.check(err)
			return // now.json may have the only copy of the last hour
		}
	}
	open = slices.DeleteFunc(open, func(o *outage) bool { return o == nil })
	s.part, s.open = cmp.Or(s.part, rand.Text()), len(open) > 0
	b, err := json.Marshal(note{Outages: open, Hour: &h, Part: s.part})
	if err == nil {
		err = savePrivately(s.dir, nowName, b)
	}
	s.check(err)
}

func (s *store) say(format string, args ...any) { s.shown(fmt.Sprintf(format, args...)) }
