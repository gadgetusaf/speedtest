package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"slices"
	"strings"
)

const (
	unitPath   = "/etc/systemd/system/" + service + ".service"
	afterwards = "See what it found with: sudo speedtest-finder report\nIts log: journalctl -u " + service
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

// ownDir is where the person who used sudo has the results and settings of a finder that ran
// without admin rights; "" if there are none, or if a finder is using them.
func ownDir() string {
	u, err := user.Lookup(os.Getenv("SUDO_USER"))
	if err != nil || u.Uid == "0" {
		return ""
	}
	dir := filepath.Join(u.HomeDir, ".config", service)
	if _, err := os.Stat(dir); err != nil {
		return ""
	}
	if running(dir) {
		fmt.Printf("Another finder is running in %s, so its results and settings stay there. To take them along, stop it and install again.\n", dir)
		return ""
	}
	return dir
}

// adopt moves what the installed finder doesn't have yet. Results and each kind of setting go
// together. The folder belongs to someone else than root, so links out of it aren't followed.
func adopt(from, to string) error {
	source, err := os.OpenRoot(from)
	if err != nil {
		return nil // nothing that can be read
	}
	defer source.Close()
	if err := os.MkdirAll(to, 0o700); err != nil {
		return err
	}
	var moved []string
	for _, group := range [][]string{{logName, nowName, testsName}, {alertName, queueName}, {homeName}, {pairName, pairStateName}} {
		if _, err := os.Stat(filepath.Join(to, group[0])); err == nil {
			continue // this one has its own
		}
		if info, err := source.Lstat(group[0]); err != nil || !info.Mode().IsRegular() {
			continue
		}
		// The first of them comes last, so an attempt that was cut short is made again.
		for _, name := range slices.Backward(group) {
			info, err := source.Lstat(name)
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			b, err := source.ReadFile(name)
			if err == nil {
				err = savePrivately(to, name, b)
			}
			if err != nil {
				return fmt.Errorf("couldn't take over %s from %s: %w", name, from, err)
			}
			moved = append(moved, name)
		}
	}
	for _, name := range moved {
		source.Remove(name)
	}
	if len(moved) > 0 {
		fmt.Printf("The results and settings from %s are in %s now.\n", from, to)
	}
	return nil
}

// elsewhere says where results are if this user can't see them.
func elsewhere() error {
	if _, err := os.Stat(unitPath); err == nil && os.Geteuid() != 0 {
		return errors.New("the installed finder keeps its results private: use sudo to see them")
	}
	return nil
}

func background(string, string, ...string) error { return errors.ErrUnsupported }
