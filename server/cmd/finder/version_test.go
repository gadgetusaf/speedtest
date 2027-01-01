package main

import (
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"speedtest/version"
)

const aCommit = "f767f74b8e5d1c2a3948576f6e5d4c3b2a190807"

func setVersion(t *testing.T, commit, date string) {
	c, d := version.Commit, version.Date
	t.Cleanup(func() { version.Commit, version.Date = c, d })
	version.Commit, version.Date = commit, date
}

func TestVersionCommandAndReport(t *testing.T) {
	setVersion(t, aCommit, "2027-03-04")
	if out, err := fndlagHostileStart(t, "version"); err != nil || !strings.HasPrefix(out, "finder f767f74 from March 4, 2027, commit "+aCommit+", built with go") {
		t.Errorf("%q, %v", out, err)
	}
	if out, err := fndlagHostileStart(t, "report", "-dir", t.TempDir()); err != nil || !strings.HasSuffix(out, "\nVersion that made this report: f767f74 from March 4, 2027.\n") {
		t.Errorf("%q, %v", out, err)
	}
	setVersion(t, "", "")
	if out, err := fndlagHostileStart(t, "version"); err != nil || !strings.HasPrefix(out, "finder development build, built with go") {
		t.Errorf("%q, %v", out, err)
	}
}

func TestPairedSiteGetsTheVersionsDate(t *testing.T) {
	for _, commit := range []string{aCommit, ""} {
		setVersion(t, commit, "2027-03-04")
		synctest.Test(t, func(t *testing.T) {
			w := newPairWorld(t)
			w.start()
			defer w.stop()
			w.pass(time.Minute)
			var s map[string]any
			w.site.read(t, w.k, "state", &s)
			if day, there := s["finder"]; there != (commit != "") || there && day != "2027-03-04" {
				t.Errorf("commit %q: %v", commit, s)
			}
			if len(w.site.bodies["state"]) != smallPlain+sealExtra {
				t.Error("the state's size tells something")
			}
		})
	}
}
