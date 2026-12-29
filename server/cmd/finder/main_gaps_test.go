package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

const mainGapsFndreport = "FNDREPORT_GAPS_MAIN"

// The test program also plays the finder itself.
func init() {
	if os.Getenv(mainGapsFndreport) != "" {
		main()
		os.Exit(0)
	}
}

func runGapsFndreport(t *testing.T, dir string, args ...string) (stdout, stderr string, code int) {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	var out, complaint strings.Builder
	c := exec.Command(self, args...)
	c.Env = append(os.Environ(), mainGapsFndreport+"=1", "FINDER_DIR="+dir, "GORACE=atexit_sleep_ms=0")
	c.Stdout, c.Stderr = &out, &complaint
	c.Run()
	return out.String(), complaint.String(), c.ProcessState.ExitCode()
}

// Scripts go by the exit code.
func TestGapsFndreportExitCodes(t *testing.T) {
	for _, c := range []struct{ args, out, complaint string }{
		{"-h", "", "Finds out whose fault it is"},
		{"report", "Nothing recorded in this period.", ""},
		{"report -days=0", "", "finder: -days must be at least 1\n"},
	} {
		t.Run(c.args, func(t *testing.T) {
			out, complaint, code := runGapsFndreport(t, t.TempDir(), strings.Fields(c.args)...)
			want := 0
			if strings.HasPrefix(c.complaint, "finder:") {
				want = 1
			}
			if code != want || !strings.HasPrefix(out, c.out) || !strings.HasPrefix(complaint, c.complaint) || (complaint == "") != (c.complaint == "") {
				t.Errorf("exit code %d, want %d; printed %q and %q", code, want, out, complaint)
			}
		})
	}
}

func TestGapsFndreportUsualFolder(t *testing.T) {
	dir, _ := fndlagRulesSaved(t, 2*time.Hour)
	if out, complaint, code := runGapsFndreport(t, dir, "report"); code != 0 || !strings.HasPrefix(out, "Watched for 1 h since ") {
		t.Errorf("exit code %d, printed %q and %q", code, out, complaint)
	}
	if out, complaint, code := runGapsFndreport(t, dir, "export", "-o=-"); code != 0 || !strings.Contains(out, `"id":"MINE"`) {
		t.Errorf("exit code %d, printed %q and %q", code, out, complaint)
	}
}

func TestGapsFndreportNoFolderForResults(t *testing.T) {
	for _, name := range []string{"FINDER_DIR", "HOME", "XDG_CONFIG_HOME", "AppData"} {
		t.Setenv(name, "")
	}
	if dir, err := defaultDir(); err == nil {
		t.Skipf("root on Linux always has %s", dir)
	}
	for _, command := range []string{"report", "export", "background"} {
		if err := start([]string{command}); err == nil || !strings.HasSuffix(fmt.Sprint(err), "; use -dir to say where to keep the results") {
			t.Errorf("%s: %v", command, err)
		}
	}
}
