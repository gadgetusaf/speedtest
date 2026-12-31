package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	_ "time/tzdata"
)

// crowdedDisk has room for half of what is written.
type crowdedDisk struct{ *os.File }

func (d crowdedDisk) Write(b []byte) (int, error) {
	n, _ := d.File.Write(b[:len(b)/2])
	return n, errors.New("no space left")
}

func TestLogFullDiskLeavesNoPart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "log")
	const before = "one\nhalf of a li"
	os.WriteFile(path, []byte(before), 0o600)
	f, err := os.OpenFile(path, os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := addAtEnd(crowdedDisk{f}, []byte("two\nthree\n")); err == nil {
		t.Error("a write that failed counts as done")
	}
	f.Close()
	if b, _ := os.ReadFile(path); string(b) != before {
		t.Errorf("a part was kept: %q", b)
	}
	if err := appendTo(path, []byte("two\n")); err != nil {
		t.Error(err)
	}
	if b, _ := os.ReadFile(path); string(b) != before+"\ntwo\n" {
		t.Errorf("once there was room again: %q", b)
	}
}

// A crash while records were being deleted leaves a copy, which must not outlive them.
func TestLogDeletesCopiesOfACrash(t *testing.T) {
	l := newLog(t, "full")
	left, other := l.path("2026-03-10")+".new", filepath.Join(l.dir, "other.new")
	os.WriteFile(left, []byte("{}\n"), 0o600)
	os.WriteFile(other, nil, 0o600)
	l.expire(time.Now())
	if _, err := os.Stat(left); err == nil {
		t.Error("the copy is still there")
	}
	if _, err := os.Stat(other); err != nil {
		t.Error("deleted a file that isn't the log's")
	}
	os.WriteFile(left, []byte("{}\n"), 0o600)
	if leftOver(l.dir) {
		t.Error("only a copy was left, and that goes by itself")
	}
	if _, err := os.Stat(left); err == nil {
		t.Error("the copy stays once the log is off")
	}
}

func TestLogFirstWriteKeepsToTheLimit(t *testing.T) {
	l := newLog(t, "full")
	l.maxBytes = 10
	now := time.Date(2026, 3, 10, 13, 0, 0, 0, time.UTC)
	l.write([]record{at("2026-03-10")}, now)
	if days := l.dayNames(); len(days) != 0 || l.dropped.Load() != 1 {
		t.Errorf("wrote %v, dropped %d", days, l.dropped.Load())
	}
}

// The policy says that a note is deleted with its record.
func TestNotesGoWithDaysThatMadeRoom(t *testing.T) {
	l := newLog(t, "full")
	n, err := openNames(l.dir)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 3, 10, 13, 0, 0, 0, time.UTC)
	l.write([]record{at("2026-03-08"), at("2026-03-09")}, now)
	n.setNote(at("2026-03-08"), "gone")
	n.setNote(at("2026-03-09"), "kept")
	c := Config{Log: l, Names: n}
	if c.sweepData(now); len(n.now()) != 2 {
		t.Errorf("deleted too soon: %v", n.now())
	}
	l.maxBytes = l.list()[0].size * 5 / 2
	l.write([]record{at("2026-03-10")}, now)
	if c.sweepData(now); n.note("id-2026-03-08") != "" || n.note("id-2026-03-09") != "kept" {
		t.Errorf("left %v", n.now())
	}
	// A clock that was ahead for a while must not stop the log once it is right.
	earlier := now.AddDate(0, 0, -3)
	if got, want := l.oldest(earlier), earlier.AddDate(0, 0, 1-l.days).Format(time.DateOnly); got != want {
		t.Errorf("keeps from %s, want %s", got, want)
	}
}

func TestAdminSurvivesAnOddResult(t *testing.T) {
	o := newOwner(t)
	line := `{"v":1,"id":"odd","kind":"test","start":"` + today(0) + `T00:00:00Z","end":"finished","result":{"download":5}}` + "\n"
	if err := os.WriteFile(o.l.path(today(0)), []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/tests", "/tests/odd", "/tests.csv", "/trends"} {
		if w := o.ask("GET", path, ""); w.Code != 200 {
			t.Errorf("%s: %d", path, w.Code)
		}
	}
}

// Every request looks at the block list, so a slow disk must not hold that up.
func TestSavedReadsDuringAChange(t *testing.T) {
	s, err := openSaved[label](t.TempDir(), "x.json")
	if err != nil {
		t.Fatal(err)
	}
	changing, goOn, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		s.change(func(m map[string]label) error {
			close(changing)
			<-goOn
			m["a"] = label{Text: "t"}
			return nil
		})
	}()
	<-changing
	read := make(chan int, 1)
	go func() { read <- len(s.now()) }()
	select {
	case n := <-read:
		if n != 0 {
			t.Error("a change counts before it is on the disk")
		}
	case <-time.After(5 * time.Second):
		t.Error("reading waits for the change")
	}
	close(goOn)
	<-done
	if len(s.now()) != 1 {
		t.Error("the change is lost")
	}
}

func TestSavedDeletesTheCopyOfACrash(t *testing.T) {
	dir := t.TempDir()
	left := filepath.Join(dir, linksFile+".new")
	os.WriteFile(left, []byte(`{"aaaaaaaa":{"re`), 0o600)
	if _, err := openLinks(dir, 10); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(left); err == nil {
		t.Error("the copy is still there")
	}
}

// Thirty days with a change of the clocks in them have an hour less.
func TestLinksKeepTheirTimeWhenClocksChange(t *testing.T) {
	zone, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	l, err := openLinks(t.TempDir(), 30)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, zone)
	code, _, until, err := l.add(packed, now)
	if err != nil {
		t.Fatal(err)
	}
	if l.sweep(now); !l.now()[code].Until.Equal(until) {
		t.Errorf("promised until %v, kept until %v", until, l.now()[code].Until)
	}
}

func TestDamagedLinksExpireToo(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, linksFile), []byte(`{"aaaaaaaa":{"re`), 0o600)
	l, err := openLinks(dir, 10)
	if err != nil {
		t.Fatal(err)
	}
	damaged := filepath.Join(dir, linksFile+".damaged")
	now := time.Now()
	for _, tc := range []struct {
		days int
		kept bool
	}{{0, true}, {9, true}, {11, false}} {
		written := now.AddDate(0, 0, -tc.days)
		if err := os.Chtimes(damaged, written, written); err != nil {
			t.Fatal(err)
		}
		l.sweep(now)
		if _, err := os.Stat(damaged); (err == nil) != tc.kept {
			t.Errorf("after %d days: %v", tc.days, err)
		}
	}
	if left, _ := filepath.Glob(filepath.Join(dir, "*")); strings.Contains(strings.Join(left, " "), linksFile) {
		t.Errorf("left %v", left)
	}
}
