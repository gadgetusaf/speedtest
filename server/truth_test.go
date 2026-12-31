package main

import (
	"encoding/json"
	"net"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
)

// A second copy with a shorter time, started by mistake, mustn't delete what the first one keeps.
func TestSecondCopyLeavesTheFolderAlone(t *testing.T) {
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	dir := t.TempDir()
	old := filepath.Join(dir, "tests-2001-01-01.jsonl")
	if err := os.WriteFile(old, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	args, _ := json.Marshal([]string{"-addr=" + busy.Addr().String(), "-data-dir=" + dir, "-log-days=1", "-operator=Ann", "-contact=a@example.com"})
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestHostile_srvhandlerHostileMain$") // runs main
	cmd.Env = append(os.Environ(), "SRVHANDLER_HOSTILE_ARGS="+string(args), "GORACE=atexit_sleep_ms=0")
	if out, err := cmd.CombinedOutput(); err == nil || !strings.Contains(string(out), "-addr: ") {
		t.Errorf("%v: %s", err, out)
	}
	if _, err := os.Stat(old); err != nil {
		t.Errorf("the other copy's records are gone: %v", err)
	}
}

// Without an hourly limit, too: the log and the blocks are useless if all have one address.
func TestWarnsThatAllLookLikeTheProxy(t *testing.T) {
	b, err := openBlocks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		c    Config
		want int
	}{
		{"test log", Config{Log: newLog(t, "full")}, 1},
		{"block list", Config{Blocks: b}, 1},
		{"neither", Config{}, 0},
		{"trusted", Config{Blocks: b, TrustProxy: true}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logged := srvhandlerRulesLog(t)
			h, _ := newHandler(fstest.MapFS{}, tc.c)
			for range 3 {
				r := httptest.NewRequest("POST", "/api/test", nil)
				r.Header.Set("X-Forwarded-For", "198.51.100.77")
				h.ServeHTTP(httptest.NewRecorder(), r)
			}
			if got := strings.Count(logged.String(), "only see the proxy's address"); got != tc.want {
				t.Errorf("warned %d times, want %d: %q", got, tc.want, logged)
			}
		})
	}
}

// What the server stores must be in the policy, and only while it does.
func TestPolicyOnWhatIsStored(t *testing.T) {
	b, err := openBlocks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	l, err := openLinks(t.TempDir(), 7)
	if err != nil {
		t.Fatal(err)
	}
	kept := newLog(t, "full")
	const short, blocked, crowded = "to store a result when you make a short link to it", "because we block your address", "whether other people's tests may have slowed yours"
	for _, tc := range []struct {
		name                    string
		c                       Config
		short, blocked, crowded bool
	}{
		{"nothing", Config{}, false, false, false},
		{"links", Config{Links: l}, true, false, false},
		{"links and log", Config{Links: l, Log: kept}, true, false, true},
		{"blocks without a log", Config{Blocks: b}, false, false, false},
		{"blocks and log", Config{Blocks: b, Log: kept}, false, true, true},
	} {
		_, _, policy := serve(t, tc.c, realPage(t)).do("GET", "/privacy", nil)
		for text, want := range map[string]bool{short: tc.short, blocked: tc.blocked, crowded: tc.crowded} {
			if strings.Contains(policy, text) != want {
				t.Errorf("%s: %q should be there: %v", tc.name, text, want)
			}
		}
	}
}
