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
	"unsafe"
)

const runKey = `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`

// An administrator installs it for the computer: it starts with Windows, in task_windows.go.
// Anyone else installs it for themselves, and it runs while they are logged in.
var afterwards = func() string {
	if elevated() {
		return "It also runs while nobody is logged in. See what it found, in a PowerShell opened as administrator, with: finder report\n" +
			"A finder that another Windows account installed for itself isn't taken along, and still starts when that account logs in. Uninstall it from there."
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
	if own, err := ownProgram(); err == nil && elevated() { // that one is removed
		if err := apart(self, own); err != nil {
			return err
		}
	}
	return apart(self, program)
}

// mayRemove is allowed for uninstalling. Someone without admin rights may have installed one
// for themselves before an administrator did, and nobody else can remove that one.
func mayRemove() error {
	if own, err := ownProgram(); err == nil && !elevated() && exists(own) {
		self, err := os.Executable()
		if err != nil {
			return err
		}
		return apart(self, own)
	}
	return allowed()
}

// ownToo says if this administrator also has one from before, installed without admin rights.
func ownToo() bool {
	own, err := ownProgram()
	return err == nil && elevated() && exists(own)
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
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

// end deletes what starts the finder, which is also where its options are, only once its
// program can be replaced. If that fails, the finder starts again and keeps its options.
func end() error {
	program, err := programPath()
	if err != nil {
		return err
	}
	// One that this person installed without admin rights is replaced or removed too.
	own := ""
	failed := func(err error) error { return err }
	if elevated() {
		if own, err = ownProgram(); err != nil {
			own = "" // the system itself has no such folder
		}
		pauseTask(true) // or it would be started again
		failed = func(err error) error {
			pauseTask(false)
			return err
		}
	}
	// It has no window to close. At most a minute of results is lost.
	exec.Command("taskkill", "/F", "/IM", filepath.Base(program), "/FI", fmt.Sprintf("PID ne %d", os.Getpid())).Run()
	if err := free(program); err != nil {
		return failed(err)
	}
	if own != "" {
		if err := free(own); err != nil {
			return failed(err)
		}
	}
	if elevated() {
		if err := endTask(); err != nil {
			return failed(err)
		}
	}
	if exec.Command("reg", "query", runKey, "/v", service).Run() == nil {
		if err := command("reg", "delete", runKey, "/v", service, "/f"); err != nil {
			return err
		}
	}
	if own != "" {
		if err := os.Remove(own); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// another is the folder of a finder that end doesn't stop, and whose files begin takes along.
func another() string {
	base, err := os.UserConfigDir()
	if err != nil || !elevated() {
		return ""
	}
	if own, err := ownProgram(); err == nil && busy(own) {
		return "" // it is the one that this person installed, which end stops
	}
	return filepath.Join(base, service)
}

// free waits until a program can be replaced, as Windows keeps the file busy for a moment.
func free(program string) error {
	for range 50 {
		if !busy(program) {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("the installed finder's program can't be replaced or removed yet, as something still uses it, perhaps a virus scanner: %s", program)
}

// busy says if a program runs, or is in use in another way.
func busy(program string) bool {
	f, err := os.OpenFile(program, os.O_WRONLY, 0)
	if err == nil {
		f.Close()
	}
	return err != nil && !errors.Is(err, os.ErrNotExist)
}

// elsewhere says where results are if this user can't see them.
func elsewhere() error {
	if forComputer() && !elevated() {
		return errors.New("the installed finder keeps its results private: " + asAdmin + " to see them")
	}
	return nil
}

// leftBehind is the folder of an administrator's finder if this user can't read it. It stays
// after uninstalling.
func leftBehind() string {
	dir, err := sharedDir()
	if err != nil || elevated() {
		return ""
	}
	if _, err := os.Lstat(dir); err != nil {
		return ""
	}
	return dir
}

// typed is a command for the installed finder's results, as this person would type it.
func typed(command string) string {
	if elevated() {
		return os.Args[0] + " " + command + "   (in a PowerShell opened as administrator, like this one)"
	}
	if dir, err := defaultDir(); err == nil && forComputer() {
		command += " -dir=" + syscall.EscapeArg(dir) // without it, this would be about the administrator's
	}
	return os.Args[0] + " " + command
}

// savedOptions is what the finder that is installed now was given. What an administrator's
// gets must come from an administrator, and any program of a user can change the entry that
// starts one at login.
func savedOptions() (old, loose []string, err error) {
	if elevated() {
		options, sure, err := taskOptionsNow()
		if sure || err != nil {
			return options, nil, err
		}
		if options != nil {
			return nil, options, nil
		}
	}
	line, err := atLogin()
	if err != nil || line == "" {
		return nil, nil, err
	}
	words, err := splitCommand(line)
	if err == nil {
		words, err = afterRun(words)
	}
	if elevated() {
		return nil, words, nil
	}
	return words, nil, err
}

// atLogin is the command that starts this user's finder at login; "" if there is none.
func atLogin() (string, error) {
	path, err := syscall.UTF16PtrFromString(strings.TrimPrefix(runKey, `HKCU\`))
	if err != nil {
		return "", err
	}
	name, err := syscall.UTF16PtrFromString(service)
	if err != nil {
		return "", err
	}
	var key syscall.Handle
	if err := syscall.RegOpenKeyEx(syscall.HKEY_CURRENT_USER, path, 0, syscall.KEY_READ, &key); err != nil {
		return "", nil // no such entries at all
	}
	defer syscall.RegCloseKey(key)
	var kind uint32
	value := make([]uint16, 32<<10) // longer than any command can be
	size := uint32(len(value) * 2)
	err = syscall.RegQueryValueEx(key, name, nil, &kind, (*byte)(unsafe.Pointer(&value[0])), &size)
	if errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) {
		return "", nil
	}
	if err != nil || kind != syscall.REG_SZ {
		return "", errors.Join(err, errors.New("the entry that starts it at login can't be read"))
	}
	return syscall.UTF16ToString(value[:size/2]), nil
}

// splitCommand takes a command apart as Windows does.
func splitCommand(line string) (words []string, err error) {
	p, err := syscall.UTF16PtrFromString(line)
	if err != nil {
		return nil, err
	}
	var n int32
	list, err := syscall.CommandLineToArgv(p, &n)
	if err != nil {
		return nil, err
	}
	defer syscall.LocalFree(syscall.Handle(unsafe.Pointer(list)))
	for _, w := range list[:n] {
		words = append(words, syscall.UTF16ToString(w[:]))
	}
	return words, nil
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
