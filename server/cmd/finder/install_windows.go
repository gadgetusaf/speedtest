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

const runKey = `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`

// An administrator installs it for the computer: it starts with Windows, in task_windows.go.
// Anyone else installs it for themselves, and it runs while they are logged in.
var afterwards = func() string {
	if elevated() {
		return "It also runs while nobody is logged in. See what it found, in a PowerShell opened as administrator, with: finder report"
	}
	return "It runs while you are logged in. To have it always run, install it again in a PowerShell opened as administrator.\nSee what it found with: finder report"
}()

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
	if !elevated() && forComputer() {
		return errors.New("an administrator installed the finder for this computer: open PowerShell as administrator to replace or remove it")
	}
	return apart(self, program)
}

func turnPath() string { return filepath.Join(os.TempDir(), service+".install") }

func installedDir() (string, error) {
	if elevated() {
		return sharedDir()
	}
	return defaultDir()
}

func programPath() (string, error) {
	if elevated() {
		return sharedProgram()
	}
	return ownProgram()
}

func ownProgram() (string, error) {
	base, err := os.UserCacheDir() // AppData\Local
	return filepath.Join(base, "Programs", service, service+".exe"), err
}

func begin(program, site string, more ...string) error {
	if elevated() {
		return beginTask(program, site, more...)
	}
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
	if elevated() {
		if err := endTask(); err != nil { // before it stops, or it would be started again
			return err
		}
	}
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
	exec.Command("taskkill", "/F", "/IM", filepath.Base(program), "/FI", fmt.Sprintf("PID ne %d", os.Getpid())).Run()
	if err := free(program); err != nil || !elevated() {
		return err
	}
	// One that this person installed without admin rights is replaced or removed too.
	own, err := ownProgram()
	if err != nil {
		return nil // the system itself has no such folder
	}
	if err := free(own); err != nil {
		return err
	}
	if err := os.Remove(own); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// free waits until a program can be replaced, as Windows keeps the file busy for a moment.
func free(program string) error {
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
func elsewhere() error {
	if forComputer() && !elevated() {
		return errors.New("the installed finder keeps its results private: " + asAdmin + " to see them")
	}
	return nil
}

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
