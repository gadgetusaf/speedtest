package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
)

const (
	unitPath = "/etc/systemd/system/" + service + ".service"
	// On some systems, such as Rocky and Alma, sudo doesn't look in /usr/local/bin.
	afterwards = "See what it found with: sudo /usr/local/bin/" + service + " report\nIts log: journalctl -u " + service
)

func allowed() error {
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		return errors.New("this computer doesn't use systemd, so the finder can't install itself; use the Docker image, or start \"finder run\" your own way")
	}
	if os.Geteuid() != 0 {
		return errors.New("installing needs admin rights: run it with sudo")
	}
	return nil
}

func mayRemove() error { return allowed() }

func ownToo() bool { return false }

func turnPath() string { return "/var/run/" + service + ".install" }

func installedDir() (string, error) { return "/var/lib/" + service, nil }

func programPath() (string, error) { return "/usr/local/bin/" + service, nil }

// unit runs the finder as a user of its own that may ping and nothing else.
func unit(program, site string, more ...string) []byte {
	run := program + " run -dir=/var/lib/" + service
	if site != "" {
		// systemd gives these characters a meaning of their own.
		run += ` "-site=` + strings.NewReplacer(`\`, `\\`, `"`, `\"`, `%`, `%%`, `$`, `$$`).Replace(site) + `"`
	}
	for _, m := range more { // these hold no such characters
		run += " " + m
	}
	return fmt.Appendf(nil, `[Unit]
Description=Speed test problem finder
After=network.target

[Service]
ExecStart=%s
Restart=always
RestartSec=10
DynamicUser=yes
StateDirectory=%s
StateDirectoryMode=0700
AmbientCapabilities=CAP_NET_RAW
CapabilityBoundingSet=CAP_NET_RAW
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictNamespaces=yes
MemoryDenyWriteExecute=yes
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
`, run, service)
}

func begin(program, site string, more ...string) error {
	dir, err := installedDir()
	if err != nil {
		return err
	}
	if from := ownDir(); from != "" {
		if err := adopt(from, dir); err != nil {
			return err
		}
	}
	// An older "sudo finder run" left files that the service can't read. systemd changes that
	// only if the folder itself is root's too.
	if err := handOver(dir, giveBack); err != nil {
		return err
	}
	if err := replace(unitPath, unit(program, site, more...), 0o644); err != nil {
		return err
	}
	if err := command("systemctl", "daemon-reload"); err != nil {
		return err
	}
	return command("systemctl", "enable", "--now", service)
}

func end() error {
	if _, err := os.Stat(unitPath); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err := command("systemctl", "disable", "--now", service); err != nil {
		return err
	}
	if err := os.Remove(unitPath); err != nil {
		return err
	}
	exec.Command("systemctl", "reset-failed", service).Run()
	return command("systemctl", "daemon-reload")
}

// another is the folder of a finder that end doesn't stop, and whose files begin takes along.
func another() string { return ownDir() }

// ownDir is where the person who used sudo has the results and settings of a finder that ran
// without admin rights; "" if there are none.
func ownDir() string {
	u, err := user.Lookup(os.Getenv("SUDO_USER"))
	if err != nil || u.Uid == "0" {
		return ""
	}
	dir := filepath.Join(u.HomeDir, ".config", service)
	if _, err := os.Lstat(dir); err != nil {
		return ""
	}
	return dir
}

// elsewhere says where results are if this user can't see them.
func elsewhere() error {
	if _, err := os.Stat(unitPath); err == nil && os.Geteuid() != 0 {
		return errors.New("the installed finder keeps its results private: use sudo to see them")
	}
	return nil
}

// leftBehind is the folder of an administrator's finder if this user can't read it. It stays
// after uninstalling.
func leftBehind() string {
	dir, err := installedDir()
	if err != nil || os.Geteuid() == 0 {
		return ""
	}
	if _, err := os.Lstat(dir); err != nil { // a link into a folder that only root can open
		return ""
	}
	return dir
}

// typed is a command for the installed finder's results, as this person would type it.
func typed(command string) string { return "sudo " + os.Args[0] + " " + command }

// savedOptions is what the finder that is installed now was given.
func savedOptions() (old, loose []string, err error) {
	b, err := os.ReadFile(unitPath)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, nil
	}
	if err == nil {
		old, err = unitOptions(string(b))
	}
	return old, nil, err
}

func background(string, string, ...string) error { return errors.ErrUnsupported }
