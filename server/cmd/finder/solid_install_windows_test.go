package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// solidRights lists who has rights on a file or folder, in Windows' short names: SY is the
// system, BA administrators, LS the finder's account and BG guests.
func solidRights(t *testing.T, path string) (who []string) {
	t.Helper()
	to := filepath.Join(t.TempDir(), "rights")
	if out, err := exec.Command("icacls", path, "/save", to, "/q").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	b, err := os.ReadFile(to)
	if err != nil {
		t.Fatal(err)
	}
	text := strings.ReplaceAll(string(b), "\x00", "") // it is UTF-16
	_, list, found := strings.Cut(text, "D:")
	if !found {
		t.Fatalf("no rights in %q", text)
	}
	for _, part := range strings.Split(list, "(")[1:] {
		entry, _, _ := strings.Cut(part, ")")
		if fields := strings.Split(entry, ";"); len(fields) >= 6 && !slices.Contains(who, fields[5]) {
			who = append(who, fields[5])
		}
	}
	slices.Sort(who)
	return who
}

// Anyone can make the folder in ProgramData before an administrator installs, and give
// themselves rights on it that everything in it gets too.
func TestClosesOutWhoeverMadeTheFolder(t *testing.T) {
	if !elevated() {
		t.Skip("needs admin rights")
	}
	dir := filepath.Join(t.TempDir(), "results")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old, later := filepath.Join(dir, "old.json"), filepath.Join(dir, "later.json")
	if err := os.WriteFile(old, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	const guests = "*S-1-5-32-546"
	if err := command("icacls", dir, "/grant", guests+":(OI)(CI)F", "/q"); err != nil {
		t.Fatal(err)
	}
	if err := command("icacls", old, "/grant", guests+":F", "/q"); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{dir, old} {
		if who := solidRights(t, path); !slices.Contains(who, "BG") {
			t.Fatalf("before: %s has %q, so this test shows nothing", path, who)
		}
	}
	if err := closeOff(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(later, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{dir, old, later} {
		if who := solidRights(t, path); !slices.Equal(who, []string{"BA", "LS", "SY"}) {
			t.Errorf("%s is open to %q", path, who)
		}
	}
}

// Someone without admin rights had a finder, and then an administrator's account installed one
// for the computer.
func TestOnesOwnFinderCanAlwaysBeRemoved(t *testing.T) {
	was := elevated
	defer func() { elevated = was }()
	t.Setenv("FINDER_DIR", "")
	t.Setenv("LocalAppData", t.TempDir())
	t.Setenv("AppData", t.TempDir())
	t.Setenv("ProgramFiles", t.TempDir())
	t.Setenv("ProgramData", t.TempDir())
	own, err := ownProgram()
	if err != nil {
		t.Fatal(err)
	}
	shared, err := sharedProgram()
	if err != nil {
		t.Fatal(err)
	}
	put := func(program string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(program), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(program, nil, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	elevated = func() bool { return false }
	if err := mayRemove(); err != nil {
		t.Errorf("nothing installed: %v", err)
	}
	put(shared)
	if mayRemove() == nil || allowed() == nil {
		t.Error("anyone may remove or replace an administrator's finder")
	}
	put(own)
	if err := mayRemove(); err != nil {
		t.Errorf("one's own can't be removed: %v", err)
	}
	if allowed() == nil {
		t.Error("anyone may install a second finder")
	}
	if ownToo() {
		t.Error("without admin rights, one's own is the only one that is removed")
	}
	// "finder alert -off" alone would be refused, as it would be about the administrator's.
	if command := typed("alert -off"); !strings.Contains(command, " alert -off -dir=") || !strings.Contains(command, service) {
		t.Errorf("says to type %s", command)
	}

	elevated = func() bool { return true }
	if !ownToo() {
		t.Error("an administrator's install removes one's own without knowing it")
	}
	if err := os.Remove(own); err != nil {
		t.Fatal(err)
	}
	if ownToo() {
		t.Error("there is none of one's own")
	}
}
