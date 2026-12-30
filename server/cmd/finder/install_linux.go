package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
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

// elsewhere says where results are if this user can't see them.
func elsewhere() error {
	if _, err := os.Stat(unitPath); err == nil && os.Geteuid() != 0 {
		return errors.New("the installed finder keeps its results private: use sudo to see them")
	}
	return nil
}

func background(string, string, ...string) error { return errors.ErrUnsupported }
