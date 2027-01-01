package main

import (
	"encoding/xml"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
)

func TestTaskKeepsOptionsWhole(t *testing.T) {
	args := []string{`C:\ProgramData\speedtest-finder`, "run", `-site=https://example.com/?a=1&b=%20$(Arg0)"x"%PATH%`, "-tests=4"}
	b := task(`C:\Program Files\R&D\finder.exe`, args)
	// The tool reads UTF-16; Go only reads the rest.
	var got struct {
		Command   string `xml:"Actions>Exec>Command"`
		Arguments string `xml:"Actions>Exec>Arguments"`
		User      string `xml:"Principals>Principal>UserId"`
	}
	_, rest, _ := strings.Cut(string(b), "\n")
	if err := xml.Unmarshal([]byte(rest), &got); err != nil {
		t.Fatal(err)
	}
	if got.Command != `"C:\Program Files\R&D\finder.exe"` || got.User != localService || strings.ContainsAny(got.Arguments, "%$") {
		t.Errorf("%+v", got)
	}
	command, option, _ := strings.Cut(got.Arguments, " ")
	if all, err := unwrapped([]string{option}); command != "service" || err != nil || !slices.Equal(all, args) {
		t.Errorf("%s: %q, %v", command, all, err)
	}
	for _, bad := range [][]string{nil, {"x"}, {"5b5d"}, {"00", "00"}} {
		if _, err := unwrapped(bad); err == nil {
			t.Errorf("%q: no complaint", bad)
		}
	}
}

func TestMovesResults(t *testing.T) {
	t.Setenv("AppData", t.TempDir())
	from, to := filepath.Join(os.Getenv("AppData"), service), t.TempDir()
	if err := takeOver(to); err != nil { // no folder yet
		t.Fatal(err)
	}
	os.Mkdir(from, 0o700)
	read := func(dir, name string) string {
		b, _ := os.ReadFile(filepath.Join(dir, name))
		return string(b)
	}
	write := func(dir, name, text string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := takeOver(to); err != nil {
		t.Fatal(err)
	}
	write(from, logName, "old")
	write(from, alertName, "secret")
	write(from, "mine.txt", "stays")
	if err := takeOver(to); err != nil {
		t.Fatal(err)
	}
	if read(to, logName) != "old" || read(to, alertName) != "secret" || read(from, logName)+read(from, alertName) != "" || read(from, "mine.txt") != "stays" {
		t.Error("not moved, or too much")
	}
	write(from, logName, "another")
	write(from, pairName, "key") // the results there don't keep this out
	if err := takeOver(to); err != nil || read(to, logName) != "old" || read(from, logName) != "another" || read(to, pairName) != "key" {
		t.Errorf("replaced results, or lost a pairing: %v", err)
	}
}

func TestClosesTheFolderOff(t *testing.T) {
	if !elevated() {
		t.Skip("needs admin rights")
	}
	dir := filepath.Join(t.TempDir(), "results")
	for range 2 { // the second time it is there, with a file
		if err := closeOff(dir); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "x"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestResultsOfAnAdministrator(t *testing.T) {
	t.Setenv("FINDER_DIR", "")
	t.Setenv("ProgramData", t.TempDir())
	t.Setenv("ProgramFiles", t.TempDir())
	t.Setenv("AppData", t.TempDir())
	own := filepath.Join(os.Getenv("AppData"), service)
	shared := filepath.Join(os.Getenv("ProgramData"), service)
	if dir, err := defaultDir(); dir != own || err != nil {
		t.Errorf("before: %s, %v", dir, err)
	}
	program, err := sharedProgram()
	if err != nil {
		t.Fatal(err)
	}
	os.MkdirAll(filepath.Dir(program), 0o755)
	os.WriteFile(program, nil, 0o755)
	want := own
	if elevated() {
		want = shared
	}
	if dir, err := defaultDir(); dir != want || err != nil {
		t.Errorf("installed: %s, %v; want %s", dir, err, want)
	}
	if err := elsewhere(); (err == nil) != elevated() {
		t.Errorf("elsewhere: %v", err)
	}
}

func TestReadsTheCommandAtLogin(t *testing.T) {
	want := []string{`-site=https://example.com/?a=1&b=%20"x"`, "-tests=4", "-home"}
	line := `"C:\Users\A B\finder.exe" background`
	for _, o := range want {
		line += " " + syscall.EscapeArg(o)
	}
	words, err := splitCommand(line)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := afterRun(words); err != nil || !slices.Equal(got, want) {
		t.Errorf("%q, %v", got, err)
	}
}
