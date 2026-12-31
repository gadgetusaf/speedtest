package main

import (
	"os"
	"path/filepath"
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
	os.Symlink(secret, filepath.Join(from, homeName))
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
	if _, err := os.Lstat(filepath.Join(to, homeName)); err == nil {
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
