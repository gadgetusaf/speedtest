package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The installed copy must refuse before anything is changed. This only asks it whether it
// may, and never installs.
func TestInstalledCopyRefuses(t *testing.T) {
	if programs := os.Getenv("FINDER_MAY_INSTALL"); programs != "" {
		t.Setenv("ProgramFiles", programs) // Windows gives each new program its own value
		if err := allowed(); err == nil || !strings.Contains(err.Error(), "this is the installed finder") {
			t.Errorf("the installed copy: %v", err)
		}
		return
	}
	if err := allowed(); err != nil {
		t.Errorf("a download: %v", err)
	}
	t.Setenv("LocalAppData", t.TempDir())
	t.Setenv("ProgramFiles", t.TempDir()) // where an administrator's goes
	program, err := programPath()
	if err != nil {
		t.Fatal(err)
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(program), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := copyProgram(self, program); err != nil {
		t.Fatal(err)
	}
	c := exec.Command(program, "-test.run=^TestInstalledCopyRefuses$")
	c.Env = append(os.Environ(), "FINDER_MAY_INSTALL="+os.Getenv("ProgramFiles"))
	if out, err := c.CombinedOutput(); err != nil {
		t.Errorf("%v\n%s", err, out)
	}
}

func init() { forAdmin = elevated }
