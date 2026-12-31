package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A computer that starts with a full disk is watched all the same, and what the last run
// left in now.json isn't lost or counted twice once there is room.
func TestStartsOnAFullDisk(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("it has other errors for this")
	}
	for _, name := range []string{"with a log", "before the first log"} {
		t.Run(name, func(t *testing.T) {
			was := settle
			defer func() { settle = was }()
			dir := t.TempDir()
			hourAt := at(time.Now().Truncate(time.Hour))
			first, second := hour{At: hourAt - 3_600_000, Rounds: 30, Watched: 60_000}, hour{At: hourAt, Rounds: 7, Watched: 14_000}
			o := outage{Start: hourAt - 9000, End: hourAt - 4000, Fault: onLine}
			s, unlock, err := openStore(dir, func(string) {})
			if err != nil {
				t.Fatal(err)
			}
			s.now(first, &o)
			unlock()
			if name != "with a log" {
				os.Remove(filepath.Join(dir, logName))
			}
			note, err := os.ReadFile(filepath.Join(dir, nowName))
			if err != nil {
				t.Fatal(err)
			}

			settle = func(f *os.File) error { return &os.PathError{Op: "sync", Path: f.Name(), Err: syscall.ENOSPC} }
			var said []string
			s, unlock, err = openStore(dir, func(l string) { said = append(said, l) })
			if err != nil {
				t.Fatalf("didn't start: %v", err)
			}
			defer unlock()
			s.now(second)
			if len(said) != 1 || !strings.HasPrefix(said[0], "Couldn't save results: ") {
				t.Errorf("said %q, want one complaint", said)
			}
			if b, _ := os.ReadFile(filepath.Join(dir, nowName)); !bytes.Equal(b, note) {
				t.Errorf("the only copy of the last hour became %s", b)
			}

			settle = was
			s.now(second)
			s.now(second)
			r, err := load(dir, time.Now())
			if err != nil || !slices.Equal(r.Hours, []hour{first, second}) || !slices.Equal(r.Outages, []outage{o}) || r.ID == "" {
				t.Errorf("%+v, %v; want both hours and the outage once", r, err)
			}
		})
	}
}

// After a crash of "sudo finder run", the leftover is root's, and can't be written.
func TestReplaceIgnoresALeftover(t *testing.T) {
	dir := t.TempDir()
	path, outside := filepath.Join(dir, "x"), filepath.Join(dir, "outside")
	if err := os.WriteFile(path+".new", []byte("half"), 0o000); err != nil {
		t.Fatal(err)
	}
	if err := replace(path, []byte("one"), 0o600); err != nil {
		t.Errorf("a leftover that can't be written: %v", err)
	}
	if err := os.WriteFile(outside, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, path+".new"); err != nil {
		t.Skip(err)
	}
	if err := replace(path, []byte("two"), 0o600); err != nil {
		t.Error(err)
	}
	if b, _ := os.ReadFile(outside); string(b) != "mine" {
		t.Errorf("wrote through a link: %q", b)
	}
	if b, _ := os.ReadFile(path); string(b) != "two" {
		t.Errorf("got %q", b)
	}
}

// "The address is deleted" must be true after a crash while it was saved, too.
func TestAlertsOffRemovesTheLeftover(t *testing.T) {
	dir := t.TempDir()
	left := filepath.Join(dir, alertName+".new")
	if err := os.WriteFile(left, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := removeAlerts(dir, io.Discard); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(left); err == nil {
		t.Error("the address is still there")
	}
}

// An update that fails, as on a full disk, must leave the older finder running.
func TestUpdateIsReadyBeforeTheOldOneStops(t *testing.T) {
	dir := t.TempDir()
	from, to := filepath.Join(dir, "download"), filepath.Join(dir, "bin", "finder")
	has := func(path, want string) {
		t.Helper()
		if b, err := os.ReadFile(path); err != nil || string(b) != want {
			t.Errorf("%s has %q, %v; want %q", path, b, err, want)
		}
	}
	os.MkdirAll(filepath.Dir(to), 0o755)
	os.WriteFile(to, []byte("old"), 0o755)
	if _, _, err := stage(from, to); err == nil {
		t.Error("no complaint about a download that is gone")
	}
	os.WriteFile(from, []byte("new"), 0o600)
	_, drop, err := stage(from, to)
	if err != nil {
		t.Fatal(err)
	}
	has(to, "old")
	drop()
	put, drop, err := stage(from, to)
	if err != nil {
		t.Fatal(err)
	}
	if err := put(); err != nil {
		t.Fatal(err)
	}
	drop()
	has(to, "new")
	if info, err := os.Stat(to); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0o755 {
		t.Errorf("mode %v, %v", info, err)
	}
	if put, drop, err = stage(to, to); err != nil { // the installed one, with other options
		t.Fatal(err)
	}
	if err := put(); err != nil {
		t.Error(err)
	}
	drop()
	has(to, "new")
	if names, _ := os.ReadDir(filepath.Dir(to)); len(names) != 1 {
		t.Errorf("left behind: %v", names)
	}

	b, err := os.ReadFile("install.go")
	if err != nil {
		t.Skip("needs the source")
	}
	_, body, _ := strings.Cut(string(b), "\nfunc installNow(")
	if ready, stops := strings.Index(body, "stage(self, program)"), strings.Index(body, "end()"); ready < 0 || stops < ready {
		t.Error("installing stops the older finder before the new one is ready")
	}
}

// The page opens files of up to 5 MB, and calls a bigger one no finder's file at all.
func TestExportFitsThePage(t *testing.T) {
	r := results{App: "speedtest-finder", Version: 1, ID: "X", Outages: []outage{}}
	const begin, long = ms(1_798_452_000_000), ms(3_600_000)
	for i := range ms(48) {
		r.Hours = append(r.Hours, hour{At: begin + i*long, Rounds: 1800, Watched: long})
	}
	want, _ := json.Marshal(r)
	if b, from, err := exported(r); err != nil || from != 0 || !bytes.Equal(b, want) {
		t.Errorf("a usual file was changed: from %v, %v", from, err)
	}
	for i := range ms(120_000) {
		start := begin + i*1400
		r.Outages = append(r.Outages, outage{Start: start, End: start + 700, Fault: atHome})
	}
	last := r.Outages[len(r.Outages)-1]
	b, from, err := exported(r)
	if err != nil || len(b) > 5_000_000 || from <= begin {
		t.Fatalf("%d bytes from %v, %v", len(b), from, err)
	}
	var got results
	if err := json.Unmarshal(b, &got); err != nil || got.ID != "X" || got.Hours[0].At != from || got.Outages[len(got.Outages)-1] != last {
		t.Errorf("the latest results aren't all there: %v", err)
	}
}
