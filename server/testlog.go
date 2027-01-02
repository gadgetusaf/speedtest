package main

import (
	"bufio"
	"bytes"
	"cmp"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The test log keeps a record of each test for the site's owner, if they turned
// it on. There is one file per UTC day, with one JSON record per line. The page
// and the privacy policy say so whenever it is on: see brand.go and privacy.go.

const (
	recordVersion  = 1
	logQueue       = 1000 // records waiting for the disk; more are dropped, never waited for
	maxAgent       = 300  // bytes kept of what a browser calls itself
	maxLine        = 64 << 10
	maxRefusedKeys = 10_000    // visitors and reasons per hour; the rest is counted together
	maxMonitorLogs = 1000      // per day, or opening and closing them could push out the tests
	maxMonitorsBy  = 100       // of those by one visitor
	leastShare     = 512 << 10 // of the room, for one visitor on one day
	monitorWorth   = 10 * time.Second
	maxLogDays     = 400
)

// How a test ended.
const (
	endFinished = "finished"
	endNoResult = "no result" // it ran to the end, but the page didn't send what it found
	endCompared = "compared"  // a single download with several, whose speeds stay on the page
	endLongTest = "long test" // one way for a minute; its speeds stay on the page too
	endStopped  = "stopped"
	endFailed   = "failed"
	endLost     = "lost" // the visitor was gone without a word
	endRestart  = "restart"
	endLimit    = "limit" // it went on for too long after a data limit was used up
)

const (
	kindTest    = "test"
	kindRefused = "refused"
	kindMonitor = "monitor"
)

// record is one line of the log.
type record struct {
	V       int       `json:"v"`
	ID      string    `json:"id"` // its own, which the page shows; what lets a browser use a test is never written down
	Kind    string    `json:"kind"`
	Start   time.Time `json:"start"`
	Seconds float64   `json:"seconds"`
	Address string    `json:"address,omitempty"`
	Agent   string    `json:"agent,omitempty"`
	// Tests only.
	End      string  `json:"end,omitempty"`
	Sent     int64   `json:"sent,omitempty"`
	Received int64   `json:"received,omitempty"`
	Sockets  bool    `json:"sockets,omitempty"`
	Crowded  bool    `json:"crowded,omitempty"`
	Result   *result `json:"result,omitempty"`
	// Refusals only: how often in this hour.
	Reason string `json:"reason,omitempty"`
	Count  int64  `json:"count,omitempty"`

	who string // scrambled, to share the room fairly; never written down
}

// visitor is who asks: the key their limits go by, and what the log keeps.
type visitor struct{ key, address, agent string }

type refusedKey struct{ from, reason string }

type testLog struct {
	dir      string
	days     int
	maxBytes int64
	form     string // of addresses: full, short or none

	queue   chan record
	quit    chan struct{}
	done    chan struct{}
	dropped atomic.Int64
	saidAt  atomic.Int64 // when trouble was last reported, in Unix seconds

	files  sync.Mutex       // held while files change; reading needs no lock
	took   map[string]int64 // bytes that each visitor's records took on tookOn; held like the files
	tookOn string
	ahead  time.Time // since when there are days that are still to come; held like the files

	mu           sync.Mutex
	closed       bool
	refused      map[refusedKey]*record
	refusedHour  time.Time
	monitors     map[*record]struct{} // open now
	monitorDay   string
	monitorCount int
	monitorsBy   map[string]int // on monitorDay, by visitor
	roomFrom     string         // the days before it were deleted to make room

	clock clockCheck
	again chan struct{}          // records were deleted, so look for older ones again
	older atomic.Pointer[string] // the last day with fuller addresses than form; empty if none, nil until known
}

var logName = regexp.MustCompile(`^tests-(\d{4}-\d\d-\d\d)\.jsonl$`)

// period is how long records are kept, in words.
func (l *testLog) period() string { return daysText(l.days) }

func daysText(n int) string {
	if n == 1 {
		return "1 day"
	}
	return fmt.Sprintf("%d days", n)
}

func (l *testLog) path(day string) string { return filepath.Join(l.dir, "tests-"+day+".jsonl") }

// openLog starts the log, or says why it can't be kept.
func openLog(dir string, days int, maxBytes int64, form string) (*testLog, error) {
	if days < 1 || days > maxLogDays {
		return nil, fmt.Errorf("-log-days must be from 1 to %d", maxLogDays)
	}
	if maxBytes < 1e6 {
		return nil, errors.New("-log-max-mb must be at least 1")
	}
	if form != "full" && form != "short" && form != "none" {
		return nil, errors.New("-log-addresses must be full, short or none")
	}
	if err := openFolder(dir); err != nil {
		return nil, fmt.Errorf("the test log can't be written: %w", err)
	}
	l := &testLog{
		dir: dir, days: days, maxBytes: maxBytes, form: form,
		queue: make(chan record, logQueue), quit: make(chan struct{}), done: make(chan struct{}),
		refused: map[refusedKey]*record{}, monitors: map[*record]struct{}{},
		refusedHour: time.Now().UTC().Truncate(time.Hour), clock: checkClock(dir, time.Now()), again: make(chan struct{}, 1),
	}
	l.expire(time.Now())
	go l.run()
	if form != "full" {
		go l.watchOlder()
	}
	return l, nil
}

func (l *testLog) run() {
	defer close(l.done)
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case r := <-l.queue:
			l.write(l.waiting(r), time.Now())
		case now := <-tick.C:
			l.flushRefused(now, false)
			l.expire(now)
			l.forget(now)
		case <-l.quit:
			for rs := l.waiting(); len(rs) > 0; rs = l.waiting() {
				l.write(rs, time.Now())
			}
			return
		}
	}
}

// waiting returns these records and those in the queue, up to a queue full.
func (l *testLog) waiting(rs ...record) []record {
	for len(rs) < logQueue {
		select {
		case r := <-l.queue:
			rs = append(rs, r)
		default:
			return rs
		}
	}
	return rs
}

// close writes what is left, but doesn't wait long for a disk that hangs.
func (l *testLog) close(patience time.Duration) {
	if l == nil {
		return
	}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return
	}
	open := l.monitors
	l.monitors = map[*record]struct{}{}
	l.mu.Unlock()
	for m := range open {
		l.addMonitor(*m, time.Now())
	}
	l.flushRefused(time.Now(), true)
	l.mu.Lock()
	l.closed = true
	l.mu.Unlock()
	close(l.quit)
	select {
	case <-l.done:
	case <-time.After(patience):
		log.Print("the last records of the test log couldn't be written in time")
	}
}

// add hands over a record and returns its number, or "" if there was no room for it. It never
// waits, so a slow disk can't hold up a test. The disk may still turn the record down later.
func (l *testLog) add(r record) string {
	r.V, r.ID = recordVersion, rand.Text()
	r.Start = r.Start.UTC().Truncate(time.Millisecond)
	r.Seconds = math.Round(max(0, r.Seconds)*10) / 10
	select {
	case l.queue <- r:
		return r.ID
	default:
		l.lost(1, errors.New("the disk is too slow"))
		return ""
	}
}

// lost counts records that couldn't be kept, and says so now and then.
func (l *testLog) lost(n int, why error) {
	l.dropped.Add(int64(n))
	now, last := time.Now().Unix(), l.saidAt.Load()
	if now-last >= 600 && l.saidAt.CompareAndSwap(last, now) {
		log.Printf("the test log is missing records: %v", why)
	}
}

func (l *testLog) addRefused(v visitor, reason string, now time.Time) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	// By the whole address, a visitor is who the limits go by. In one IPv6 home there are more
	// addresses than the log has room for, so they share a record with the first of them.
	from, who := v.address, ""
	if l.form == "full" && v.key != "" {
		from, who = scramble(v.key), sharer(v.key)
	}
	key := refusedKey{from, reason}
	r := l.refused[key]
	if r == nil && len(l.refused) >= maxRefusedKeys {
		key, v, who = refusedKey{"", reason}, visitor{}, ""
		r = l.refused[key]
	}
	if r == nil {
		r = &record{Kind: kindRefused, Start: now, Address: v.address, Agent: v.agent, Reason: reason, who: who}
		l.refused[key] = r
	}
	r.Count++
	r.Seconds = now.Sub(r.Start).Seconds()
}

// counting returns the matching refusals that aren't in a file yet, the latest first.
func (l *testLog) counting(match func(record) bool) (rs []record) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, r := range l.refused {
		if match(*r) {
			rs = append(rs, *r)
		}
	}
	slices.SortFunc(rs, func(a, b record) int {
		return cmp.Or(b.Start.Compare(a.Start), strings.Compare(a.Address, b.Address), strings.Compare(a.Reason, b.Reason))
	})
	return rs
}

// flushRefused writes the refusals of an hour that is over, or all of them.
func (l *testLog) flushRefused(now time.Time, all bool) {
	hour := now.UTC().Truncate(time.Hour)
	l.mu.Lock()
	if !all && hour.Equal(l.refusedHour) {
		l.mu.Unlock()
		return
	}
	l.refusedHour = hour
	old := l.refused
	l.refused = map[refusedKey]*record{}
	l.mu.Unlock()
	rs := make([]record, 0, len(old))
	for _, r := range old {
		r.V, r.ID = recordVersion, rand.Text()
		r.Start, r.Seconds = r.Start.UTC().Truncate(time.Millisecond), math.Round(r.Seconds)
		rs = append(rs, *r)
	}
	if len(rs) == 0 {
		return
	}
	// Straight to the disk: there can be more than the queue holds.
	written := make(chan struct{})
	go func() { defer close(written); l.write(rs, now) }()
	select {
	case <-written:
	case <-time.After(5 * time.Second):
	}
}

func (l *testLog) monitorOpened(v visitor, now time.Time) *record {
	if l == nil {
		return nil
	}
	m := &record{Kind: kindMonitor, Start: now, Address: v.address, Agent: v.agent, who: sharer(v.key)}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.monitors[m] = struct{}{}
	return m
}

func (l *testLog) monitorClosed(m *record, now time.Time) {
	if l == nil {
		return
	}
	l.mu.Lock()
	_, open := l.monitors[m]
	delete(l.monitors, m)
	l.mu.Unlock()
	if open {
		l.addMonitor(*m, now)
	}
}

func (l *testLog) addMonitor(m record, now time.Time) {
	if now.Sub(m.Start) < monitorWorth {
		return
	}
	m.Seconds = now.Sub(m.Start).Seconds()
	day := now.UTC().Format(time.DateOnly)
	l.mu.Lock()
	if day != l.monitorDay {
		l.monitorDay, l.monitorCount, l.monitorsBy = day, 0, map[string]int{}
	}
	many := l.monitorCount >= maxMonitorLogs || l.monitorsBy[m.who] >= maxMonitorsBy
	if !many {
		l.monitorCount++
		l.monitorsBy[m.who]++
	}
	l.mu.Unlock()
	if many {
		l.lost(1, errors.New("too many drop monitors today"))
		return
	}
	l.add(m)
}

// oldest is the first day that is still kept. A record is deleted at the latest
// when it is as old as the owner promised. Days that made room are gone too, and so
// are the notes on their tests: see sweepData.
func (l *testLog) oldest(now time.Time) string {
	day := now.UTC().AddDate(0, 0, 1-l.days).Format(time.DateOnly)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.roomFrom > now.UTC().Format(time.DateOnly) {
		return day // the clock was wrong then, and must not stop the log now
	}
	return max(day, l.roomFrom)
}

// write adds records to the files of the days they began on.
func (l *testLog) write(rs []record, now time.Time) {
	lines := map[string]*bytes.Buffer{}
	counts := map[string]int{}
	l.files.Lock()
	defer l.files.Unlock()
	for _, r := range rs {
		day := r.Start.Format(time.DateOnly)
		if day < l.oldest(now) {
			continue
		}
		if lines[day] == nil {
			lines[day] = &bytes.Buffer{}
		}
		before := lines[day].Len()
		if err := json.NewEncoder(lines[day]).Encode(r); err != nil {
			l.lost(1, err)
			continue
		}
		if n := lines[day].Len(); r.who != "" && !l.fits(r.who, int64(n-before), now) {
			lines[day].Truncate(before)
			l.lost(1, errors.New("one visitor reached their share of -log-max-mb for today"))
			continue
		}
		counts[day]++
	}
	for day, b := range lines {
		if b.Len() == 0 {
			continue
		}
		// Making room only ever deletes older days.
		size := int64(b.Len())
		if s, err := os.Stat(l.path(day)); err == nil {
			size += s.Size()
		}
		if size > l.maxBytes {
			l.lost(counts[day], errors.New("one day's records reached -log-max-mb"))
			continue
		}
		if err := appendTo(l.path(day), b.Bytes()); err != nil {
			l.lost(counts[day], err)
		}
	}
	l.makeRoom(now)
}

// forget drops who logged how much on a day that is over.
func (l *testLog) forget(now time.Time) {
	day := now.UTC().Format(time.DateOnly)
	l.files.Lock()
	if l.tookOn != day {
		l.took = nil
		l.tookOn = ""
	}
	l.files.Unlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.monitorDay != day {
		l.monitorDay, l.monitorCount, l.monitorsBy = "", 0, nil
	}
}

// sharer is whose share of the log's room a record takes, scrambled. All of an IPv6 /48 is one
// visitor here: one person can have it all, and use a new /64 for each record.
func sharer(key string) string { return scramble(cmp.Or(wideOf(key), key)) }

// fits counts what a visitor's records take today, up to a share. Without it, one visitor could
// fill the log and so push out everybody's older tests. l.files must be held.
func (l *testLog) fits(who string, n int64, now time.Time) bool {
	if day := now.UTC().Format(time.DateOnly); day != l.tookOn {
		l.tookOn, l.took = day, map[string]int64{}
	}
	if l.took[who]+n > max(leastShare, l.maxBytes/200) {
		return false
	}
	l.took[who] += n
	return true
}

func appendTo(path string, b []byte) error {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return err
	}
	return cmp.Or(addAtEnd(f, b), f.Close())
}

type logEnd interface {
	io.ReaderAt
	io.WriteSeeker
	Sync() error
	Truncate(int64) error
}

// addAtEnd adds all of it or nothing.
func addAtEnd(f logEnd, b []byte) error {
	end, err := f.Seek(0, io.SeekEnd)
	if err == nil && end > 0 {
		// A crash may have left half a line.
		var last [1]byte
		if _, err = f.ReadAt(last[:], end-1); err == nil && last[0] != '\n' {
			b = append([]byte{'\n'}, b...)
		}
	}
	if err != nil {
		return err
	}
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	if err != nil {
		f.Truncate(end) // a full disk takes a part, though all of it counts as lost
	}
	return err
}

type logFile struct {
	day  string
	size int64
}

// list returns the log's files, oldest first, as far as they can be found.
func (l *testLog) list() []logFile {
	fs, _ := l.listAll()
	return fs
}

// listAll also says if some may be missing, as a folder that can't be read isn't an empty one.
func (l *testLog) listAll() (fs []logFile, err error) {
	entries, err := os.ReadDir(l.dir)
	for _, e := range entries {
		if m := logName.FindStringSubmatch(e.Name()); m != nil {
			s, bad := e.Info()
			if bad == nil && s.Mode().IsRegular() {
				fs = append(fs, logFile{m[1], s.Size()})
			} else if bad != nil && !errors.Is(bad, os.ErrNotExist) { // that one was just deleted
				err = cmp.Or(err, bad)
			}
		}
	}
	if err != nil {
		l.lost(0, err)
	}
	return fs, err // ReadDir sorts by name
}

// dropCopies deletes what a crash left of a file that was being replaced. It has
// records too, but no day's end would ever delete it. l.files must be held.
func (l *testLog) dropCopies() {
	entries, _ := os.ReadDir(l.dir)
	for _, e := range entries {
		if name, ok := strings.CutSuffix(e.Name(), ".new"); ok && logName.MatchString(name) {
			if err := os.Remove(filepath.Join(l.dir, e.Name())); err != nil {
				log.Printf("a leftover copy of the test log couldn't be deleted: %v", err)
			}
		}
	}
}

// expire deletes the days whose time is over.
func (l *testLog) expire(now time.Time) {
	l.files.Lock()
	defer l.files.Unlock()
	l.dropCopies()
	days := l.list()
	// Days still to come were written by a clock that was wrong. Or it is wrong now, as after
	// starting without a battery, so they get a day.
	latest, future := now.UTC().AddDate(0, 0, 1).Format(time.DateOnly), false
	for _, f := range days {
		future = future || f.day > latest
	}
	if !future {
		l.ahead = time.Time{}
	} else if l.ahead.IsZero() {
		l.ahead = now
	}
	odd := l.clock.odd(now)
	for _, f := range days {
		if odd {
			break
		}
		if f.day < l.oldest(now) || f.day > latest && now.Sub(l.ahead) > 24*time.Hour {
			if err := os.Remove(l.path(f.day)); err != nil {
				log.Printf("a day of the test log couldn't be deleted: %v", err)
			}
		}
	}
	l.makeRoom(now)
}

func (l *testLog) makeRoom(now time.Time) {
	fs := l.list()
	total := int64(0)
	today := now.UTC().Format(time.DateOnly)
	for _, f := range fs {
		if f.day <= today { // the others go anyway
			total += f.size
		}
	}
	for _, f := range fs {
		if total <= l.maxBytes || f.day >= today {
			return
		}
		if os.Remove(l.path(f.day)) == nil {
			total -= f.size
			if day, err := time.Parse(time.DateOnly, f.day); err == nil {
				l.mu.Lock()
				l.roomFrom = day.AddDate(0, 0, 1).Format(time.DateOnly)
				l.mu.Unlock()
			}
			log.Printf("the test log reached -log-max-mb, so %s was deleted", f.day)
		}
	}
}

// read passes on each record of a day, in the order they were written, until
// `each` says to stop. What can't be read is skipped.
func (l *testLog) read(day string, each func(record) bool) error {
	return readLines(l.path(day), func(line []byte) (bool, error) {
		var r record
		if json.Unmarshal(line, &r) != nil || r.ID == "" {
			return true, nil
		}
		if m := r.Result; m != nil && (m.Ping == nil || m.Download == nil || m.Upload == nil) {
			r.Result = nil // not ours: readResult never lets one pass
		}
		return each(r), nil
	})
}

// readLines leaves out lines that are too long to be ours.
func readLines(path string, each func([]byte) (more bool, err error)) error {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil // deleted since
	}
	if err != nil {
		return err
	}
	defer f.Close()
	in := bufio.NewReaderSize(f, maxLine)
	long := false
	for {
		line, err := in.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			long = true
			continue
		}
		if err != nil && err != io.EOF {
			return err
		}
		if !long && len(bytes.TrimSpace(line)) > 0 {
			if more, e := each(line); e != nil || !more {
				return e
			}
		}
		if long = false; err == io.EOF {
			return nil
		}
	}
}

// remove deletes every record that matches, and lines that can't be read, as
// those might match too. Each file is replaced as a whole.
func (l *testLog) remove(match func(record) bool) (int, error) {
	removed := 0
	l.mu.Lock()
	for k, r := range l.refused {
		if match(*r) {
			delete(l.refused, k)
			removed++
		}
	}
	l.mu.Unlock()
	l.files.Lock()
	defer l.files.Unlock()
	defer l.lookAgain()
	fs, missing := l.listAll()
	for _, f := range fs {
		n, err := removeFrom(l.path(f.day), match)
		if removed += n; err != nil {
			return removed, err
		}
	}
	return removed, missing
}

// removeOne deletes one record. Only the file of the day it began on can have it.
func (l *testLog) removeOne(r record) (int, error) {
	l.files.Lock()
	defer l.files.Unlock()
	defer l.lookAgain()
	return removeFrom(l.path(r.Start.UTC().Format(time.DateOnly)), func(x record) bool { return x.ID == r.ID })
}

func removeFrom(path string, match func(record) bool) (removed int, err error) {
	hit := false
	if err := readLines(path, func(line []byte) (bool, error) {
		var r record
		hit = json.Unmarshal(line, &r) != nil || match(r)
		return !hit, nil
	}); err != nil || !hit {
		return 0, err
	}
	f, err := os.OpenFile(path+".new", os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, err
	}
	defer os.Remove(path + ".new") // gone already if all went well
	out := bufio.NewWriter(f)
	err = readLines(path, func(line []byte) (bool, error) {
		var r record
		if json.Unmarshal(line, &r) != nil {
			return true, nil
		}
		if match(r) {
			removed++
			return true, nil
		}
		_, err := out.Write(append(bytes.TrimSpace(line), '\n'))
		return true, err
	})
	err = cmp.Or(err, out.Flush())
	err = cmp.Or(err, f.Sync())
	err = cmp.Or(err, f.Close())
	if err == nil {
		err = moveOver(path)
	}
	if err != nil {
		return 0, err
	}
	return removed, nil
}

// addressForm is what the log keeps of an address.
func addressForm(ip netip.Addr, form string) string {
	if form == "none" {
		return ""
	}
	if !ip.IsValid() {
		return "unknown" // never what a visitor may have written there
	}
	if form == "short" {
		bits := 24
		if ip.Is6() {
			bits = 48
		}
		p, _ := ip.Prefix(bits)
		return p.String()
	}
	return ip.String()
}

// fuller says if an address tells more than the log may keep now.
func fuller(address, form string) bool {
	if form == "full" || address == "" || address == "unknown" {
		return false
	}
	p := readNetwork(address)
	return form == "none" || p.IsValid() && networkOf(address) != p.String()
}

// watchOlder looks for records from before -log-addresses was set to keep less. They aren't
// changed, as that can't be undone and the setting may be a mistake, but the owner and the
// privacy policy must tell of them until the last one is gone. New records are never fuller.
func (l *testLog) watchOlder() {
	last, said := "9", false
	for {
		day, err := l.olderUntil(last)
		if err == nil {
			l.older.Store(&day)
			if last = day; day == "" {
				return
			}
			if !said {
				said = true
				log.Printf("warning: -log-addresses is %s, but records up to %s still have more of visitors' addresses. They stay until their time is over, and the privacy policy says so. The README says how to delete them sooner", l.form, day)
			}
		}
		select {
		case <-l.quit:
			return
		case <-l.again:
		case <-time.After(time.Minute):
		}
	}
}

func (l *testLog) lookAgain() {
	select {
	case l.again <- struct{}{}:
	default:
	}
}

// olderUntil finds the last day, up to this one, that has fuller addresses. It doesn't decode
// the records, as a log can be large: what a visitor sent can't hold this text unescaped.
func (l *testLog) olderUntil(last string) (string, error) {
	days, err := l.between("", last)
	if err != nil {
		return "", err
	}
	for _, day := range days {
		found := false
		if err := readLines(l.path(day), func(line []byte) (bool, error) {
			if _, rest, ok := bytes.Cut(line, []byte(`"address":"`)); ok {
				address, _, _ := bytes.Cut(rest, []byte(`"`))
				found = fuller(string(address), l.form)
			}
			return !found, nil
		}); err != nil {
			return "", err
		}
		if found {
			return day, nil
		}
	}
	return "", nil
}

// olderDay is the last day with fuller addresses than the log keeps now, if that is known.
func (l *testLog) olderDay() string {
	if day := l.older.Load(); day != nil {
		return *day
	}
	return ""
}

// mayHoldOlder is also true while nobody has looked yet.
func (l *testLog) mayHoldOlder() bool {
	return l.form != "full" && (l.older.Load() == nil || l.olderDay() != "")
}

func tidyAgent(s string) string {
	if len(s) > maxAgent {
		s = s[:maxAgent]
	}
	return strings.ToValidUTF8(s, "")
}

// result is what the visitor's browser measured. It can be made up.
type result struct {
	Ping         *latency `json:"ping"`
	Download     *float64 `json:"download"` // Mbps
	Upload       *float64 `json:"upload"`
	DownloadPing *latency `json:"downloadPing"`
	UploadPing   *latency `json:"uploadPing"`
	Shared       bool     `json:"shared,omitempty"` // all on one connection
	Crowded      bool     `json:"crowded,omitempty"`
	// Mbps, a point every half second.
	DownloadCurve []float64 `json:"downloadCurve,omitempty"`
	UploadCurve   []float64 `json:"uploadCurve,omitempty"`
}

type latency struct {
	Median float64 `json:"median"`
	Min    float64 `json:"min"`
	Max    float64 `json:"max"`
	Jitter float64 `json:"jitter"`
	Spikes float64 `json:"spikes"`
	Count  float64 `json:"count"`
	// What it usually lies between. Only newer pages send it, for the idle ping.
	Low  *float64 `json:"low,omitempty"`
	High *float64 `json:"high,omitempty"`
}

const (
	maxResult = 16 << 10
	maxCurve  = 200
	maxMbps   = 1e6
	maxPing   = 1e5
)

// readResult takes nothing on trust. The limits are those of web/record.ts.
func readResult(body io.Reader) (*result, error) {
	in := json.NewDecoder(body)
	in.DisallowUnknownFields()
	var r *result
	if err := in.Decode(&r); err != nil {
		return nil, err
	}
	if _, err := in.Token(); err != io.EOF {
		return nil, errors.New("more than one result")
	}
	if r == nil || r.Ping == nil || r.Download == nil || r.Upload == nil {
		return nil, errors.New("incomplete")
	}
	bad := false
	tidy := func(v *float64, most float64) {
		bad = bad || *v < 0 || *v > most
		*v = math.Round(*v*100) / 100
	}
	tidy(r.Download, maxMbps)
	tidy(r.Upload, maxMbps)
	for _, p := range []*latency{r.Ping, r.DownloadPing, r.UploadPing} {
		if p == nil {
			continue
		}
		for _, v := range []*float64{&p.Median, &p.Min, &p.Max, &p.Jitter, &p.Spikes, &p.Count} {
			tidy(v, maxPing)
		}
		if bad = bad || (p.Low == nil) != (p.High == nil); !bad && p.Low != nil {
			tidy(p.Low, maxPing)
			tidy(p.High, maxPing)
			bad = bad || p.Min > *p.Low || *p.Low > p.Median || p.Median > *p.High || *p.High > p.Max
		}
		bad = bad || p.Count < 1 || p.Spikes > p.Count || p.Min > p.Median || p.Median > p.Max
	}
	for _, c := range [][]float64{r.DownloadCurve, r.UploadCurve} {
		bad = bad || len(c) > maxCurve
		for i := range c {
			tidy(&c[i], maxMbps)
		}
	}
	if bad {
		return nil, errors.New("impossible numbers")
	}
	return r, nil
}

// Doubtful says if a result needs more data than the server saw move. Speeds are
// averages over what came after 2 seconds of warm-up: 8 seconds, or down to 3 if the
// speed settled. The curve has a point every half second. A Mbps for 8 seconds is a million bytes.
func (r record) Doubtful() bool {
	short := func(mbps float64, curve []float64, moved int64) bool {
		seconds := 8.0
		if len(curve) > 0 {
			seconds = min(max(float64(len(curve)-1)/2-2, 3), 8)
		}
		return mbps*1e6*seconds/8 > float64(moved)*1.05+1e5
	}
	return r.Result != nil && (short(*r.Result.Download, r.Result.DownloadCurve, r.Sent) || short(*r.Result.Upload, r.Result.UploadCurve, r.Received))
}

// logState is what the status page says about the log.
type logState struct {
	Size    int64
	Oldest  string
	Days    int
	Dropped int64
}

func (l *testLog) state() logState {
	s := logState{Days: l.days, Dropped: l.dropped.Load()}
	for _, f := range l.list() {
		if s.Oldest == "" {
			s.Oldest = f.day
		}
		s.Size += f.size
	}
	return s
}

// between returns the days of the log in this range, newest first, or an error if some may be missing.
func (l *testLog) between(from, to string) (days []string, err error) {
	fs, err := l.listAll()
	for _, f := range fs {
		if f.day >= from && f.day <= to {
			days = append(days, f.day)
		}
	}
	slices.Reverse(days)
	return days, err
}

// leftOver says if a log that was turned off left something, which nothing deletes.
func leftOver(dir string) bool {
	l := &testLog{dir: dir}
	l.dropCopies()
	named := filepath.Join(dir, namesFile)
	return len(l.list()) > 0 || holdsData(named) || holdsData(named+".damaged")
}
