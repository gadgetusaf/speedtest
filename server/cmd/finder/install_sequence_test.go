package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// What happens to the installing parts when things come twice, at once, too
// late or not at all. Nothing here installs anything: it all stays in temporary
// folders, and the "system tools" are this test program itself, started again.

const (
	fndinstallSequenceRole = "FNDINSTALL_SEQUENCE_ROLE"
	fndinstallSequenceSays = "FNDINSTALL_SEQUENCE_SAYS"
	fndinstallSequenceExit = "FNDINSTALL_SEQUENCE_EXIT"
)

// This runs before the tests, so a program started with a role never gets to them.
func init() {
	role := os.Getenv(fndinstallSequenceRole)
	if role == "" {
		return
	}
	switch role {
	case "hold": // a finder: keeps the lock until its input ends, then leaves without letting go
		if _, err := lock(os.Args[1]); err != nil {
			fmt.Println(err)
			os.Exit(1)
		}
		fmt.Println("held")
		io.Copy(io.Discard, os.Stdin)
	case "idle": // any other program
		fmt.Println("held")
		io.Copy(io.Discard, os.Stdin)
	case "tool": // says each line where it is told to
		for line := range strings.SplitSeq(os.Getenv(fndinstallSequenceSays), "|") {
			if s, ok := strings.CutPrefix(line, "err:"); ok {
				fmt.Fprint(os.Stderr, s)
			} else {
				fmt.Print(strings.TrimPrefix(line, "out:"))
			}
		}
		code, _ := strconv.Atoi(os.Getenv(fndinstallSequenceExit))
		os.Exit(code)
	case "args":
		fmt.Printf("%q", os.Args[1:])
		os.Exit(1)
	case "flood":
		fmt.Print(strings.Repeat("x", 300_000))
		fmt.Fprint(os.Stderr, "the end")
		os.Exit(1)
	case "die":
		fmt.Print("halfway")
		p, _ := os.FindProcess(os.Getpid())
		p.Kill()
		time.Sleep(time.Minute)
	case "copy":
		if err := copyProgram(os.Args[1], os.Args[2]); err != nil {
			fmt.Println(err)
			os.Exit(1)
		}
	}
	os.Exit(0)
}

func fndinstallSequenceSelf(t *testing.T) string {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return self
}

// fndinstallSequenceStart starts this program in a role, and waits until it is ready.
func fndinstallSequenceStart(t *testing.T, role string, args ...string) (c *exec.Cmd, input io.Closer) {
	t.Helper()
	c = exec.Command(fndinstallSequenceSelf(t), args...)
	c.Env = append(os.Environ(), fndinstallSequenceRole+"="+role, "GORACE=atexit_sleep_ms=0") // or it takes a second to end
	in, err := c.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := c.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Process.Kill(); c.Wait() })
	if line, err := bufio.NewReader(out).ReadString('\n'); line != "held\n" {
		t.Fatalf("the %s program said %q, %v", role, line, err)
	}
	return c, in
}

func fndinstallSequenceWrite(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

func fndinstallSequenceHas(t *testing.T, path, want string) {
	t.Helper()
	if b, err := os.ReadFile(path); err != nil || string(b) != want {
		t.Errorf("%s has %.60q, %v; want %.60q", filepath.Base(path), b, err, want)
	}
}

// fndinstallSequenceOnly checks that a folder has these names, sorted, and no others.
func fndinstallSequenceOnly(t *testing.T, dir string, want ...string) {
	t.Helper()
	list, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var have []string
	for _, e := range list {
		have = append(have, e.Name())
	}
	if !slices.Equal(have, want) {
		t.Errorf("the folder has %q, want %q", have, want)
	}
}

func fndinstallSequenceLock(t *testing.T, path string) func() {
	t.Helper()
	unlock, err := lock(path)
	if err != nil {
		t.Fatalf("couldn't lock: %v", err)
	}
	return unlock
}

func fndinstallSequenceUnix(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no such thing")
	}
}

// ---- Is a finder running?

func TestSequenceRunningBeforeTheFirstInstall_fndinstallSequence(t *testing.T) {
	base := t.TempDir()
	if running(filepath.Join(base, "settings", "finder")) {
		t.Error("a finder is running in a folder that doesn't exist")
	}
	fndinstallSequenceOnly(t, base)
}

func TestSequenceRunningLeavesAnEmptyFolderEmpty_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	if running(dir) {
		t.Error("a finder is running in an empty folder")
	}
	fndinstallSequenceOnly(t, dir) // a lock made by root here would shut out the finder itself
}

func TestSequenceRunningFollowsEachStartAndStop_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	for turn := range 3 {
		unlock := fndinstallSequenceLock(t, filepath.Join(dir, "lock"))
		if !running(dir) {
			t.Errorf("turn %d: started, but not seen", turn)
		}
		unlock()
		if running(dir) {
			t.Errorf("turn %d: stopped, but still seen", turn)
		}
	}
}

func TestSequenceAskingDoesNotTakeTheLockAway_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "lock")
	defer fndinstallSequenceLock(t, path)()
	for i := range 3 {
		if !running(dir) {
			t.Fatalf("question %d: not running any more", i)
		}
	}
	if unlock, err := lock(path); err == nil {
		unlock()
		t.Error("a second finder got the lock after someone asked")
	}
}

func TestSequenceAskingDoesNotKeepTheLock_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "lock")
	fndinstallSequenceLock(t, path)()
	running(dir)
	unlock, err := lock(path) // the new finder, right after install looked
	if err != nil {
		t.Fatalf("the question itself blocks the finder: %v", err)
	}
	unlock()
}

func TestSequenceAskingLeavesResultsAlone_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	files := map[string]string{"lock": "", logName: `{"id":"A"}` + "\n" + `{"outage":{"st`, nowName: `{"hour":{"at":5,"rounds":1}}`}
	for name, content := range files {
		fndinstallSequenceWrite(t, filepath.Join(dir, name), content, 0o600)
	}
	if running(dir) {
		t.Error("the lock file of a stopped finder counts as running")
	}
	for name, content := range files {
		fndinstallSequenceHas(t, filepath.Join(dir, name), content)
	}
	fndinstallSequenceOnly(t, dir, "lock", nowName, logName)
}

func TestSequenceFoldersAreApart_fndinstallSequence(t *testing.T) {
	a, b := t.TempDir(), t.TempDir()
	fndinstallSequenceLock(t, filepath.Join(b, "lock"))()
	defer fndinstallSequenceLock(t, filepath.Join(a, "lock"))()
	if !running(a) || running(b) {
		t.Errorf("running: %v in the used folder, %v in the other", running(a), running(b))
	}
}

func TestSequenceSeesAFinderInAnotherProgram_fndinstallSequence(t *testing.T) {
	for name, stop := range map[string]func(*exec.Cmd, io.Closer){
		"crashed":             func(c *exec.Cmd, _ io.Closer) { c.Process.Kill() },
		"left without a word": func(_ *exec.Cmd, in io.Closer) { in.Close() },
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			c, in := fndinstallSequenceStart(t, "hold", filepath.Join(dir, "lock"))
			if !running(dir) {
				t.Error("not seen while it runs")
			}
			stop(c, in)
			c.Wait()
			if running(dir) {
				t.Error("still counts as running afterwards")
			}
			s, unlock, err := openStore(dir, func(string) {})
			if err != nil || s == nil {
				t.Fatalf("the next finder can't start: %v", err)
			}
			unlock()
		})
	}
}

func TestSequenceHelpersDoNotInheritTheLock_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	unlock := fndinstallSequenceLock(t, filepath.Join(dir, "lock"))
	fndinstallSequenceStart(t, "idle") // started by the finder, and outlives it
	unlock()
	if running(dir) {
		t.Error("a program the finder started keeps its lock")
	}
}

func TestSequenceStoreHoldsTheLockUntilTheEnd_fndinstallSequence(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "finder")
	s, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	s.now(hour{At: at(noon), Rounds: 1}, nil)
	s.hour(hour{At: at(noon), Rounds: 1})
	if !running(dir) {
		t.Error("install doesn't see a finder that is saving results")
	}
	unlock()
	if running(dir) {
		t.Error("still running after the end")
	}
}

func TestSequenceAFailedStartLetsGo_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	log := filepath.Join(dir, logName)
	if err := os.Mkdir(log, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, _, err := openStore(dir, func(string) {}); err == nil {
		t.Fatal("started with a folder in place of its log")
	}
	if running(dir) {
		t.Error("the finder that failed to start still holds the lock")
	}
	os.Remove(log)
	_, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatalf("can't start after the cause is gone: %v", err)
	}
	unlock()
}

func TestSequenceASecondFinderChangesNothing_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	s, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	s.now(hour{At: at(noon), Rounds: 1}, nil) // starting up would fold this into the log
	before, _ := os.ReadFile(filepath.Join(dir, logName))
	_, again, err := openStore(dir, func(string) {})
	if err == nil {
		again()
		t.Fatal("two finders in one folder")
	}
	if want := "is another finder already running? Couldn't lock " + dir + ": "; !strings.HasPrefix(err.Error(), want) {
		t.Errorf("said %q, want %q first", err, want)
	}
	fndinstallSequenceHas(t, filepath.Join(dir, logName), string(before))
	fndinstallSequenceOnly(t, dir, "lock", nowName, logName)
	if !running(dir) {
		t.Error("the refused finder ended the first one's lock")
	}
}

// ---- The lock itself

func TestSequenceOneWinnerInARace_fndinstallSequence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lock") // the first round also races to create it
	for round := range 5 {
		var all sync.WaitGroup
		var mu sync.Mutex
		var won []func()
		begin := make(chan struct{})
		for range 8 {
			all.Go(func() {
				<-begin
				if unlock, err := lock(path); err == nil {
					mu.Lock()
					won = append(won, unlock)
					mu.Unlock()
				}
			})
		}
		close(begin)
		all.Wait()
		if len(won) != 1 {
			t.Errorf("round %d: %d of 8 got the lock", round, len(won))
		}
		for _, unlock := range won {
			unlock()
		}
	}
}

func TestSequenceLettingGoTwiceSparesTheNext_fndinstallSequence(t *testing.T) {
	fndinstallSequenceUnix(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "lock")
	first := fndinstallSequenceLock(t, path)
	first()
	defer fndinstallSequenceLock(t, path)()
	first()
	if !running(dir) {
		t.Error("the old finder let go of the new one's lock")
	}
}

func TestSequenceLockNeedsItsFolder_fndinstallSequence(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "finder")
	unlock, err := lock(filepath.Join(dir, "lock"))
	if !errors.Is(err, fs.ErrNotExist) || unlock != nil {
		t.Fatalf("no folder: %v", err)
	}
	fndinstallSequenceOnly(t, base)
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	fndinstallSequenceLock(t, filepath.Join(dir, "lock"))()
}

func TestSequenceLockIsPrivateAndStays_fndinstallSequence(t *testing.T) {
	fndinstallSequenceUnix(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "lock")
	unlock := fndinstallSequenceLock(t, path)
	made, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if made.Mode().Perm()&0o077 != 0 {
		t.Errorf("others can hold the lock and stop the finder from starting: %v", made.Mode())
	}
	unlock()
	// Deleting it would let one finder lock the old file and another a new one.
	if after, err := os.Stat(path); err != nil || !os.SameFile(made, after) {
		t.Errorf("the lock file was replaced or removed: %v", err)
	}
}

// ---- Copying the program into place

func TestSequenceVersionsReplaceEachOther_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	from, to := filepath.Join(dir, "download"), filepath.Join(dir, "a", "b", "finder")
	for _, version := range []string{"version one, rather long", "v2", "version three"} {
		fndinstallSequenceWrite(t, from, version, 0o644)
		if err := copyProgram(from, to); err != nil {
			t.Fatalf("%s: %v", version, err)
		}
		fndinstallSequenceHas(t, to, version)
		fndinstallSequenceHas(t, from, version)
		fndinstallSequenceOnly(t, filepath.Dir(to), "finder")
	}
}

func TestSequenceInstallingTheInstalledOne_fndinstallSequence(t *testing.T) {
	for name, point := range map[string]func(from, to string) error{
		"same path":                  nil,
		"installed as a symlink":     os.Symlink,
		"installed as a second name": os.Link,
	} {
		t.Run(name, func(t *testing.T) {
			if name == "installed as a symlink" {
				fndinstallSequenceUnix(t)
			}
			dir := t.TempDir()
			from, to := filepath.Join(dir, "finder"), filepath.Join(dir, "finder")
			fndinstallSequenceWrite(t, from, "program", 0o755)
			if point != nil {
				to = filepath.Join(dir, "installed")
				if err := point(from, to); err != nil {
					t.Fatal(err)
				}
			}
			before, _ := os.Lstat(to)
			for range 2 {
				if err := copyProgram(from, to); err != nil {
					t.Fatal(err)
				}
			}
			after, err := os.Lstat(to)
			if err != nil || !os.SameFile(before, after) {
				t.Errorf("it was replaced by itself: %v", err)
			}
			fndinstallSequenceHas(t, to, "program")
		})
	}
}

func TestSequenceACopyIsOnItsOwn_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	from, to := filepath.Join(dir, "download"), filepath.Join(dir, "finder")
	fndinstallSequenceWrite(t, from, "good", 0o755)
	if err := copyProgram(from, to); err != nil {
		t.Fatal(err)
	}
	fndinstallSequenceWrite(t, from, "changed later", 0o755)
	fndinstallSequenceHas(t, to, "good")
	if err := os.Remove(from); err != nil {
		t.Fatal(err)
	}
	fndinstallSequenceHas(t, to, "good")
}

func TestSequenceAnOldLinkIsReplacedNotFollowed_fndinstallSequence(t *testing.T) {
	fndinstallSequenceUnix(t)
	for name, exists := range map[string]bool{"to another program": true, "to nothing": false} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			from, to, other := filepath.Join(dir, "download"), filepath.Join(dir, "finder"), filepath.Join(dir, "other")
			fndinstallSequenceWrite(t, from, "new", 0o755)
			if exists {
				fndinstallSequenceWrite(t, other, "someone else's", 0o755)
			}
			if err := os.Symlink(other, to); err != nil {
				t.Fatal(err)
			}
			if err := copyProgram(from, to); err != nil {
				t.Fatal(err)
			}
			if info, err := os.Lstat(to); err != nil || !info.Mode().IsRegular() {
				t.Errorf("still a link: %v, %v", info, err)
			}
			fndinstallSequenceHas(t, to, "new")
			if exists {
				fndinstallSequenceHas(t, other, "someone else's")
			} else if _, err := os.Stat(other); err == nil {
				t.Error("wrote through the link")
			}
		})
	}
}

func TestSequenceAFailedCopyKeepsTheOldProgram_fndinstallSequence(t *testing.T) {
	for name, c := range map[string]struct {
		spoil, mend func(t *testing.T, from, to string)
		left        []string
	}{
		"the download is gone": {
			spoil: func(*testing.T, string, string) {},
			mend:  func(t *testing.T, from, _ string) { fndinstallSequenceWrite(t, from, "new", 0o755) },
			left:  []string{"finder"},
		},
		"the download is a folder": {
			spoil: func(t *testing.T, from, _ string) { fndinstallSequenceWrite(t, filepath.Join(from, "x"), "", 0o644) },
			mend: func(t *testing.T, from, _ string) {
				os.RemoveAll(from)
				fndinstallSequenceWrite(t, from, "new", 0o755)
			},
			left: []string{"finder"},
		},
		"no room for the new file": {
			spoil: func(t *testing.T, from, to string) {
				fndinstallSequenceWrite(t, from, "new", 0o755)
				fndinstallSequenceWrite(t, filepath.Join(to+".new", "x"), "", 0o644)
			},
			mend: func(_ *testing.T, _, to string) { os.RemoveAll(to + ".new") },
			left: []string{"finder", "finder.new"},
		},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			from, to := filepath.Join(dir, "download"), filepath.Join(dir, "bin", "finder")
			fndinstallSequenceWrite(t, to, "old", 0o755)
			c.spoil(t, from, to)
			if err := copyProgram(from, to); err == nil {
				t.Error("no complaint")
			}
			fndinstallSequenceHas(t, to, "old")
			fndinstallSequenceOnly(t, filepath.Dir(to), c.left...)
			c.mend(t, from, to)
			if err := copyProgram(from, to); err != nil {
				t.Fatalf("the second try: %v", err)
			}
			fndinstallSequenceHas(t, to, "new")
			fndinstallSequenceOnly(t, filepath.Dir(to), "finder")
		})
	}
}

func TestSequenceAFolderThatMayNotChange_fndinstallSequence(t *testing.T) {
	fndinstallSequenceUnix(t)
	if os.Geteuid() == 0 {
		t.Skip("root may write anywhere")
	}
	dir := t.TempDir()
	from, to := filepath.Join(dir, "download"), filepath.Join(dir, "bin", "finder")
	fndinstallSequenceWrite(t, from, "new", 0o400) // reading it must be enough
	fndinstallSequenceWrite(t, to, "old", 0o755)
	bin := filepath.Dir(to)
	os.Chmod(bin, 0o500)
	defer os.Chmod(bin, 0o700)
	if err := copyProgram(from, to); !errors.Is(err, fs.ErrPermission) {
		t.Errorf("said %v", err)
	}
	fndinstallSequenceHas(t, to, "old")
	os.Chmod(bin, 0o700)
	if err := copyProgram(from, to); err != nil {
		t.Errorf("allowed now, but: %v", err)
	}
	fndinstallSequenceHas(t, to, "new")
}

func TestSequenceAFileWhereTheFolderGoes_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	from, bin := filepath.Join(dir, "download"), filepath.Join(dir, "bin")
	fndinstallSequenceWrite(t, from, "new", 0o755)
	fndinstallSequenceWrite(t, bin, "a file", 0o644)
	if err := copyProgram(from, filepath.Join(bin, "finder")); err == nil {
		t.Error("no complaint")
	}
	fndinstallSequenceHas(t, bin, "a file")
	fndinstallSequenceOnly(t, dir, "bin", "download")
}

func TestSequenceAfterACopyCutShort_fndinstallSequence(t *testing.T) {
	dir := t.TempDir()
	from, to := filepath.Join(dir, "download"), filepath.Join(dir, "bin", "finder")
	fndinstallSequenceWrite(t, from, "new", 0o755)
	fndinstallSequenceWrite(t, to, "old", 0o755)
	fndinstallSequenceWrite(t, to+".new", "half of some longer program", 0o755)
	if err := copyProgram(from, to); err != nil {
		t.Fatal(err)
	}
	fndinstallSequenceHas(t, to, "new")
	fndinstallSequenceOnly(t, filepath.Dir(to), "finder")
}

func TestSequenceUpgradeUnderARunningProgram_fndinstallSequence(t *testing.T) {
	fndinstallSequenceUnix(t) // on Windows end() waits until the file is free
	dir := t.TempDir()
	from, to := filepath.Join(dir, "download"), filepath.Join(dir, "finder")
	fndinstallSequenceWrite(t, from, "new", 0o755)
	fndinstallSequenceWrite(t, to, "old", 0o755)
	f, err := os.Open(to) // as the system does with a program that runs
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := copyProgram(from, to); err != nil {
		t.Fatal(err)
	}
	if b, err := io.ReadAll(f); string(b) != "old" {
		t.Errorf("the running program changed under its feet: %q, %v", b, err)
	}
	fndinstallSequenceHas(t, to, "new")
}

func TestSequenceUpgradeMendsTheMode_fndinstallSequence(t *testing.T) {
	fndinstallSequenceUnix(t)
	dir := t.TempDir()
	from, to := filepath.Join(dir, "download"), filepath.Join(dir, "finder")
	fndinstallSequenceWrite(t, from, "new", 0o600) // browsers don't make downloads executable
	fndinstallSequenceWrite(t, to, "old", 0o600)
	if err := copyProgram(from, to); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(to); err != nil || info.Mode().Perm()&0o700 != 0o700 || info.Mode().Perm()&0o022 != 0 {
		t.Errorf("mode %v, %v; want rwx for the owner and no writing by others", info.Mode(), err)
	}
}

// The service runs as an ordinary user, but root owns the program.
func TestSequenceStrictUmask_fndinstallSequence(t *testing.T) {
	fndinstallSequenceUnix(t)
	dir := t.TempDir()
	from, to := filepath.Join(dir, "download"), filepath.Join(dir, "bin", "finder")
	fndinstallSequenceWrite(t, from, "new", 0o755)
	t.Setenv(fndinstallSequenceRole, "copy")
	t.Setenv("GORACE", "atexit_sleep_ms=0") // or it takes a second to end
	out, err := exec.Command("sh", "-c", `umask 077; exec "$0" "$@"`, fndinstallSequenceSelf(t), from, to).CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	for _, path := range []string{filepath.Dir(to), to} {
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o755 {
			t.Errorf("%s: mode %v, %v; want 0755", filepath.Base(path), info.Mode().Perm(), err)
		}
	}
}

// ---- The system's own tools

func TestSequenceCommandPassesOnComplaints_fndinstallSequence(t *testing.T) {
	self := fndinstallSequenceSelf(t)
	t.Setenv(fndinstallSequenceRole, "tool")
	t.Setenv("GORACE", "atexit_sleep_ms=0") // or it takes a second to end
	for name, c := range map[string]struct {
		says string
		exit int
		want string // after the name of the tool; "" for no error
	}{
		"a warning isn't a failure":  {"err:deprecated\n", 0, ""},
		"complains as an error":      {"err:Boot-out failed: 5\n", 5, ": exit status 5: Boot-out failed: 5"},
		"complains as output":        {"out:Access is denied.\r\n", 1, ": exit status 1: Access is denied."},
		"both, in the order written": {"out:one\n|err:two\n|out:three\n", 3, ": exit status 3: one\ntwo\nthree"},
		"blank lines around it":      {"err:\n\n  no such unit\n\n  try again\n\n", 4, ": exit status 4: no such unit\n\n  try again"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv(fndinstallSequenceSays, c.says)
			t.Setenv(fndinstallSequenceExit, strconv.Itoa(c.exit))
			err := command(self)
			if c.want == "" {
				if err != nil {
					t.Errorf("said %q", err)
				}
				return
			}
			if want := filepath.Base(self) + c.want; err == nil || err.Error() != want {
				t.Errorf("said %q, want %q", err, want)
			}
			if exit, ok := errors.AsType[*exec.ExitError](err); !ok || exit.ExitCode() != c.exit {
				t.Errorf("the exit status is lost: %v", err)
			}
		})
	}
}

func TestSequenceCommandKilledHalfway_fndinstallSequence(t *testing.T) {
	fndinstallSequenceUnix(t)
	self := fndinstallSequenceSelf(t)
	t.Setenv(fndinstallSequenceRole, "die")
	if err, want := command(self), filepath.Base(self)+": signal: killed: halfway"; err == nil || err.Error() != want {
		t.Errorf("said %q, want %q", err, want)
	}
}

func TestSequenceCommandWithALotToSay_fndinstallSequence(t *testing.T) {
	t.Setenv(fndinstallSequenceRole, "flood") // more than a pipe holds
	err := command(fndinstallSequenceSelf(t))
	if err == nil || !strings.HasSuffix(err.Error(), "xthe end") || strings.Count(err.Error(), "x") < 300_000 {
		t.Errorf("the complaint was cut: %.60v", err)
	}
}

func TestSequenceCommandKeepsArgumentsWhole_fndinstallSequence(t *testing.T) {
	self := fndinstallSequenceSelf(t)
	t.Setenv(fndinstallSequenceRole, "args")
	args := []string{"bootstrap", "a b", "", "$HOME;x", `-site=https://example.com/?a="1"&b=%20`}
	if err, want := command(self, args...), fmt.Sprintf("%s: exit status 1: %q", filepath.Base(self), args); err == nil || err.Error() != want {
		t.Errorf("said %v, want %s", err, want)
	}
}

func TestSequenceCommandThatIsMissing_fndinstallSequence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "systool")
	err := command(path, "enable")
	if !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, exec.ErrNotFound) || !strings.HasPrefix(err.Error(), "systool: ") {
		t.Errorf("said %v", err)
	}
}

// ---- Whose finder it is

func TestSequenceInstallerChanges_fndinstallSequence(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("only macOS runs the finder as the person who installed it")
	}
	me, err := user.Current()
	if err != nil || me.Uid == "0" {
		t.Skip("needs an ordinary account")
	}
	t.Setenv("HOME", "/var/root") // sudo may change it
	mine := filepath.Join(me.HomeDir, "Library", "Application Support", "speedtest-finder")
	const refusal = "run this with sudo from your own account, so the finder can run as you"
	// Each step follows the one before, so nothing may be remembered.
	for _, step := range []struct{ who, dir string }{{me.Username, mine}, {"root", ""}, {me.Username, mine}, {"no-such-person-here", ""}, {"", ""}} {
		t.Setenv("SUDO_USER", step.who)
		dir, err := installedDir()
		if dir != step.dir || (step.dir == "") != (err != nil) || err != nil && err.Error() != refusal {
			t.Errorf("sudo by %q: %q, %v", step.who, dir, err)
		}
	}
}
