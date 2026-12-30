package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const (
	runKey     = `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`
	afterwards = "It runs while you are logged in. See what it found with: finder report"
)

// allowed must refuse before anything is changed.
func allowed() error {
	program, err := programPath()
	if err != nil {
		return err
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	return apart(self, program)
}

func turnPath() string { return filepath.Join(os.TempDir(), service+".install") }

func installedDir() (string, error) { return defaultDir() }

func programPath() (string, error) {
	base, err := os.UserCacheDir() // AppData\Local
	return filepath.Join(base, "Programs", service, service+".exe"), err
}

func begin(program, site string, more ...string) error {
	args := []string{"background"}
	if site != "" {
		args = append(args, "-site="+site)
	}
	args = append(args, more...)
	line := syscall.EscapeArg(program)
	if !strings.HasPrefix(line, `"`) {
		line = `"` + line + `"` // Windows would try every part of a path with spaces
	}
	for _, a := range args {
		line += " " + syscall.EscapeArg(a)
	}
	if err := command("reg", "add", runKey, "/v", service, "/t", "REG_SZ", "/d", line, "/f"); err != nil {
		return err
	}
	return command(program, args...)
}

func end() error {
	if exec.Command("reg", "query", runKey, "/v", service).Run() == nil {
		if err := command("reg", "delete", runKey, "/v", service, "/f"); err != nil {
			return err
		}
	}
	program, err := programPath()
	if err != nil {
		return err
	}
	// It has no window to close. At most a minute of results is lost.
	exec.Command("taskkill", "/F", "/IM", filepath.Base(program)).Run()
	// Windows keeps the file busy for a moment.
	for range 50 {
		f, err := os.OpenFile(program, os.O_WRONLY, 0)
		if err == nil {
			f.Close()
		}
		if err == nil || errors.Is(err, os.ErrNotExist) {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return errors.New("the installed finder is still running")
}

// elsewhere says where results are if this user can't see them.
func elsewhere() error { return nil }

// background starts "finder run" without a window, and returns.
func background(dir, site string, more ...string) error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	log, err := os.OpenFile(filepath.Join(dir, "finder.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer log.Close()
	args := []string{"run"}
	if site != "" {
		args = append(args, "-site="+site)
	}
	args = append(args, more...)
	c := exec.Command(self, args...)
	c.Stdout, c.Stderr = log, log
	const detached, newGroup = 0x8, 0x200
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: detached | newGroup}
	if err := c.Start(); err != nil {
		return fmt.Errorf("couldn't start in the background: %w", err)
	}
	return c.Process.Release()
}
