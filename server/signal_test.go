package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestSignalShortcut(t *testing.T) {
	const good = "https://www.icloud.com/shortcuts/0a1b2c3d4e5f60718293a4b5c6d7e8f9"
	files := realPage(t)
	c := Config{SignalShortcut: "  " + good + "\n"}
	if err := c.tidyBrand(); err != nil || c.SignalShortcut != good {
		t.Fatalf("%q: %v", c.SignalShortcut, err)
	}
	if _, _, body := serve(t, c, files).do("GET", "/", nil); !strings.Contains(body, `name="signal-shortcut" content="`+good+`"`) {
		t.Error("the page doesn't know the shortcut")
	}
	for _, bad := range []string{
		"http://www.icloud.com/shortcuts/abc", "https://icloud.com/shortcuts/abc", "https://www.icloud.com.evil.example/shortcuts/abc",
		"https://www.icloud.com@evil.example/shortcuts/abc", "https://www.icloud.com/shortcuts/", "https://www.icloud.com/other/abc",
		"https://www.icloud.com/shortcuts/../x", "https://www.icloud.com/shortcuts/a?b", `https://www.icloud.com/shortcuts/a"><script>`,
		"https://www.icloud.com/shortcuts/a\nb", "javascript:alert(1)", "x https://www.icloud.com/shortcuts/abc",
	} {
		c := Config{SignalShortcut: bad}
		if err := c.tidyBrand(); err == nil || !strings.Contains(err.Error(), "-signal-shortcut must be") {
			t.Errorf("%q: %v", bad, err)
		}
	}
	// Escaped even if something other than main made the settings.
	if page := string(brandPage([]byte(signalTag), Config{SignalShortcut: `"><b>`})); strings.Contains(page, "<b>") {
		t.Errorf("not escaped: %s", page)
	}
}

// The program itself must refuse to start, and say why.
func TestSignalShortcutStopsMain(t *testing.T) {
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestHostile_srvhandlerHostileMain$") // runs main
	cmd.Env = append(os.Environ(), `SRVHANDLER_HOSTILE_ARGS=["-signal-shortcut=https://example.com/x","-addr=127.0.0.1:0"]`)
	if out, err := cmd.CombinedOutput(); err == nil || !strings.Contains(string(out), "-signal-shortcut must be the iCloud link") {
		t.Errorf("%v: %s", err, out)
	}
}
