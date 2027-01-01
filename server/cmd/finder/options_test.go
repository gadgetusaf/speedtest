package main

import (
	"errors"
	"flag"
	"os"
	"slices"
	"strings"
	"testing"
)

// What is installed must be read back as it was given, on every system.
func TestReadsInstalledOptions(t *testing.T) {
	want := []string{`-site=https://example.com/?a=1&b=%20$HOME$$"x"<y>\\z'`, "-tests=4", "-monthly-gb=0.5", "-home", "-port=8000", "-no-router"}
	q := [][]string{append([]string{"/x", strings.TrimPrefix(want[0], "-site=")}, want[1:]...), {"/x", ""}}
	check := func(what string, got []string, err error, want []string) {
		t.Helper()
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("%s: %q, %v", what, got, err)
		}
	}
	units := fndinstallRulesAsk(t, "linux", "unit(q[0], q[1], q[2:]...)", q)
	got, err := unitOptions(units[0])
	check("Linux", got, err, want)
	got, err = unitOptions(units[1])
	check("Linux without any", got, err, nil)
	lists := fndinstallRulesAsk(t, "darwin", `plist(q[0], "me", "/Users/A run/x", q[1], q[2:]...)`, q)
	got, err = plistOptions(lists[0])
	check("macOS", got, err, want)
	got, err = plistOptions(lists[1])
	check("macOS without any", got, err, nil)

	task := func(user string) string {
		return "<UserId>" + user + "</UserId>\r\n<Arguments>" + wrapped(append([]string{`C:\\x`, "run"}, want...)) + "</Arguments>"
	}
	for text, trusted := range map[string]bool{
		task("S-1-5-19"): true, task("S-1-5-21-1"): false, task("S-1-5-19") + "<UserId>S-1-5-21-1</UserId>": false,
		strings.Join(strings.Split(task("S-1-5-19"), ""), "\x00"): true, // UTF-16
	} {
		got, sure, err := readTask(text, "S-1-5-19")
		check("Windows", got, err, want)
		if sure != trusted {
			t.Errorf("trusts it: %v, want %v", sure, trusted)
		}
	}
	for _, bad := range []string{"", "x", "<Arguments>service zz</Arguments>", "<Arguments>service 00</Arguments>"} {
		if _, _, err := readTask(bad, "x"); err == nil {
			t.Errorf("task %q: no complaint", bad)
		}
		if _, err := unitOptions(bad); err == nil {
			t.Errorf("unit %q: no complaint", bad)
		}
		if _, err := plistOptions(bad); err == nil {
			t.Errorf("plist %q: no complaint", bad)
		}
	}
}

func TestInstallingAgainKeepsOptions(t *testing.T) {
	old := []string{"-site=https://x.example/?a&b", "-tests=4", "-monthly-gb=5", "-home"}
	for name, c := range map[string]struct {
		old, loose, now []string
		given, fresh    bool
		use             []string
		say             []string // a part of each line
	}{
		"nothing before":       {},
		"the first with some":  {now: old, given: true},
		"none given":           {old: old, use: old, say: []string{"Keeping the options from before: '-site=https://x.example/?a&b' -tests=4 -monthly-gb=5 -home"}},
		"one from elsewhere":   {old: []string{"-tests=4", "-later=1"}, use: []string{"-tests=4"}, say: []string{"no option -later=1", "Keeping"}},
		"the same again":       {old: old, now: old, given: true},
		"the limit forgotten":  {old: old, now: []string{old[0], "-tests=6", "-monthly-gb=20", "-home"}, given: true, say: []string{"Changed: -tests=4 is now -tests=6", "Changed: -monthly-gb=5 is now -monthly-gb=20"}},
		"some dropped":         {old: old, now: []string{"-monthly-gb=5"}, given: true, say: []string{"Dropped, as it was used before but not given now: '-site=https://x.example/?a&b' -tests=4 -home", "link"}},
		"the usual said aloud": {old: []string{"-tests=4", "-monthly-gb=20"}, now: nil, given: true, say: []string{"now: -tests=4"}},
		"fresh":                {old: []string{"-no-router"}, fresh: true, say: []string{"Dropped"}},
		"not to be trusted":    {loose: []string{"-tests=4"}, say: []string{"They aren't kept"}},
	} {
		t.Run(name, func(t *testing.T) {
			use, say := renewed(c.old, c.loose, c.now, c.given, c.fresh)
			if !slices.Equal(use, c.use) || len(say) != len(c.say) {
				t.Fatalf("use %q, say %q", use, say)
			}
			for i, part := range c.say {
				if !strings.Contains(say[i], part) {
					t.Errorf("said %q, not %q", say[i], part)
				}
			}
		})
	}
}

// The older service goes before the new one is made, so its options must be read first.
func TestOptionsAreReadBeforeInstalling(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Skip("needs the source")
	}
	_, body, _ := strings.Cut(string(b), "\tcase \"install\":")
	read, use, install := strings.Index(body, "savedOptions()"), strings.Index(body, `start(append([]string{"install"}, use...))`), strings.Index(body, "install(*site, more...)")
	if read < 0 || use < read || install < use {
		t.Error(read, use, install)
	}
}

func TestOptionsWithoutACommand(t *testing.T) {
	for args, want := range map[string]string{
		"-site=https://x.example -tests=4": "finder run -site=...", "--site https://x.example": "finder run --site", "-bogus": "finder run -bogus", "-site=secret run": "finder run -site=...",
	} {
		_, _, err := fndlagRulesPrints(t, func() error { return start(strings.Fields(args)) })
		if err == nil || !strings.HasSuffix(err.Error(), want) || strings.Contains(err.Error(), "secret") {
			t.Errorf("%s: %v", args, err)
		}
	}
	for _, help := range []string{"-h", "-help", "--help"} {
		if _, _, err := fndlagRulesPrints(t, func() error { return start([]string{help}) }); !errors.Is(err, flag.ErrHelp) {
			t.Errorf("%s: %v", help, err)
		}
	}
	if _, _, err := fndlagRulesPrints(t, func() error { return start(nil) }); err != nil {
		t.Errorf("without anything: %v", err)
	}
}
