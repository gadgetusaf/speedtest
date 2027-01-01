package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstallTakesSettingsAlong(t *testing.T) {
	from, to := t.TempDir(), filepath.Join(t.TempDir(), "state")
	put := func(dir, name, text string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	put(from, alertName, "alert")
	put(from, queueName, "queue")
	put(from, "other", "mine")
	secret := filepath.Join(t.TempDir(), "secret")
	os.WriteFile(secret, []byte("secret"), 0o600)
	linked := os.Symlink(secret, filepath.Join(from, homeName)) == nil // Windows may not allow it
	if err := adopt(from, to); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{alertName: "alert", queueName: "queue"} {
		if b, _ := os.ReadFile(filepath.Join(to, name)); string(b) != want {
			t.Errorf("%s: %q", name, b)
		}
		if _, err := os.Stat(filepath.Join(from, name)); err == nil {
			t.Errorf("%s is still there too", name)
		}
	}
	if _, err := os.Lstat(filepath.Join(to, homeName)); linked && err == nil {
		t.Error("followed a link")
	}
	if _, err := os.Stat(filepath.Join(from, "other")); err != nil {
		t.Error("took what isn't the finder's")
	}

	// What the installed one has already wins, but doesn't keep the rest out.
	put(from, alertName, "older")
	put(from, logName, "results")
	if err := adopt(from, to); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(to, alertName)); string(b) != "alert" {
		t.Errorf("replaced the settings with %q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(to, logName)); string(b) != "results" {
		t.Errorf("results: %q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(from, alertName)); string(b) != "older" {
		t.Error("deleted settings that weren't taken over")
	}
}

// Someone pairs and sets up alerts first, and then installs: there are no results yet.
func TestInstallTakesAPairingFromBeforeItRan(t *testing.T) {
	from, to := t.TempDir(), t.TempDir()
	os.WriteFile(filepath.Join(from, pairName), []byte("pair"), 0o600)
	os.WriteFile(filepath.Join(from, alertName), []byte("alert"), 0o600)
	os.WriteFile(filepath.Join(to, logName), []byte("results"), 0o600) // an older install's don't matter
	if err := adopt(from, to); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{pairName: "pair", alertName: "alert", logName: "results"} {
		if b, _ := os.ReadFile(filepath.Join(to, name)); string(b) != want {
			t.Errorf("%s: %q", name, b)
		}
	}
	// Windows must use the same way.
	b, err := os.ReadFile("task_windows.go")
	if err != nil {
		t.Skip("needs the source")
	}
	if !strings.Contains(string(b), "return adopt(filepath.Join(base, service), dir)") {
		t.Error("Windows takes settings over in another way")
	}
}

func TestInstallLeavesARunningFinderAndLinksAlone(t *testing.T) {
	from, to := t.TempDir(), t.TempDir()
	os.WriteFile(filepath.Join(from, pairName), []byte("pair"), 0o600)
	link := filepath.Join(t.TempDir(), "link")
	if os.Symlink(from, link) == nil {
		if err := adopt(link, to); err != nil {
			t.Error(err)
		}
	}
	unlock, err := lock(filepath.Join(from, "lock"))
	if err != nil {
		t.Fatal(err)
	}
	// Before anything is changed, and also if it was started since.
	if err := stillRuns(from); err == nil || !strings.Contains(err.Error(), "running in "+from) {
		t.Error(err)
	}
	if err := adopt(from, to); err == nil {
		t.Error("nothing says that the files stay there")
	}
	unlock()
	if err := stillRuns(from); err != nil {
		t.Error(err)
	}
	for _, none := range []string{"", link, filepath.Join(from, "none")} {
		if err := stillRuns(none); err != nil {
			t.Errorf("%q: %v", none, err)
		}
	}
	if files, _ := os.ReadDir(to); len(files) != 0 {
		t.Errorf("took %v", files)
	}
}

// Whoever installed twice has results in both folders. What stays behind is named.
func TestInstallSaysWhatItTookAndWhatNot(t *testing.T) {
	from, to := t.TempDir(), t.TempDir()
	for _, name := range []string{logName, testsName, alertName} {
		os.WriteFile(filepath.Join(from, name), []byte("old"), 0o600)
	}
	os.WriteFile(filepath.Join(to, logName), []byte("new"), 0o600)
	var err error
	said := printed(t, func() { err = adopt(from, to) })
	want := "Moved from " + from + " to " + to + ": the alert settings.\nStill in " + from + ", as the installed finder has its own: the results.\n"
	if err != nil || said != want {
		t.Errorf("%v, said %q, want %q", err, said, want)
	}
	for path, want := range map[string]string{filepath.Join(from, logName): "old", filepath.Join(from, testsName): "old", filepath.Join(to, logName): "new", filepath.Join(to, alertName): "old"} {
		if b, _ := os.ReadFile(path); string(b) != want {
			t.Errorf("%s: %q", path, b)
		}
	}
	if said := printed(t, func() { err = adopt(t.TempDir(), to) }); err != nil || said != "" {
		t.Errorf("%v, said %q about nothing", err, said)
	}
}

func printed(t *testing.T, do func()) string {
	t.Helper()
	f, err := os.Create(filepath.Join(t.TempDir(), "out"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	old := os.Stdout
	os.Stdout = f
	defer func() { os.Stdout = old }()
	do()
	b, _ := os.ReadFile(f.Name())
	return string(b)
}

// On Linux the folder is only a link, and deleting that would keep the results, the address for
// alerts and the key.
func TestUninstallNamesTheRealFolder(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	folder, link := filepath.Join(base, "private"), filepath.Join(base, "link")
	os.Mkdir(folder, 0o700)
	if s := resultsLeft(folder); s != "Its results are still in "+folder+"; delete that folder if you don't need them." {
		t.Error(s)
	}
	if err := os.Symlink(folder, link); err != nil {
		t.Skip(err)
	}
	if s := resultsLeft(link); !strings.HasPrefix(s, "Its results are still in "+folder+"; delete that folder") || !strings.Contains(s, link+", which is only a link") {
		t.Error(s)
	}
}

// If stopping the older finder fails halfway, its options may be gone with what started it.
func TestInstallKeepsTheOptionsIfStoppingFails(t *testing.T) {
	err := again(os.ErrPermission, "may be stopped", []string{"-site=https://example.com/?a b", "-home"})
	if s := err.Error(); !errors.Is(err, os.ErrPermission) || !strings.HasSuffix(s, "may be stopped now, so install again once that is solved, with these options: '-site=https://example.com/?a b' -home") {
		t.Error(s)
	}
	if s := again(os.ErrPermission, "is stopped", nil).Error(); strings.Contains(s, "options") {
		t.Error(s)
	}
	body := func(file, name string) string {
		b, err := os.ReadFile(file)
		if err != nil {
			t.Skip("needs the source")
		}
		_, body, _ := strings.Cut(string(b), "\nfunc "+name+"(")
		body, _, _ = strings.Cut(body, "\n}")
		return body
	}
	inOrder := func(text string, parts ...string) {
		t.Helper()
		for _, p := range parts {
			i := strings.Index(text, p)
			if i < 0 {
				t.Errorf("no %q after the one before", p)
				return
			}
			text = text[i+len(p):]
		}
	}
	inOrder(body("install.go", "installNow"), "stillRuns(another())", "stage(self, program)", "end()", `failed(err, "may be stopped")`)
	// Windows keeps what holds the options until the program can be replaced.
	inOrder(body("install_windows.go", "end"), "pauseTask(true)", "taskkill", "free(program)", "free(own)", "endTask()", `"reg", "delete"`)
}

// After uninstalling, the files of an administrator's finder are still there.
func TestSaysWhereAnAdministratorsFilesAre(t *testing.T) {
	own := t.TempDir()
	if err := notHere(own, pairName, "", "unpair it"); err != nil {
		t.Error("without such a folder:", err)
	}
	err := notHere(own, pairName, "/var/lib/x", "unpair it")
	if err == nil || !strings.Contains(err.Error(), "left its files in /var/lib/x: "+asAdmin+" to unpair it") {
		t.Error(err)
	}
	os.WriteFile(filepath.Join(own, pairName), nil, 0o600)
	if err := notHere(own, pairName, "/var/lib/x", "unpair it"); err != nil {
		t.Error("with a pairing of one's own:", err)
	}
	if command := typed("unpair"); !strings.Contains(command, os.Args[0]+" unpair") {
		t.Error(command)
	}
}
