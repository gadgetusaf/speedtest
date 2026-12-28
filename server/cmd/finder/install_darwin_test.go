package main

import (
	"os/exec"
	"path/filepath"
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
