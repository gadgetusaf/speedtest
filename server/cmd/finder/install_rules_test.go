package main

import (
	"bytes"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"slices"
	"strings"
	"testing"
)

// The test program doubles as the other program that some cases need.
const fndinstallRulesRole = "FNDINSTALLRULES_ROLE"

func init() {
	switch os.Getenv(fndinstallRulesRole) {
	case "complain":
		fmt.Fprint(os.Stdout, "\n  first line\n")
		fmt.Fprint(os.Stderr, "second line \n\n")
		os.Exit(3)
	case "hold": // the lock, until killed or told to stop
		if _, err := lock(os.Getenv("FNDINSTALLRULES_FROM")); err != nil {
			fmt.Println(err)
			os.Exit(1)
		}
		fmt.Println("held")
		os.Stdin.Read(make([]byte, 1))
		os.Exit(0)
	case "copy":
		if err := copyProgram(os.Getenv("FNDINSTALLRULES_FROM"), os.Getenv("FNDINSTALLRULES_TO")); err != nil {
			fmt.Println(err)
			os.Exit(1)
		}
		os.Exit(0)
	}
}

func fndinstallRulesSelf(t *testing.T) string {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return self
}

func fndinstallRulesWrite(t *testing.T, path, text string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(text), mode); err != nil {
		t.Fatal(err)
	}
}

func fndinstallRulesWant(t *testing.T, path, want string) {
	t.Helper()
	if b, err := os.ReadFile(path); err != nil || string(b) != want {
		t.Errorf("%s has %q, %v; want %q", filepath.Base(path), b, err, want)
	}
}

func fndinstallRulesNames(t *testing.T, dir string) []string {
	t.Helper()
	list, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, e := range list {
		names = append(names, e.Name())
	}
	return names
}

func fndinstallRulesNotOnWindows(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no such modes, links or open files")
	}
}

func TestRulesLock_fndinstallRules(t *testing.T) {
	take := func(t *testing.T, path string) func() {
		t.Helper()
		unlock, err := lock(path)
		if err != nil {
			t.Fatalf("lock(%s): %v", filepath.Base(path), err)
		}
		return unlock
	}
	t.Run("a second one is refused until the first lets go", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "lock")
		unlock := take(t, path)
		for try := range 2 { // a refusal mustn't loosen the first one's hold
			if again, err := lock(path); err == nil {
				again()
				t.Errorf("try %d: locked twice", try)
			}
		}
		unlock()
		take(t, path)()
	})
	t.Run("only its owner can open the file", func(t *testing.T) {
		fndinstallRulesNotOnWindows(t)
		path := filepath.Join(t.TempDir(), "lock")
		defer take(t, path)()
		if info, err := os.Stat(path); err != nil || info.Mode().Perm()&0o077 != 0 {
			t.Errorf("%v, %v", info.Mode(), err)
		}
	})
	t.Run("what is in the file stays", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "lock")
		fndinstallRulesWrite(t, path, "kept", 0o600)
		take(t, path)()
		fndinstallRulesWant(t, path, "kept")
	})
	t.Run("a missing folder is an error, and isn't made", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "none")
		if _, err := lock(filepath.Join(dir, "lock")); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("got %v", err)
		}
		if _, err := os.Stat(dir); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("the folder: %v", err)
		}
	})
	t.Run("the refusal names the folder and the likely reason", func(t *testing.T) {
		dir := t.TempDir()
		defer take(t, filepath.Join(dir, "lock"))()
		_, _, err := openStore(dir, func(string) {})
		if want := "is another finder already running? Couldn't lock " + dir + ": "; err == nil || !strings.HasPrefix(err.Error(), want) {
			t.Errorf("got %v, want %s...", err, want)
		}
	})
}

func TestRulesRunning_fndinstallRules(t *testing.T) {
	t.Run("no folder yet: no, and none is made", func(t *testing.T) {
		parent := t.TempDir()
		if running(filepath.Join(parent, "none")) {
			t.Error("running")
		}
		if names := fndinstallRulesNames(t, parent); len(names) != 0 {
			t.Errorf("made %q", names)
		}
	})
	t.Run("results but no lock: no, and no lock is made", func(t *testing.T) {
		dir := t.TempDir()
		fndinstallRulesWrite(t, filepath.Join(dir, logName), "{}\n", 0o600)
		if running(dir) {
			t.Error("running")
		}
		if names := fndinstallRulesNames(t, dir); !slices.Equal(names, []string{logName}) {
			t.Errorf("the folder has %q", names)
		}
	})
	t.Run("asking about a stopped one leaves it free to start", func(t *testing.T) {
		dir := t.TempDir()
		fndinstallRulesWrite(t, filepath.Join(dir, "lock"), "", 0o600)
		if running(dir) {
			t.Fatal("a leftover file counts as running")
		}
		unlock, err := lock(filepath.Join(dir, "lock"))
		if err != nil {
			t.Fatalf("still locked by the question: %v", err)
		}
		unlock()
	})
	t.Run("sees the lock a watching finder takes, for as long as it does", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "finder")
		_, unlock, err := openStore(dir, func(string) {})
		if err != nil {
			t.Fatal(err)
		}
		for try := range 2 { // install asks again and again
			if !running(dir) {
				t.Errorf("try %d: not running", try)
			}
		}
		unlock()
		if running(dir) {
			t.Error("running after it stopped")
		}
	})
	t.Run("sees another program's lock, which a crash lets go", func(t *testing.T) {
		dir := t.TempDir()
		c := exec.Command(fndinstallRulesSelf(t))
		c.Env = append(os.Environ(), fndinstallRulesRole+"=hold", "FNDINSTALLRULES_FROM="+filepath.Join(dir, "lock"))
		in, err := c.StdinPipe() // closes, and so ends it, if this test dies
		if err != nil {
			t.Fatal(err)
		}
		defer in.Close()
		out, err := c.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		said := make([]byte, 100)
		n, _ := out.Read(said)
		during := running(dir)
		c.Process.Kill()
		c.Wait()
		if string(bytes.TrimSpace(said[:n])) != "held" || !during {
			t.Errorf("while it said %q: running is %v", said[:n], during)
		}
		if running(dir) {
			t.Error("running after the crash")
		}
	})
}

func TestRulesCopyProgram_fndinstallRules(t *testing.T) {
	// A download, and a place for it that has yet to be made.
	paths := func(t *testing.T) (from, to string) {
		dir := t.TempDir()
		from, to = filepath.Join(dir, "download"), filepath.Join(dir, "bin", "finder")
		fndinstallRulesWrite(t, from, "new\x00\r\n\xff", 0o600)
		return from, to
	}
	installed := func(t *testing.T, to, text string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
			t.Fatal(err)
		}
		fndinstallRulesWrite(t, to, text, 0o755)
	}
	const program = "new\x00\r\n\xff"
	t.Run("makes the folders, and leaves only an exact copy there", func(t *testing.T) {
		from, to := paths(t)
		to = filepath.Join(filepath.Dir(to), "deeper", "finder")
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		fndinstallRulesWant(t, to, program)
		fndinstallRulesWant(t, from, program)
		if names := fndinstallRulesNames(t, filepath.Dir(to)); !slices.Equal(names, []string{"finder"}) {
			t.Errorf("the folder has %q", names)
		}
	})
	t.Run("everyone may start the copy but only its owner may change it", func(t *testing.T) {
		fndinstallRulesNotOnWindows(t)
		from, to := paths(t) // the download itself can't be started
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		if info, err := os.Stat(to); err != nil || info.Mode().Perm()&0o722 != 0o700 {
			t.Errorf("%v, %v", info.Mode(), err)
		}
	})
	t.Run("a strict umask doesn't keep the service from starting it", func(t *testing.T) {
		fndinstallRulesNotOnWindows(t)
		from, to := paths(t)
		c := exec.Command("sh", "-c", `umask 077; exec "$0"`, fndinstallRulesSelf(t))
		c.Env = append(os.Environ(), fndinstallRulesRole+"=copy", "GORACE=atexit_sleep_ms=0", "FNDINSTALLRULES_FROM="+from, "FNDINSTALLRULES_TO="+to)
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		if info, err := os.Stat(to); err != nil || info.Mode().Perm() != 0o755 {
			t.Errorf("%v, %v; want 0755", info.Mode(), err)
		}
	})
	t.Run("a copy that was cut short before doesn't end up in this one", func(t *testing.T) {
		from, to := paths(t)
		installed(t, to+".new", strings.Repeat("half", 100))
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		fndinstallRulesWant(t, to, program)
	})
	t.Run("one that still runs keeps its own contents", func(t *testing.T) {
		fndinstallRulesNotOnWindows(t)
		from, to := paths(t)
		installed(t, to, "old")
		f, err := os.Open(to)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		b := make([]byte, 100)
		if n, _ := f.Read(b); string(b[:n]) != "old" {
			t.Errorf("the open one became %q", b[:n])
		}
	})
	t.Run("installing the installed one leaves the file alone", func(t *testing.T) {
		_, to := paths(t)
		installed(t, to, "same")
		before, err := os.Stat(to)
		if err != nil {
			t.Fatal(err)
		}
		if err := copyProgram(to, to); err != nil {
			t.Fatal(err)
		}
		if after, err := os.Stat(to); err != nil || !os.SameFile(before, after) {
			t.Errorf("it was replaced: %v", err)
		}
		fndinstallRulesWant(t, to, "same")
	})
	t.Run("a link in its place is replaced, not followed", func(t *testing.T) {
		fndinstallRulesNotOnWindows(t)
		from, to := paths(t)
		other := filepath.Join(filepath.Dir(from), "other")
		installed(t, other, "somebody's")
		if err := os.Mkdir(filepath.Dir(to), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(other, to); err != nil {
			t.Fatal(err)
		}
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		fndinstallRulesWant(t, other, "somebody's")
		fndinstallRulesWant(t, to, program)
	})
	t.Run("a lost download is an error that keeps the old one", func(t *testing.T) {
		from, to := paths(t)
		installed(t, to, "old")
		if err := copyProgram(from+"-gone", to); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("got %v", err)
		}
		fndinstallRulesWant(t, to, "old")
	})
	t.Run("the mark of a download stays behind", func(t *testing.T) {
		if runtime.GOOS != "darwin" {
			t.Skip("the mark is macOS's")
		}
		from, to := paths(t)
		const mark = "com.apple.quarantine"
		if out, err := exec.Command("/usr/bin/xattr", "-w", mark, "0081;00000000;Safari;", from).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("/usr/bin/xattr", to).CombinedOutput(); err != nil || strings.Contains(string(out), mark) {
			t.Errorf("%v: the copy has %s", err, out)
		}
	})
}

func TestRulesCommand_fndinstallRules(t *testing.T) {
	self := fndinstallRulesSelf(t)
	t.Run("passes on both kinds of complaint, tidily", func(t *testing.T) {
		t.Setenv(fndinstallRulesRole, "complain")
		t.Setenv("GORACE", "atexit_sleep_ms=0") // or it would take a second to stop
		err := command(self)
		want := filepath.Base(self) + ": exit status 3: first line\nsecond line"
		if err == nil || err.Error() != want {
			t.Errorf("got %q, want %q", err, want)
		}
		if e, ok := errors.AsType[*exec.ExitError](err); !ok || e.ExitCode() != 3 {
			t.Errorf("the exit code got lost in %#v", err)
		}
	})
	t.Run("a tool that is missing is named", func(t *testing.T) {
		err := command(filepath.Join(t.TempDir(), "no-such-tool"))
		if !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, exec.ErrNotFound) || !strings.HasPrefix(err.Error(), "no-such-tool: ") {
			t.Errorf("got %v", err)
		}
	})
}

func TestRulesPlaces_fndinstallRules(t *testing.T) {
	t.Run("the program goes where the instructions can find it", func(t *testing.T) {
		want := "/usr/local/bin/speedtest-finder"
		if runtime.GOOS == "windows" {
			base := t.TempDir()
			t.Setenv("LocalAppData", base)
			want = filepath.Join(base, "Programs", "speedtest-finder", "speedtest-finder.exe")
		}
		if forAdmin() { // Windows has another place for programs that an administrator installs
			want = filepath.Join(os.Getenv("ProgramFiles"), "speedtest-finder", "speedtest-finder.exe")
		}
		if got, err := programPath(); err != nil || got != want {
			t.Errorf("got %q, %v; want %q", got, err, want)
		}
	})
	t.Run("report looks where the installed one writes", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("it depends on the rights there; TestResultsOfAnAdministrator has it")
		}
		t.Setenv("FINDER_DIR", "")
		want := "/var/lib/speedtest-finder"
		if runtime.GOOS != "linux" { // where report needs no sudo
			u, err := user.Current()
			if err != nil {
				t.Fatal(err)
			}
			if u.Uid == "0" {
				t.Skip("needs an ordinary user")
			}
			t.Setenv("SUDO_USER", u.Username)
			if runtime.GOOS == "darwin" {
				t.Setenv("HOME", u.HomeDir)
			}
			if want, err = defaultDir(); err != nil {
				t.Fatal(err)
			}
		}
		if got, err := installedDir(); err != nil || got != want {
			t.Errorf("got %q, %v; want %q", got, err, want)
		}
	})
	for name, who := range map[string]string{"nobody": "", "root": "root", "a stranger": "no-such-person-here"} {
		t.Run("on a Mac it can't run as "+name, func(t *testing.T) {
			if runtime.GOOS != "darwin" {
				t.Skip("only a Mac runs it as the person who installs it")
			}
			t.Setenv("SUDO_USER", who)
			const want = "run this with sudo from your own account, so the finder can run as you"
			if dir, err := installedDir(); dir != "" || err == nil || err.Error() != want {
				t.Errorf("SUDO_USER=%q: got %q, %v", who, dir, err)
			}
		})
	}
	t.Run("without admin rights it says what to do", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			if err := allowed(); err != nil {
				t.Errorf("Windows needs no admin rights: %v", err)
			}
			return
		}
		if os.Geteuid() == 0 {
			t.Skip("has admin rights")
		}
		if _, err := os.Stat("/run/systemd/system"); err != nil && runtime.GOOS == "linux" {
			t.Skip("without systemd it says that instead")
		}
		if err := allowed(); err == nil || err.Error() != "installing needs admin rights: run it with sudo" {
			t.Errorf("got %v", err)
		}
	})
}

func TestRulesOptions_fndinstallRules(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("if these options got through, it would really install")
	}
	const folder = "an installed finder always uses its usual folder, so leave out -dir"
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"install", "-dir=x"}, folder},
		{[]string{"uninstall", "-dir=x"}, folder},
		{[]string{"install", "-site=speedtest.example.com"}, `"speedtest.example.com" isn't a web address`},
	} {
		t.Run(strings.Join(c.args, " "), func(t *testing.T) {
			if err := start(c.args); err == nil || err.Error() != c.want {
				t.Errorf("got %v, want %s", err, c.want)
			}
		})
	}
}

// fndinstallRulesAsk runs the part of one system that writes its service file,
// whichever system this is: it builds that source with a small main of its own.
func fndinstallRulesAsk(t *testing.T, system, call string, questions any) []string {
	t.Helper()
	dir := t.TempDir()
	for from, to := range map[string]string{"install.go": "install.go", "options.go": "options.go", "takeover.go": "takeover.go", "install_" + system + ".go": "system.go"} {
		b, err := os.ReadFile(from)
		if errors.Is(err, fs.ErrNotExist) {
			t.Skip("needs the source")
		}
		if err != nil {
			t.Fatal(err)
		}
		fndinstallRulesWrite(t, filepath.Join(dir, to), string(b), 0o600)
	}
	fndinstallRulesWrite(t, filepath.Join(dir, "go.mod"), "module rules\n\ngo 1.27\n", 0o600)
	fndinstallRulesWrite(t, filepath.Join(dir, "main.go"), `package main

import (
	"encoding/json"
	"errors"
	"os"
)

const logName, nowName, alertName, queueName, testsName, homeName, pairName, pairStateName = "results.jsonl", "now.json", "alert.json", "alerts.json", "tests.json", "home.json", "pair.json", "pair-state.json"
const asAdmin, defaultGB, homePort = "use sudo", 20, 7575

func lock(string) (func(), error)                { return nil, errors.ErrUnsupported }
func replace(string, []byte, os.FileMode) error { return errors.ErrUnsupported }
func patient(func() error) error                { return errors.ErrUnsupported }
func savePrivately(string, string, []byte) error { return errors.ErrUnsupported }
func giveBack(*os.Root, string) error            { return errors.ErrUnsupported }

func main() {
	var questions [][]string
	if err := json.NewDecoder(os.Stdin).Decode(&questions); err != nil {
		panic(err)
	}
	answers := []string{}
	for _, q := range questions {
		answers = append(answers, string(`+call+`))
	}
	json.NewEncoder(os.Stdout).Encode(answers)
}
`, 0o600)
	args := []string{"run"}
	if info, ok := debug.ReadBuildInfo(); ok { // built the same way, most of it is ready
		for _, s := range info.Settings {
			if (s.Key == "-race" || s.Key == "-trimpath") && s.Value == "true" {
				args = append(args, s.Key)
			}
		}
	}
	tool, err := exec.LookPath("go")
	if err != nil {
		t.Skip("needs Go")
	}
	in, err := json.Marshal(questions)
	if err != nil {
		t.Fatal(err)
	}
	var out, complaints bytes.Buffer
	c := exec.Command(tool, append(args, ".")...)
	c.Dir = dir
	c.Env = append(os.Environ(), "GOFLAGS=", "GOWORK=off", "GOTOOLCHAIN=local", "GOOS=", "GOARCH=", "GORACE=atexit_sleep_ms=0")
	c.Stdin, c.Stdout, c.Stderr = bytes.NewReader(in), &out, &complaints
	if err := c.Run(); err != nil {
		t.Fatalf("%v: %s", err, &complaints)
	}
	var answers []string
	if err := json.Unmarshal(out.Bytes(), &answers); err != nil {
		t.Fatal(err)
	}
	return answers
}

// fndinstallRulesUnit reads a unit file: "Section.Key" to its values.
func fndinstallRulesUnit(t *testing.T, text string) map[string][]string {
	t.Helper()
	all, section := map[string][]string{}, ""
	for line := range strings.Lines(text) {
		line = strings.TrimSuffix(line, "\n")
		if strings.HasPrefix(line, "[") {
			section = strings.Trim(line, "[]")
		} else if key, value, ok := strings.Cut(line, "="); ok {
			all[section+"."+key] = append(all[section+"."+key], value)
		} else if line != "" {
			t.Errorf("systemd can't read %q", line)
		}
	}
	return all
}

// fndinstallRulesWords splits and unescapes a command as systemd does.
func fndinstallRulesWords(t *testing.T, line string) []string {
	t.Helper()
	var words []string
	var word strings.Builder
	quoted, started := false, false
	for i := 0; i < len(line); i++ {
		ch := line[i]
		switch {
		case ch == '"':
			quoted, started = !quoted, true
			continue
		case ch == ' ' && !quoted:
			if started {
				words = append(words, word.String())
			}
			word.Reset()
			started = false
			continue
		case ch == '\'' && !quoted:
			t.Fatalf("a loose quote in %s", line)
		case ch == '\\':
			if i++; i == len(line) || line[i] != '\\' && line[i] != '"' {
				t.Fatalf("a loose backslash in %s", line)
			}
			ch = line[i]
		case ch == '%' || ch == '$':
			if i++; i == len(line) || line[i] != ch {
				t.Fatalf("a loose %c in %s", ch, line)
			}
		}
		started = true
		word.WriteByte(ch)
	}
	if quoted {
		t.Fatalf("an open quote in %s", line)
	}
	if started {
		words = append(words, word.String())
	}
	return words
}

func TestRulesLinuxService_fndinstallRules(t *testing.T) {
	const program, dir = "/usr/local/bin/speedtest-finder", "-dir=/var/lib/speedtest-finder"
	sites := []struct{ name, site string }{
		{"without a site", ""},
		{"backslashes, even before a quote", `https://example.com/?a=\&b=\"&c=\\`},
		{"spaces, single quotes and semicolons", `https://example.com/?q=it's ; here`},
		{"what looks like systemd's own names", `https://example.com/%n/%%h?${HOME}$$`},
	}
	var questions [][]string
	for _, s := range sites {
		questions = append(questions, []string{program, s.site})
	}
	answers := fndinstallRulesAsk(t, "linux", "unit(q[0], q[1])", questions)
	for i, s := range sites {
		t.Run(s.name, func(t *testing.T) {
			want := []string{program, "run", dir}
			if s.site != "" {
				want = append(want, "-site="+s.site)
			}
			lines := fndinstallRulesUnit(t, answers[i])["Service.ExecStart"]
			if len(lines) != 1 {
				t.Fatalf("%d commands in\n%s", len(lines), answers[i])
			}
			if got := fndinstallRulesWords(t, lines[0]); !slices.Equal(got, want) {
				t.Errorf("site %q: runs %q, want %q", s.site, got, want)
			}
		})
	}
	settings := fndinstallRulesUnit(t, answers[0])
	for name, want := range map[string]map[string]string{
		"is a user of its own":                 {"DynamicUser": "yes"},
		"may ping and nothing else":            {"AmbientCapabilities": "CAP_NET_RAW", "CapabilityBoundingSet": "CAP_NET_RAW", "NoNewPrivileges": "yes"},
		"keeps its results, and keeps private": {"StateDirectory": "speedtest-finder", "StateDirectoryMode": "0700"},
		"can't change or see the rest":         {"ProtectSystem": "strict", "ProtectHome": "yes", "PrivateTmp": "yes"},
		// Faster, and systemd gives up after 5 starts in 10 seconds.
		"comes back after a crash, always": {"Restart": "always", "RestartSec": "10"},
	} {
		t.Run(name, func(t *testing.T) {
			for key, value := range want {
				if got := settings["Service."+key]; !slices.Equal(got, []string{value}) {
					t.Errorf("%s is %q, want %q", key, got, value)
				}
			}
		})
	}
	t.Run("starts with the computer", func(t *testing.T) {
		if got := settings["Install.WantedBy"]; !slices.Equal(got, []string{"multi-user.target"}) {
			t.Errorf("wanted by %q", got)
		}
	})
}

// fndinstallRulesPlist reads the outer dict of a property list. A string is
// itself, a list is its strings between bars, and true is "<true>".
func fndinstallRulesPlist(t *testing.T, text string) map[string]string {
	t.Helper()
	var doc struct {
		Dict struct {
			Items []struct {
				XMLName xml.Name
				Text    string   `xml:",chardata"`
				List    []string `xml:"string"`
			} `xml:",any"`
		} `xml:"dict"`
	}
	if err := xml.Unmarshal([]byte(text), &doc); err != nil {
		t.Fatalf("%v in\n%s", err, text)
	}
	all, key := map[string]string{}, ""
	for _, item := range doc.Dict.Items {
		value := item.Text
		switch item.XMLName.Local {
		case "key":
			key = item.Text
			continue
		case "array":
			value = strings.Join(item.List, "|")
		case "string":
		default:
			value = "<" + item.XMLName.Local + ">"
		}
		if _, twice := all[key]; twice {
			t.Errorf("%s is there twice", key)
		}
		all[key] = value
	}
	return all
}

func TestRulesMacService_fndinstallRules(t *testing.T) {
	const program, dir = "/usr/local/bin/speedtest-finder", "/Users/pat/Library/Application Support/speedtest-finder"
	answers := fndinstallRulesAsk(t, "darwin", `append(plist(q[0], q[1], q[2], q[3]), "\x00"+plistPath+"\x00"+logPath+"\x00"+afterwards...)`, [][]string{
		{program, "pat", dir, ""},
		{program, `o'neil & <co>`, dir, "https://speedtest.example.com/healthz"},
	})
	parts := strings.Split(answers[0], "\x00")
	file, log, after := parts[1], parts[2], parts[3]
	plain := fndinstallRulesPlist(t, parts[0])
	other := fndinstallRulesPlist(t, strings.Split(answers[1], "\x00")[0])
	same := func(t *testing.T, what, got, want string) {
		t.Helper()
		if got != want {
			t.Errorf("%s is %q, want %q", what, got, want)
		}
	}
	t.Run("without a site there is no such option", func(t *testing.T) {
		same(t, "the command", plain["ProgramArguments"], program+"|run|-dir="+dir)
	})
	t.Run("a site comes last, as one option", func(t *testing.T) {
		same(t, "the command", other["ProgramArguments"], program+"|run|-dir="+dir+"|-site=https://speedtest.example.com/healthz")
	})
	t.Run("runs as the person, whatever the name", func(t *testing.T) {
		same(t, "the user", plain["UserName"], "pat")
		same(t, "the user", other["UserName"], `o'neil & <co>`)
	})
	t.Run("starts with the computer and comes back", func(t *testing.T) {
		same(t, "RunAtLoad", plain["RunAtLoad"], "<true>")
		same(t, "KeepAlive", plain["KeepAlive"], "<true>")
	})
	t.Run("its file is a system service named after its label", func(t *testing.T) {
		same(t, "the file", file, "/Library/LaunchDaemons/"+plain["Label"]+".plist")
	})
	t.Run("all it says goes to the log people are told about", func(t *testing.T) {
		same(t, "output", plain["StandardOutPath"], log)
		same(t, "errors", plain["StandardErrorPath"], log)
		same(t, "the advice", after, "See what it found with: speedtest-finder report\nIts log: "+log)
	})
}

// forAdmin says if this is Windows with admin rights.
var forAdmin = func() bool { return false }
