//go:build darwin || linux

package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// Only root can give files to someone else. This checks that anyone's own stay theirs, and that
// a link isn't followed out of the folder.
func TestGivesFilesBack(t *testing.T) {
	dir, outside := t.TempDir(), filepath.Join(t.TempDir(), "none")
	if err := os.WriteFile(filepath.Join(dir, logName), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, nowName)); err != nil {
		t.Fatal(err)
	}
	if err := handOver(dir, giveBack); err != nil {
		t.Error(err)
	}
	folder, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{logName, nowName} {
		file, err := os.Lstat(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		f, d := file.Sys().(*syscall.Stat_t), folder.Sys().(*syscall.Stat_t)
		if f.Uid != d.Uid || f.Gid != d.Gid {
			t.Errorf("%s is %d:%d, and the folder %d:%d", name, f.Uid, f.Gid, d.Uid, d.Gid)
		}
	}
}
