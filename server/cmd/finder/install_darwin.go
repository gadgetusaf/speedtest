package main

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// A system service, because macOS lets those reach the router without asking.
// Programs it starts at login need a permission that is easy to miss, and
// without it the finder can't tell home problems from the provider's. The
// service still runs as the person who installed it, not as an administrator.
const (
	label      = "com.github.gadgetusaf." + service
	plistPath  = "/Library/LaunchDaemons/" + label + ".plist"
	logPath    = "/Library/Logs/" + service + ".log"
	afterwards = "See what it found with: speedtest-finder report\nIts log: " + logPath
)

func allowed() error {
	if os.Geteuid() != 0 {
		return errors.New("installing needs admin rights: run it with sudo")
	}
	_, err := installer()
	return err
}

// installer is the person who ran sudo.
func installer() (*user.User, error) {
	u, err := user.Lookup(os.Getenv("SUDO_USER"))
	if err != nil || u.Uid == "0" {
		return nil, errors.New("run this with sudo from your own account, so the finder can run as you")
	}
	return u, nil
}

func turnPath() string { return "/var/run/" + service + ".install" }

func installedDir() (string, error) {
	u, err := installer()
	if err != nil {
		return "", err
	}
	return filepath.Join(u.HomeDir, "Library", "Application Support", service), nil
}

func programPath() (string, error) { return "/usr/local/bin/" + service, nil }

func plist(program, account, dir, site string, more ...string) []byte {
	args := []string{program, "run", "-dir=" + dir}
	if site != "" {
		args = append(args, "-site="+site)
	}
	args = append(args, more...)
	safe := func(s string) string {
		var b bytes.Buffer
		xml.EscapeText(&b, []byte(s))
		return b.String()
	}
	var list strings.Builder
	for _, a := range args {
		fmt.Fprintf(&list, "\t\t<string>%s</string>\n", safe(a))
	}
	return fmt.Appendf(nil, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>%s</string>
	<key>UserName</key>
	<string>%s</string>
	<key>ProgramArguments</key>
	<array>
%s	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>StandardOutPath</key>
	<string>%[4]s</string>
	<key>StandardErrorPath</key>
	<string>%[4]s</string>
</dict>
</plist>
`, label, safe(account), list.String(), logPath)
}

// handOver gives the results to the user the service runs as. If the finder was first run
// with sudo, they are root's.
func handOver(dir string, give func(root *os.Root, name string) error) error {
	root, err := os.OpenRoot(dir) // never leads outside the folder
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	for _, name := range []string{".", "lock", logName, nowName, alertName, queueName, testsName, homeName, pairName, pairStateName} {
		if err := give(root, name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	return nil
}

func begin(program, site string, more ...string) error {
	u, err := installer()
	if err != nil {
		return err
	}
	dir, err := installedDir()
	if err != nil {
		return err
	}
	uid, _ := strconv.Atoi(u.Uid)
	gid, _ := strconv.Atoi(u.Gid)
	if err := handOver(dir, func(root *os.Root, name string) error { return root.Lchown(name, uid, gid) }); err != nil {
		return err
	}
	// The service can't create this itself, as it runs as an ordinary user.
	log, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	err = log.Chown(uid, gid)
	log.Close()
	if err != nil {
		return err
	}
	if err := replace(plistPath, plist(program, u.Username, dir, site, more...), 0o644); err != nil {
		return err
	}
	return command("launchctl", "bootstrap", "system", plistPath)
}

func end() error {
	loaded := func() bool { return exec.Command("launchctl", "print", "system/"+label).Run() == nil }
	if loaded() {
		if err := command("launchctl", "bootout", "system/"+label); err != nil && loaded() {
			return err
		}
		for wait := 0; loaded() && wait < 100; wait++ { // it answers before it is done
			time.Sleep(100 * time.Millisecond)
		}
	}
	if err := os.Remove(plistPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

func another() string { return "" } // it would use the same folder

// elsewhere says where results are if this user can't see them.
func elsewhere() error { return nil }

func leftBehind() string { return "" } // it runs as the user, in the user's own folder

// typed is a command for the installed finder's results, as this person would type it.
func typed(command string) string { return os.Args[0] + " " + command }

// savedOptions is what the finder that is installed now was given.
func savedOptions() (old, loose []string, err error) {
	b, err := os.ReadFile(plistPath)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, nil
	}
	if err == nil {
		old, err = plistOptions(string(b))
	}
	return old, nil, err
}

func background(string, string, ...string) error { return errors.ErrUnsupported }
