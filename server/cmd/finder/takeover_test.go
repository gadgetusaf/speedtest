package main

import (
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
	if err := adopt(from, to); err != nil {
		t.Error(err)
	}
	unlock()
	if files, _ := os.ReadDir(to); len(files) != 0 {
		t.Errorf("took %v", files)
	}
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
