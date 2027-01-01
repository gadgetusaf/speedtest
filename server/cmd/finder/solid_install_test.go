package main

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// "sudo finder run" uses the folder of the installed finder, which has a user of its own on
// Linux. What root saved there was root's, and the installed one never started again.
func TestResultsGoToTheFoldersOwner(t *testing.T) {
	was := giveAway
	defer func() { giveAway = was }()
	var given []string
	giveAway = func(f *os.File, folder *os.Root) error {
		given = append(given, filepath.Base(f.Name()))
		return was(f, folder)
	}
	dir := t.TempDir()
	s, unlock, err := openStore(dir, func(line string) { t.Error(line) })
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	s.now(hour{At: at(time.Now().Truncate(time.Hour)), Rounds: 1})
	if want := []string{logName + ".new", nowName + ".new"}; !slices.Equal(given, want) {
		t.Errorf("gave away %q, want %q", given, want)
	}
	given = nil
	os.Remove(filepath.Join(dir, logName)) // someone deletes the results while it runs
	o := outage{Start: at(time.Now()) - 5000, End: at(time.Now()), Fault: onLine}
	s.append(entry{Outage: &o})
	if want := []string{logName + ".new"}; !slices.Equal(given, want) {
		t.Errorf("a new log: gave away %q, want %q", given, want)
	}
	if r, err := load(dir, time.Now()); err != nil || !slices.Equal(r.Outages, []outage{o}) {
		t.Errorf("%v, %+v", err, r.Outages)
	}
}

// In Docker, root has no right to give files away. In a folder that is someone else's but open
// to all, results were saved before, and must still be.
func TestResultsAreSavedWhereTheyCantBeGivenAway(t *testing.T) {
	was := giveAway
	defer func() { giveAway = was }()
	giveAway = func(*os.File, *os.Root) error { return os.ErrPermission }
	dir := t.TempDir()
	s, unlock, err := openStore(dir, func(line string) { t.Error(line) })
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	h := hour{At: at(time.Now().Truncate(time.Hour)), Rounds: 1}
	s.now(h)
	if r, err := load(dir, time.Now()); err != nil || !slices.Equal(r.Hours, []hour{h}) {
		t.Errorf("%v, %+v", err, r.Hours)
	}
}

// Installing again mends a folder where an older finder left files that are root's.
func TestInstallingOnLinuxGivesResultsBack(t *testing.T) {
	solidInOrder(t, solidBody(t, "install_linux.go", "begin"), "adopt(from, dir)", "handOver(dir, giveBack)", `"enable", "--now"`)
}

// sudo on Rocky, Alma and Red Hat doesn't look in the folder where the program goes.
func TestAdviceOnLinuxHasTheWholePath(t *testing.T) {
	got := fndinstallRulesAsk(t, "linux", `q[0] + afterwards`, [][]string{{""}})
	if want := "See what it found with: sudo /usr/local/bin/speedtest-finder report\n"; len(got) != 1 || !strings.HasPrefix(got[0], want) {
		t.Errorf("says %q, want %q first", got, want)
	}
}

// Ctrl+C or a power cut can come while the new program is being written, under two endings.
func TestUninstallClearsAnInstallCutShort(t *testing.T) {
	was := settle
	defer func() { settle = was }()
	dir := t.TempDir()
	from, program := filepath.Join(dir, "download"), filepath.Join(dir, "bin", "finder")
	if err := os.WriteFile(from, []byte("program"), 0o755); err != nil {
		t.Fatal(err)
	}
	settle = func(f *os.File) error {
		f.Close() // as the system does
		panic("cut short")
	}
	func() {
		defer func() { recover() }()
		stage(from, program)
	}()
	names := func() (names []string) {
		files, err := os.ReadDir(filepath.Dir(program))
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range files {
			names = append(names, f.Name())
		}
		return names
	}
	if len(names()) != 1 {
		t.Fatalf("the install that was cut short left %q", names())
	}
	clearCutShort(program)
	if left := names(); len(left) != 0 {
		t.Errorf("uninstalling leaves %q", left)
	}
	if !strings.Contains(solidBody(t, "install.go", "uninstallNow"), "clearCutShort(program)") {
		t.Error("uninstalling doesn't clear them")
	}
}

// These only run on Windows, with admin rights. Their own tests are in
// solid_install_windows_test.go; this looks at the order, wherever it runs.
func TestWindowsFolderIsClosedInASafeOrder(t *testing.T) {
	// The folder's own rights go first. Until the third step others may still add files, so
	// what is in it changes hands only after that.
	solidInOrder(t, solidBody(t, "task_windows.go", "closeOff"),
		`{"/setowner", theAdmins},`, `{"/reset"},`, `{"/inheritance:r", "/grant:r",`, `{"/setowner", theAdmins, "/t"},`, "os.ReadDir(dir)", `"/reset", "/t"`)
	body := solidBody(t, "task_windows.go", "beginTask")
	solidInOrder(t, body, `path := program + ".xml"`, "replace(path,", "defer os.Remove(path)", `"/xml", path`)
	if strings.Contains(body, `"task.xml"`) {
		t.Error("the task is still written where others may have rights")
	}
}

// An administrator's install on Windows also removes the finder that this person had. If it
// fails after that, it must say so.
func TestInstallSaysThatOnesOwnFinderIsGone(t *testing.T) {
	solidInOrder(t, solidBody(t, "install.go", "installNow"), "older := err == nil || ownToo()", "end()", `"is stopped"`)
	if !strings.Contains(solidBody(t, "install.go", "uninstall"), "mayRemove()") {
		t.Error("uninstalling asks whether one may install")
	}
}

func solidBody(t *testing.T, file, name string) string {
	t.Helper()
	b, err := os.ReadFile(file)
	if err != nil {
		t.Skip("needs the source")
	}
	_, body, found := strings.Cut(string(b), "\nfunc "+name+"(")
	if !found {
		t.Fatalf("no %s in %s", name, file)
	}
	body, _, _ = strings.Cut(body, "\n}")
	return body
}

func solidInOrder(t *testing.T, text string, parts ...string) {
	t.Helper()
	for _, p := range parts {
		_, rest, found := strings.Cut(text, p)
		if !found {
			t.Errorf("no %s after the one before", p)
			return
		}
		text = rest
	}
}
