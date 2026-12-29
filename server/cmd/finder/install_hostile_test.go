package main

import (
	"bytes"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"io"
	"io/fs"
	"math/rand/v2"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
)

// The test program also plays the other finder, or one started in odd
// circumstances. It never gets as far as running tests then.
const fndinstallHostileEnv = "FNDINSTALL_HOSTILE_CHILD"

func init() {
	switch os.Getenv(fndinstallHostileEnv) {
	case "copy":
		if err := copyProgram(os.Args[1], os.Args[2]); err != nil {
			fmt.Print(err)
			os.Exit(3)
		}
		os.Exit(0)
	case "hold":
		if _, err := lock(os.Args[1]); err != nil {
			fmt.Println(err)
			os.Exit(3)
		}
		fmt.Println("held")
		io.Copy(io.Discard, os.Stdin) // until killed
		os.Exit(0)
	}
}

func fndinstallHostileWrite(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

func fndinstallHostileHas(t *testing.T, path, want string) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil || string(b) != want {
		t.Errorf("%s holds %.60q (%d bytes), %v; want %.60q (%d bytes)", filepath.Base(path), b, len(b), err, want, len(want))
	}
}

func fndinstallHostileNames(t *testing.T, dir string, want ...string) {
	t.Helper()
	list, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, e := range list {
		got = append(got, e.Name())
	}
	if !slices.Equal(got, want) {
		t.Errorf("the folder holds %q, want %q", got, want)
	}
}

func fndinstallHostileUnixOnly(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("needs a Unix system")
	}
}

func fndinstallHostileLink(t *testing.T, to, at string) {
	t.Helper()
	if err := os.Symlink(to, at); err != nil {
		t.Skip("can't make links here: ", err)
	}
}

// fndinstallHostileMakers builds a little program around the real unit() and
// plist(), as each compiles on one system only. So both are tested everywhere.
func fndinstallHostileMakers(t *testing.T) func(kind string, args ...string) string {
	t.Helper()
	tool, err := exec.LookPath("go")
	if err != nil {
		t.Skip("needs the go tool")
	}
	var src bytes.Buffer
	src.WriteString(`package main
import ("bytes"; "encoding/json"; "encoding/xml"; "fmt"; "os"; "strings")
func main() {
	var a [][]byte
	if err := json.NewDecoder(os.Stdin).Decode(&a); err != nil { panic(err) }
	s := make([]string, len(a))
	for i := range a { s[i] = string(a[i]) }
	if os.Args[1] == "unit" { os.Stdout.Write(unit(s[0], s[1])) } else { os.Stdout.Write(plist(s[0], s[1], s[2], s[3])) }
}
`)
	for _, part := range []struct{ file, fn string }{{"install.go", ""}, {"install_darwin.go", "plist"}, {"install_linux.go", "unit"}} {
		set := token.NewFileSet()
		f, err := parser.ParseFile(set, part.file, nil, 0)
		if errors.Is(err, fs.ErrNotExist) {
			t.Skip("needs the source: ", err)
		}
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range f.Decls {
			keep := false
			switch d := d.(type) {
			case *ast.GenDecl:
				keep = d.Tok == token.CONST && part.fn != "unit" // Linux and macOS share names
			case *ast.FuncDecl:
				keep = d.Name.Name == part.fn
			}
			if keep {
				format.Node(&src, set, d)
				src.WriteString("\n")
			}
		}
	}
	dir := t.TempDir()
	fndinstallHostileWrite(t, filepath.Join(dir, "main.go"), src.String(), 0o600)
	program := filepath.Join(dir, "makers.exe")
	build := exec.Command(tool, "build", "-o", program, "main.go")
	build.Dir = dir
	build.Env = append(os.Environ(), "GOFLAGS=", "GOWORK=off", "GOPROXY=off", "GOTOOLCHAIN=local", "CGO_ENABLED=0", "GOOS="+runtime.GOOS, "GOARCH="+runtime.GOARCH)
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("unit() and plist() don't build by themselves (do they need a new helper here?): %v\n%s", err, out)
	}
	return func(kind string, args ...string) string {
		t.Helper()
		raw := make([][]byte, len(args))
		for i, a := range args {
			raw[i] = []byte(a)
		}
		in, _ := json.Marshal(raw)
		c := exec.Command(program, kind)
		c.Stdin = bytes.NewReader(in)
		out, err := c.Output()
		if err != nil {
			t.Fatalf("%s(%.200q): %v", kind, args, err)
		}
		return string(out)
	}
}

// fndinstallHostileSystemd reads a command as systemd does (systemd.service(5),
// "Command lines"), and refuses whatever systemd would replace or not accept.
func fndinstallHostileSystemd(line string) ([]string, error) {
	var words []string
	var word strings.Builder
	quote, inWord := byte(0), false
	for i := 0; i < len(line); i++ {
		c := line[i]
		next := byte(0)
		if i+1 < len(line) {
			next = line[i+1]
		}
		switch {
		case c == '\\':
			if next == 0 || !strings.ContainsRune(`\"'`, rune(next)) {
				return nil, fmt.Errorf("escape \\%c at %d", next, i)
			}
			word.WriteByte(next)
			i++
		case c == '%' || c == '$':
			if next != c {
				return nil, fmt.Errorf("systemd would fill in %c%c at %d", c, next, i)
			}
			word.WriteByte(c)
			i++
		case quote != 0 && c == quote:
			quote = 0
		case quote == 0 && (c == '"' || c == '\''):
			quote, inWord = c, true
		case quote == 0 && (c == ' ' || c == '\t'):
			if inWord {
				words = append(words, word.String())
				word.Reset()
				inWord = false
			}
			continue
		default:
			word.WriteByte(c)
		}
		inWord = true
	}
	if quote != 0 {
		return nil, errors.New("a quote is left open")
	}
	if inWord {
		words = append(words, word.String())
	}
	return words, nil
}

// fndinstallHostileUnit checks that the site ends up as one whole argument, and
// changes nothing else in the unit.
func fndinstallHostileUnit(plain, made, site string) error {
	const start = "ExecStart="
	var rest [2][]string
	var run []string
	for i, text := range []string{plain, made} {
		for _, l := range strings.Split(text, "\n") {
			if !strings.HasPrefix(l, start) {
				rest[i] = append(rest[i], l)
			} else if i == 1 {
				run = append(run, strings.TrimPrefix(l, start))
			}
		}
	}
	if !slices.Equal(rest[0], rest[1]) {
		return fmt.Errorf("site %.200q changes other lines:\n%.2000s", site, made)
	}
	if len(run) != 1 {
		return fmt.Errorf("site %.200q: %d ExecStart lines", site, len(run))
	}
	want := []string{"/usr/local/bin/speedtest-finder", "run", "-dir=/var/lib/speedtest-finder", "-site=" + site}
	got, err := fndinstallHostileSystemd(run[0])
	if err != nil || !slices.Equal(got, want) {
		return fmt.Errorf("site %.200q: systemd would run %.400q, %v", site, got, err)
	}
	return nil
}

// fndinstallHostilePlist reads the one dictionary in a property list. Arrays
// come out as their strings, and true as "true".
func fndinstallHostilePlist(text string) (map[string][]string, error) {
	all := map[string][]string{}
	d := xml.NewDecoder(strings.NewReader(text))
	var path []string
	key, chars := "", ""
	for {
		tok, err := d.Token()
		if err == io.EOF {
			return all, nil
		}
		if err != nil {
			return nil, err
		}
		switch tok := tok.(type) {
		case xml.StartElement:
			path = append(path, tok.Name.Local)
			chars = ""
		case xml.CharData:
			chars += string(tok)
		case xml.EndElement:
			switch at := strings.Join(path, "/"); at {
			case "plist/dict/key":
				key = chars
				if _, twice := all[key]; twice {
					return nil, fmt.Errorf("%q is there twice", key)
				}
				all[key] = nil
			case "plist/dict/string", "plist/dict/array/string":
				all[key] = append(all[key], chars)
			case "plist/dict/true":
				all[key] = []string{"true"}
			case "plist", "plist/dict", "plist/dict/array":
			default:
				return nil, fmt.Errorf("unexpected %s", at)
			}
			path = path[:len(path)-1]
		}
	}
}

func fndinstallHostileSamePlist(made, program, account, dir, site string) error {
	const log = "/Library/Logs/speedtest-finder.log"
	want := map[string][]string{
		"Label":             {"com.github.gadgetusaf.speedtest-finder"},
		"UserName":          {account},
		"ProgramArguments":  {program, "run", "-dir=" + dir, "-site=" + site},
		"RunAtLoad":         {"true"},
		"KeepAlive":         {"true"},
		"StandardOutPath":   {log},
		"StandardErrorPath": {log},
	}
	got, err := fndinstallHostilePlist(made)
	if err != nil {
		return fmt.Errorf("account %.100q, dir %.100q, site %.100q: %w", account, dir, site, err)
	}
	for k, v := range want {
		if !slices.Equal(got[k], v) {
			return fmt.Errorf("%s is %.300q, want %.300q", k, got[k], v)
		}
	}
	if len(got) != len(want) {
		return fmt.Errorf("site %.100q: %d keys, want %d", site, len(got), len(want))
	}
	return nil
}

// fndinstallHostileAccepts says if the command line takes the site. An export
// of an empty folder is harmless, and stops right after that check.
func fndinstallHostileAccepts(t *testing.T, dir, site string) bool {
	t.Helper()
	err := start([]string{"export", "-dir=" + dir, "-site=" + site})
	switch {
	case err == nil:
		t.Fatalf("site %q: exported nothing without an error", site)
	case err.Error() == "nothing recorded yet":
		return true
	case err.Error() != fmt.Sprintf("%q isn't a web address", site):
		t.Fatalf("site %q: %v", site, err)
	}
	return false
}

func TestHostileServiceFiles_fndinstall(t *testing.T) {
	makers := fndinstallHostileMakers(t)
	const program = "/usr/local/bin/speedtest-finder"

	plain := makers("unit", program, "")
	for _, c := range []struct{ name, site string }{
		{"specifiers", "https://example.com/%h/%n%"},
		{"variables", "https://example.com/${HOME}/$PATH$"},
		{"closing the quote", `https://example.com/" "-dir=/etc" "`},
		{"backslashes at the end", `https://example.com/a\\\`},
		{"emoji and right-to-left", "https://xn--e1afmkfd.example/🏠/\u202eשלום/e\u0301"},
	} {
		t.Run("unit/"+c.name, func(t *testing.T) {
			if err := fndinstallHostileUnit(plain, makers("unit", program, c.site), c.site); err != nil {
				t.Error(err)
			}
		})
	}
	t.Run("unit/line break after a #", func(t *testing.T) {
		const site = "https://example.com/#\nUser=root\n#"
		if !fndinstallHostileAccepts(t, t.TempDir(), site) {
			return
		}
		if err := fndinstallHostileUnit(plain, makers("unit", program, site), site); err != nil {
			t.Error(err)
		}
	})
	// The unit has no way to hold a line break, so the command line is the guard.
	t.Run("unit/any accepted site is one argument", func(t *testing.T) {
		r := rand.New(rand.NewPCG(7, 11))
		parts := []string{`"`, `\`, "%", "$", "'", " ", ";", "\n", "\r", "\t", "\x00", "\x7f", "é", "🏠", "{", "}", "a", "[Service]", "User=root", "?", "&", "%20"}
		dir := t.TempDir()
		accepted, refused := 0, 0
		for accepted < 60 {
			site := "https://example.com/?"
			for range 1 + r.IntN(8) {
				site += parts[r.IntN(len(parts))]
			}
			if !fndinstallHostileAccepts(t, dir, site) {
				refused++
				continue
			}
			accepted++
			if err := fndinstallHostileUnit(plain, makers("unit", program, site), site); err != nil {
				t.Fatal(err)
			}
		}
		if refused == 0 {
			t.Error("line breaks were never refused")
		}
	})

	for _, c := range []struct{ name, account, dir, site string }{
		{"closing the tag", "pat", "/Users/pat", "https://example.com/</string><string>-dir=/etc</string>"},
		{"account with tags", "pat</string><key>Program</key><string>/bin/sh", "/Users/pat", "https://example.com/"},
		{"formatting verbs", "%s%[4]s", "/Users/%d%!", "https://example.com/%[1]s%20%"},
		{"emoji, right-to-left and accents", "zoe\u0308", "/Users/🏠/\u202eשלום", "https://example.com/é/e\u0301"},
	} {
		t.Run("plist/"+c.name, func(t *testing.T) {
			if err := fndinstallHostileSamePlist(makers("plist", program, c.account, c.dir, c.site), program, c.account, c.dir, c.site); err != nil {
				t.Error(err)
			}
		})
	}
	// XML can't hold these at all. One of them mustn't make the whole file useless.
	t.Run("plist/bytes that XML forbids", func(t *testing.T) {
		made := makers("plist", program, "pat", "/Users/a\x00b\x1bc\xffd\ufffee", "https://example.com/")
		const bad = "\ufffd"
		if err := fndinstallHostileSamePlist(made, program, "pat", "/Users/a"+bad+"b"+bad+"c"+bad+"d"+bad+"e", "https://example.com/"); err != nil {
			t.Error(err)
		}
	})
	t.Run("plist/any text comes back whole", func(t *testing.T) {
		r := rand.New(rand.NewPCG(3, 5))
		parts := []string{"<", ">", "&", `"`, "'", "\n", "\r", "\t", " ", "%", "]]>", "<!--", "&#0;", "</dict>", "🏠", "\u2028", "a", "\\"}
		text := func() (s string) {
			for range 1 + r.IntN(10) {
				s += parts[r.IntN(len(parts))]
			}
			return s
		}
		for range 60 {
			path, account, dir, site := "/"+text(), text(), text(), text()
			if err := fndinstallHostileSamePlist(makers("plist", path, account, dir, site), path, account, dir, site); err != nil {
				t.Fatal(err)
			}
		}
	})
}

// What passes here ends up in a file that an administrator's system runs.
func TestHostileSites_fndinstall(t *testing.T) {
	for _, c := range []struct {
		name  string
		sites []string
	}{
		{"a line for the service file", []string{"https://example.com/\nUser=root", "https://example.com/\r\nUser=root", "https://example.com/\x00", "https://example.com/\x7f"}},
		{"not the web", []string{"file:///etc/passwd", "file://example.com/x", "javascript:alert(1)", "ftp://example.com/"}},
		{"no server named", []string{"https://", "https:///healthz", "https:example.com", "http:/example.com"}},
		{"no scheme", []string{"example.com", "//example.com/healthz", "example.com:8080/x", "-dir=/etc", " "}},
		{"broken server names", []string{"https://exa mple.com/", "https://[::1/", "https://example.com:port/", "https://example.com:-1/", "https://%zz/"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			for _, site := range c.sites {
				if fndinstallHostileAccepts(t, dir, site) {
					t.Errorf("%q is accepted", site)
				}
			}
		})
	}
}

func TestHostileCopyProgram_fndinstall(t *testing.T) {
	const oldProgram, newProgram = "old program", "\x7fELF\x00\r\n\x1a\xff new program"
	setup := func(t *testing.T) (dir, from, to string) {
		dir = t.TempDir()
		from, to = filepath.Join(dir, "download"), filepath.Join(dir, "finder")
		fndinstallHostileWrite(t, from, newProgram, 0o600)
		return dir, from, to
	}
	executable := func(t *testing.T, path string) {
		t.Helper()
		if runtime.GOOS == "windows" {
			return
		}
		info, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		if !info.Mode().IsRegular() || info.Mode().Perm()&0o500 != 0o500 || info.Mode().Perm()&0o022 != 0 {
			t.Errorf("mode %v, want a plain program that only its owner can change", info.Mode())
		}
	}

	t.Run("source is a folder", func(t *testing.T) {
		dir, _, to := setup(t)
		fndinstallHostileWrite(t, to, oldProgram, 0o755)
		if err := copyProgram(dir, to); err == nil {
			t.Error("copied a folder")
		}
		fndinstallHostileHas(t, to, oldProgram)
		fndinstallHostileNames(t, dir, "download", "finder")
	})
	t.Run("source is gone", func(t *testing.T) {
		dir, from, to := setup(t)
		fndinstallHostileWrite(t, to, oldProgram, 0o755)
		if err := copyProgram(from+"-moved", to); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("error %v, want one that says it doesn't exist", err)
		}
		fndinstallHostileHas(t, to, oldProgram)
		fndinstallHostileNames(t, dir, "download", "finder")
	})
	t.Run("a file where the folder should be", func(t *testing.T) {
		dir, from, _ := setup(t)
		bin := filepath.Join(dir, "bin")
		fndinstallHostileWrite(t, bin, "not a folder", 0o600)
		if err := copyProgram(from, filepath.Join(bin, "finder")); err == nil {
			t.Error("no error")
		}
		fndinstallHostileHas(t, bin, "not a folder")
	})
	t.Run("a folder where the program should be", func(t *testing.T) {
		_, from, to := setup(t)
		if err := os.Mkdir(to, 0o755); err != nil {
			t.Fatal(err)
		}
		fndinstallHostileWrite(t, filepath.Join(to, "photo"), "precious", 0o600)
		if err := copyProgram(from, to); err == nil {
			t.Error("no error")
		}
		fndinstallHostileHas(t, filepath.Join(to, "photo"), "precious")
	})
	t.Run("link to another program", func(t *testing.T) {
		dir, from, to := setup(t)
		other := filepath.Join(dir, "other")
		fndinstallHostileWrite(t, other, "another program", 0o755)
		fndinstallHostileLink(t, other, to)
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		fndinstallHostileHas(t, other, "another program")
		fndinstallHostileHas(t, to, newProgram)
		executable(t, to)
	})
	t.Run("link to nothing", func(t *testing.T) {
		dir, from, to := setup(t)
		fndinstallHostileLink(t, filepath.Join(dir, "nothing"), to)
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		fndinstallHostileHas(t, to, newProgram)
		fndinstallHostileNames(t, dir, "download", "finder")
	})
	t.Run("link to the source", func(t *testing.T) {
		_, from, to := setup(t)
		fndinstallHostileLink(t, from, to)
		// It is installed already, so nothing may change.
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		fndinstallHostileHas(t, from, newProgram)
		if target, err := os.Readlink(to); err != nil || target != from {
			t.Errorf("the link is now %q, %v", target, err)
		}
	})
	t.Run("longer leftover of a crashed install", func(t *testing.T) {
		dir, from, to := setup(t)
		fndinstallHostileWrite(t, to+".new", strings.Repeat("half a program ", 1000), 0o755)
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		fndinstallHostileHas(t, to, newProgram)
		fndinstallHostileNames(t, dir, "download", "finder")
	})
	t.Run("read-only old program", func(t *testing.T) {
		fndinstallHostileUnixOnly(t)
		_, from, to := setup(t)
		fndinstallHostileWrite(t, to, oldProgram, 0o444)
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		fndinstallHostileHas(t, to, newProgram)
		executable(t, to)
	})
	t.Run("old program still open", func(t *testing.T) {
		fndinstallHostileUnixOnly(t)
		_, from, to := setup(t)
		fndinstallHostileWrite(t, to, oldProgram, 0o755)
		f, err := os.Open(to)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if err := copyProgram(from, to); err != nil {
			t.Fatal(err)
		}
		if b, err := io.ReadAll(f); err != nil || string(b) != oldProgram {
			t.Errorf("the running program turned into %q, %v", b, err)
		}
	})
	t.Run("folder that can't be written", func(t *testing.T) {
		fndinstallHostileUnixOnly(t)
		if os.Geteuid() == 0 {
			t.Skip("root can write anywhere")
		}
		dir, from, to := setup(t)
		fndinstallHostileWrite(t, to, oldProgram, 0o755)
		os.Chmod(dir, 0o500)
		defer os.Chmod(dir, 0o700)
		if err := copyProgram(from, to); !errors.Is(err, fs.ErrPermission) {
			t.Errorf("error %v, want one about permission", err)
		}
		fndinstallHostileHas(t, to, oldProgram)
	})
	t.Run("storage fills up halfway", func(t *testing.T) {
		fndinstallHostileUnixOnly(t)
		_, from, to := setup(t)
		fndinstallHostileWrite(t, from, strings.Repeat("x", 1<<20), 0o755)
		fndinstallHostileWrite(t, to, oldProgram, 0o755)
		c := exec.Command("/bin/sh", "-c", `ulimit -f 64 && exec "$0" "$@"`, os.Args[0], from, to)
		c.Env = append(os.Environ(), fndinstallHostileEnv+"=copy")
		out, err := c.CombinedOutput()
		if err == nil || !strings.Contains(string(out), "file too large") {
			t.Errorf("said %q, %v; want the write's own error", out, err)
		}
		fndinstallHostileHas(t, to, oldProgram)
	})
	t.Run("strict umask", func(t *testing.T) {
		fndinstallHostileUnixOnly(t)
		_, from, to := setup(t)
		c := exec.Command("/bin/sh", "-c", `umask 077 && exec "$0" "$@"`, os.Args[0], from, to)
		c.Env = append(os.Environ(), fndinstallHostileEnv+"=copy")
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("%s, %v", out, err)
		}
		info, err := os.Stat(to)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o755 {
			t.Errorf("mode %v, want -rwxr-xr-x", info.Mode())
		}
	})
}

func TestHostileLock_fndinstall(t *testing.T) {
	hold := func(t *testing.T, path string) func() {
		t.Helper()
		unlock, err := lock(path)
		if err != nil {
			t.Fatal(err)
		}
		return unlock
	}

	t.Run("the folder is a file", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "finder")
		fndinstallHostileWrite(t, path, "a file", 0o600)
		if running(path) {
			t.Error("something runs in a file")
		}
		fndinstallHostileHas(t, path, "a file")
	})
	t.Run("folder names that can't exist", func(t *testing.T) {
		for _, dir := range []string{"a\x00b", strings.Repeat("x", 5000), filepath.Join(t.TempDir(), "no", "such", "folder")} {
			if running(dir) {
				t.Errorf("something runs in %.40q", dir)
			}
			if _, err := os.Stat(dir); err == nil {
				t.Errorf("%.40q was made", dir)
			}
		}
	})
	t.Run("lock is a link to nothing", func(t *testing.T) {
		dir := t.TempDir()
		fndinstallHostileLink(t, filepath.Join(dir, "elsewhere"), filepath.Join(dir, "lock"))
		if running(dir) {
			t.Error("running")
		}
		fndinstallHostileNames(t, dir, "lock")
	})
	t.Run("leftover lock with something in it", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "lock")
		fndinstallHostileWrite(t, path, "pid 1\x00\xff", 0o600)
		if running(dir) {
			t.Error("a leftover file counts as a running finder")
		}
		fndinstallHostileHas(t, path, "pid 1\x00\xff")
	})
	t.Run("asking again and again doesn't let go", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "lock")
		unlock := hold(t, path)
		for i := range 200 {
			if !running(dir) {
				t.Fatalf("not running at question %d", i+1)
			}
			if again, err := lock(path); err == nil || again != nil {
				t.Fatalf("attempt %d got the lock", i+1)
			}
		}
		unlock()
		for i := range 200 {
			if running(dir) {
				t.Fatalf("still running at question %d after it stopped", i+1)
			}
		}
	})
	t.Run("the same folder by other names", func(t *testing.T) {
		top := t.TempDir()
		dir, link := filepath.Join(top, "real"), filepath.Join(top, "link")
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		fndinstallHostileLink(t, dir, link)
		defer hold(t, filepath.Join(dir, "lock"))()
		for _, name := range []string{link, dir + "/../real/.", link + "//"} {
			if !running(name) {
				t.Errorf("not running in %s", strings.TrimPrefix(name, top))
			}
		}
	})
	t.Run("many at once", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "lock")
		for round := range 20 {
			var all sync.WaitGroup
			got := make(chan func(), 16)
			for range cap(got) {
				all.Go(func() {
					if unlock, err := lock(path); err == nil {
						got <- unlock
					}
				})
			}
			all.Wait()
			if len(got) != 1 {
				t.Fatalf("round %d: %d finders got the lock", round, len(got))
			}
			(<-got)()
		}
	})
	t.Run("the other finder is killed", func(t *testing.T) {
		dir := t.TempDir()
		c := exec.Command(os.Args[0], filepath.Join(dir, "lock"))
		c.Env = append(os.Environ(), fndinstallHostileEnv+"=hold")
		stdin, err := c.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		defer stdin.Close()
		stdout, err := c.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		said := make([]byte, 5)
		io.ReadFull(stdout, said)
		held := running(dir)
		c.Process.Kill()
		c.Wait()
		if string(said) != "held\n" || !held {
			t.Errorf("before: said %q, running %v", said, held)
		}
		if running(dir) {
			t.Error("still running after it was killed")
		}
	})
	t.Run("a program it started doesn't keep the lock", func(t *testing.T) {
		fndinstallHostileUnixOnly(t)
		dir := t.TempDir()
		unlock := hold(t, filepath.Join(dir, "lock"))
		c := exec.Command("/bin/cat")
		stdin, err := c.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		unlock()
		if running(dir) {
			t.Error("still running while its child lives")
		}
		stdin.Close()
		c.Wait()
	})
}

func TestHostileCommand_fndinstall(t *testing.T) {
	fndinstallHostileUnixOnly(t)
	t.Run("complaint in both outputs with junk around it", func(t *testing.T) {
		err := command("/bin/sh", "-c", `printf '\n\t Load failed: 5\n'; printf '%%s \377 \n\n' >&2; exit 7`)
		if want := "sh: exit status 7: Load failed: 5\n%s \xff"; err == nil || err.Error() != want {
			t.Errorf("got %q, want %q", err, want)
		}
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 7 {
			t.Errorf("the exit code is lost: %v", err)
		}
	})
	t.Run("arguments aren't for a shell", func(t *testing.T) {
		dir := t.TempDir()
		args := []string{"$HOME", "`touch x`", "; exit 0", "", "a  b", "*"}
		err := command("/bin/sh", append([]string{"-c", `cd "$0" && printf '[%s]' "$@"; exit 1`, dir}, args...)...)
		if want := "sh: exit status 1: [$HOME][`touch x`][; exit 0][][a  b][*]"; err == nil || err.Error() != want {
			t.Errorf("got %q, want %q", err, want)
		}
		fndinstallHostileNames(t, dir)
	})
	t.Run("no such tool", func(t *testing.T) {
		err := command(filepath.Join(t.TempDir(), "launchctl"), "print")
		if !errors.Is(err, fs.ErrNotExist) || !strings.HasPrefix(err.Error(), "launchctl: ") {
			t.Errorf("got %v", err)
		}
	})
}

// Where the installed one keeps things may not depend on who runs it, or how.
func TestHostileSurroundings_fndinstall(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("its folders come from the environment")
	}
	t.Run("misleading variables", func(t *testing.T) {
		want := "/var/lib/speedtest-finder"
		if runtime.GOOS == "darwin" {
			me, err := user.Current()
			if err != nil || me.Uid == "0" {
				t.Skip("needs an ordinary user")
			}
			t.Setenv("SUDO_USER", me.Username)
			want = me.HomeDir + "/Library/Application Support/speedtest-finder"
		}
		for _, name := range []string{"HOME", "FINDER_DIR", "XDG_CONFIG_HOME", "TMPDIR", "USER", "LOGNAME"} {
			t.Setenv(name, "/evil")
		}
		if dir, err := installedDir(); err != nil || dir != want {
			t.Errorf("results in %q, %v; want %q", dir, err, want)
		}
		if program, err := programPath(); err != nil || program != "/usr/local/bin/speedtest-finder" {
			t.Errorf("program at %q, %v", program, err)
		}
	})
	for _, c := range []struct{ name, account string }{
		{"sudo by nobody", ""},
		{"sudo by root", "root"},
		{"sudo by a path", "../../etc"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if runtime.GOOS != "darwin" {
				t.Skip("only macOS runs it as the person who installed it")
			}
			t.Setenv("SUDO_USER", c.account)
			dir, err := installedDir()
			if want := "run this with sudo from your own account, so the finder can run as you"; dir != "" || err == nil || err.Error() != want {
				t.Errorf("SUDO_USER=%q: %q, %v; want %q", c.account, dir, err, want)
			}
		})
	}
}
