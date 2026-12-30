package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestPlist(t *testing.T) {
	path := filepath.Join(t.TempDir(), "x.plist")
	site := `https://example.com/?a=1&b=<"x">`
	if err := replace(path, plist("/usr/local/bin/x", "pat", "/Users/a & b/x", site), 0o600); err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]string{"UserName": "pat", "ProgramArguments.2": "-dir=/Users/a & b/x", "ProgramArguments.3": "-site=" + site} {
		out, err := exec.Command("plutil", "-extract", key, "raw", path).CombinedOutput()
		if err != nil || strings.TrimSpace(string(out)) != want {
			t.Errorf("%s: %s, %v", key, out, err)
		}
	}
}

// After "sudo finder run", the results are root's, and the service couldn't open them.
func TestResultsAreHandedOver(t *testing.T) {
	dir := t.TempDir()
	outside := filepath.Join(t.TempDir(), "secret")
	for _, p := range []string{filepath.Join(dir, "lock"), filepath.Join(dir, logName), filepath.Join(dir, alertName), filepath.Join(dir, queueName), filepath.Join(dir, "other"), outside} {
		if err := os.WriteFile(p, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(outside, filepath.Join(dir, nowName)); err != nil {
		t.Fatal(err)
	}
	var given []string
	give := func(root *os.Root, name string) error {
		err := root.Lchown(name, os.Getuid(), -1) // to its owner, so nothing changes
		if err == nil {
			given = append(given, name)
		}
		return err
	}
	if err := handOver(dir, give); err != nil || !slices.Equal(given, []string{".", "lock", logName, nowName, alertName, queueName}) {
		t.Errorf("gave %q, %v", given, err)
	}
	given = nil
	os.Remove(filepath.Join(dir, "lock"))
	if err := handOver(dir, give); err != nil || !slices.Equal(given, []string{".", logName, nowName, alertName, queueName}) {
		t.Errorf("without a lock: gave %q, %v", given, err)
	}
	given = nil
	if err := handOver(filepath.Join(dir, "none"), give); err != nil || given != nil {
		t.Errorf("no folder yet: gave %q, %v", given, err)
	}
	b, err := os.ReadFile("install_darwin.go")
	if err != nil {
		t.Skip("needs the source")
	}
	if _, begin, _ := strings.Cut(string(b), "\nfunc begin("); !strings.Contains(begin, "handOver(dir, func") {
		t.Error("installing doesn't hand them over")
	}
}
