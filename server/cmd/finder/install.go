package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// Each system has its own way to start a program with the computer. These are in
// install_darwin.go, install_linux.go and install_windows.go:
//
//	allowed()              says why this user can't install, if so
//	mayRemove()            says why this user can't uninstall, if so
//	turnPath()             a file to lock, so that only one installs at a time
//	installedDir()         where the installed one keeps its results
//	programPath()          where the installed copy goes
//	begin(program, site, more...)  starts it with these options, now and with the computer
//	end()                  undoes begin; fine if there is nothing to undo
//	ownToo()               if end also removes one that isn't at programPath
//	another()              the folder of a finder that end doesn't stop and begin takes over; "" if none
//	savedOptions()         what the one installed now was given, and what can't be trusted
//	typed(command)         a command for its results, with admin rights if those need them
//	leftBehind()           where its files are if this user can't read them
//	afterwards             how to see results, and anything else to know

const service = "speedtest-finder"

func install(site string, more ...string) error {
	if err := allowed(); err != nil {
		return err
	}
	return alone(turnPath(), func() error { return installNow(site, more...) })
}

func uninstall() error {
	if err := mayRemove(); err != nil {
		return err
	}
	return alone(turnPath(), uninstallNow)
}

// alone keeps a second install or uninstall from undoing half of the first.
func alone(path string, do func() error) error {
	unlock, err := lock(path)
	if err != nil {
		return fmt.Errorf("is another install or uninstall under way? Couldn't lock %s: %w", path, err)
	}
	defer unlock()
	return do()
}

// apart refuses to replace or remove the program that is running, which Windows can't.
func apart(self, program string) error {
	same := strings.EqualFold(self, program)
	if a, err := os.Stat(self); err == nil && !same {
		b, err := os.Stat(program)
		same = err == nil && os.SameFile(a, b)
	}
	if same {
		return errors.New("this is the installed finder, which can't replace or remove itself; use the one you downloaded")
	}
	return nil
}

func installNow(site string, more ...string) error {
	dir, err := installedDir()
	if err != nil {
		return err
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	program, err := programPath()
	if err != nil {
		return err
	}
	if err := stillRuns(another()); err != nil {
		return err
	}
	_, err = os.Stat(program)
	older := err == nil || ownToo()
	// The older version goes on until the new one is on the disk, which may be full.
	put, drop, err := stage(self, program)
	if err != nil {
		return err
	}
	defer drop()
	failed := func(err error, now string) error {
		if older {
			err = again(err, now, withSite(site, more))
		}
		return err
	}
	if err := end(); err != nil { // perhaps halfway
		return failed(err, "may be stopped")
	}
	stopped := func(err error) error { return failed(err, "is stopped") }
	for wait := 0; running(dir); wait++ {
		if wait == 50 {
			return stopped(errors.New("a finder is already running; stop it with Ctrl+C first"))
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err := put(); err != nil {
		return stopped(err)
	}
	if err := begin(program, site, more...); err != nil {
		return stopped(err)
	}
	for wait := 0; !running(dir); wait++ {
		if wait == 100 {
			return fmt.Errorf("installed, but it didn't start. %s", afterwards)
		}
		time.Sleep(100 * time.Millisecond)
	}
	fmt.Printf("The finder is running, and will start with this computer.\n%s\n", afterwards)
	return nil
}

// again says what to do after installing failed, with the options to type: they may be gone
// with the older finder.
func again(err error, now string, options []string) error {
	err = fmt.Errorf("%w. The finder that was installed %s now, so install again once that is solved", err, now)
	if len(options) > 0 {
		err = fmt.Errorf("%w, with these options: %s", err, optionsText(options))
	}
	return err
}

func uninstallNow() error {
	dir, err := installedDir()
	if err != nil {
		return err
	}
	program, err := programPath()
	if err != nil {
		return err
	}
	if err := end(); err != nil {
		return err
	}
	if err := os.Remove(program); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	clearCutShort(program)
	fmt.Println("The finder is stopped and removed.")
	if _, err := os.Stat(filepath.Join(dir, logName)); err == nil {
		fmt.Println(resultsLeft(dir))
	}
	if _, err := os.Stat(filepath.Join(dir, alertName)); err == nil {
		fmt.Printf("The address for outage alerts is still there too, in %s. To delete it: %s\n", alertName, typed("alert -off"))
	}
	if _, err := os.Stat(filepath.Join(dir, pairName)); err == nil {
		fmt.Println("This home is still paired with a site, where it now counts as silent. To delete it there, with the finder you downloaded: " + typed("unpair"))
	}
	return nil
}

// clearCutShort removes what an install that was cut short left next to the program.
func clearCutShort(program string) {
	// A file is first written with .new after its name, and .xml is the task for Windows.
	for _, left := range []string{".new", ".next", ".next.new", ".xml", ".xml.new"} {
		os.Remove(program + left)
	}
}

// resultsLeft says where the results are. For a service with a user of its own, systemd keeps
// them in another folder, and deleting the link to it would delete nothing.
func resultsLeft(dir string) string {
	if info, err := os.Lstat(dir); err == nil && info.Mode()&os.ModeSymlink != 0 {
		if folder, err := filepath.EvalSymlinks(dir); err == nil {
			return fmt.Sprintf("Its results are still in %s; delete that folder if you don't need them, and %s, which is only a link to it.", folder, dir)
		}
	}
	return fmt.Sprintf("Its results are still in %s; delete that folder if you don't need them.", dir)
}

// running says if a finder is using the folder. It mustn't create anything there.
func running(dir string) bool {
	path := filepath.Join(dir, "lock")
	if _, err := os.Stat(path); err != nil {
		return false
	}
	unlock, err := lock(path)
	if err == nil {
		unlock()
	}
	return err != nil
}

// command runs one of the system's own tools, and passes on what it complains about.
func command(name string, args ...string) error {
	out, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s: %w: %s", filepath.Base(name), err, bytes.TrimSpace(out))
	}
	return nil
}

// stage copies the program next to where it goes. put then only renames it, which needs no
// room, and drop removes it if that didn't happen.
func stage(from, to string) (put func() error, drop func(), err error) {
	if a, err := os.Stat(from); err == nil {
		if b, err := os.Stat(to); err == nil && os.SameFile(a, b) {
			return func() error { return copyProgram(from, to) }, func() {}, nil // it is there already
		}
	}
	next := to + ".next"
	if err := copyProgram(from, next); err != nil {
		return nil, nil, err
	}
	return func() error { return patient(func() error { return os.Rename(next, to) }) }, func() { os.Remove(next) }, nil
}

// copyProgram copies only the contents, so a mark that the file was downloaded
// stays behind.
func copyProgram(from, to string) error {
	if a, err := os.Stat(from); err == nil {
		if b, err := os.Stat(to); err == nil && os.SameFile(a, b) {
			return os.Chmod(to, 0o755) // installing the installed one again, with other options
		}
	}
	// The service isn't root, so it needs these modes even where sudo's umask is strict.
	dir := filepath.Dir(to)
	if _, err := os.Stat(dir); err != nil {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
		if err := os.Chmod(dir, 0o755); err != nil {
			return err
		}
	}
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	b, err := io.ReadAll(in)
	if err != nil {
		return err
	}
	if err := replace(to, b, 0o755); err != nil {
		return err
	}
	return os.Chmod(to, 0o755)
}
