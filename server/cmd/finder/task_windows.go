package main

import (
	"bytes"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

const asAdmin = "open PowerShell as administrator"

// Accounts by their numbers, as their names differ by language.
const (
	theAdmins    = "*S-1-5-32-544"
	localService = "S-1-5-19" // has few rights, and can use the network
)

// elevated says if this program has an administrator's rights, and not only its user.
var elevated = sync.OnceValue(func() bool {
	t, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return false
	}
	defer t.Close()
	const tokenElevation = 20
	var yes, n uint32
	err = syscall.GetTokenInformation(t, tokenElevation, (*byte)(unsafe.Pointer(&yes)), uint32(unsafe.Sizeof(yes)), &n)
	return err == nil && yes != 0
})

func sharedDir() (string, error) { return under("ProgramData") }
func sharedProgram() (string, error) {
	dir, err := under("ProgramFiles")
	return filepath.Join(dir, service+".exe"), err
}

func under(folder string) (string, error) {
	base := os.Getenv(folder)
	if !filepath.IsAbs(base) {
		return "", fmt.Errorf("Windows doesn't say where its folder %s is", folder)
	}
	return filepath.Join(base, service), nil
}

// forComputer says if an administrator installed it.
func forComputer() bool {
	program, err := sharedProgram()
	if err != nil {
		return false
	}
	_, err = os.Stat(program)
	return err == nil
}

// systemDir is where an administrator's finder keeps its results and settings, once there are any.
func systemDir() string {
	dir, err := sharedDir()
	if err != nil || !elevated() {
		return ""
	}
	for _, name := range []string{logName, pairName, alertName} {
		if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
			return dir
		}
	}
	if !forComputer() {
		return ""
	}
	return dir
}

// task starts the finder with Windows, and looks every 5 minutes if it still runs. That also
// covers a "shut down" that only puts Windows to sleep, after which it doesn't count as started.
// By default, tasks would end after 3 days and not run on a battery.
func task(program string, args []string) []byte {
	safe := func(s string) string {
		var b bytes.Buffer
		xml.EscapeText(&b, []byte(s))
		return b.String()
	}
	return fmt.Appendf(nil, `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Speed test problem finder</Description>
  </RegistrationInfo>
  <Triggers>
    <BootTrigger>
      <Enabled>true</Enabled>
    </BootTrigger>
    <TimeTrigger>
      <Repetition>
        <Interval>PT5M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>%s</UserId>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>%s</Command>
      <Arguments>%s</Arguments>
    </Exec>
  </Actions>
</Task>
`, localService, safe(`"`+program+`"`), wrapped(args))
}

// serve is "finder run" without a window, which writes to a file what it would print. The first
// option is the folder.
func serve(args []string) error {
	all, err := unwrapped(args)
	if err != nil {
		return err
	}
	log, err := os.OpenFile(filepath.Join(all[0], "finder.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer log.Close()
	os.Stdout, os.Stderr = log, log
	err = start(append(all[1:], "-dir="+all[0]))
	if err != nil {
		fmt.Fprintln(log, "finder:", err)
	}
	return err
}

func beginTask(program, site string, more ...string) error {
	dir, err := sharedDir()
	if err != nil {
		return err
	}
	if err := closeOff(dir); err != nil {
		return err
	}
	if err := takeOver(dir); err != nil {
		return err
	}
	args := []string{dir, "run"}
	if site != "" {
		args = append(args, "-site="+site)
	}
	args = append(args, more...)
	if strings.Contains(" "+strings.Join(more, " ")+" ", " -home ") {
		// Without a window, Windows can't ask if phones may reach the page.
		if err := command("netsh", "advfirewall", "firewall", "add", "rule", "name="+service, "dir=in", "action=allow",
			"program="+program, "protocol=TCP", "remoteip=localsubnet", "profile=private,domain"); err != nil {
			return err
		}
		fmt.Println("Windows' firewall now lets devices in your home reach the finder, in networks that Windows counts as private.")
	}
	// Not in the folder for the results: whoever could change this file before it is read would
	// decide what runs, and as whom. Only administrators can write next to the program.
	path := program + ".xml"
	var b bytes.Buffer
	b.Write([]byte{0xff, 0xfe}) // the tool wants UTF-16
	binary.Write(&b, binary.LittleEndian, utf16.Encode([]rune(string(task(program, args)))))
	if err := replace(path, b.Bytes(), 0o600); err != nil {
		return err
	}
	defer os.Remove(path)
	if err := command("schtasks", "/create", "/tn", service, "/xml", path, "/f"); err != nil {
		return err
	}
	return command("schtasks", "/run", "/tn", service)
}

// pauseTask keeps the task from starting the finder, or lets it again. There may be no task.
func pauseTask(pause bool) {
	how := "/enable"
	if pause {
		how = "/disable"
	}
	exec.Command("schtasks", "/change", "/tn", service, how).Run()
}

func endTask() error {
	if exec.Command("schtasks", "/query", "/tn", service).Run() == nil {
		if err := command("schtasks", "/delete", "/tn", service, "/f"); err != nil {
			return err
		}
	}
	exec.Command("netsh", "advfirewall", "firewall", "delete", "rule", "name="+service).Run() // there may be none
	return nil
}

// closeOff makes the folder for the results, which only the finder and administrators can read:
// it also holds the address for alerts and the key of a pairing. Anyone may make folders in
// ProgramData, so one that is there already may be someone else's.
func closeOff(dir string) error {
	if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	ordinary := func() error {
		info, err := os.Lstat(dir)
		if err != nil {
			return err
		}
		if !info.IsDir() || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			return fmt.Errorf("%s isn't an ordinary folder, so remove it first", dir)
		}
		return nil
	}
	if err := ordinary(); err != nil {
		return err
	}
	if err := command("icacls", dir, "/setowner", theAdmins, "/l", "/q"); err != nil {
		return err
	}
	if err := onlyOurs(dir); err != nil {
		return fmt.Errorf("closing %s to others: %w", dir, err)
	}
	// Only now can nobody else add anything. The owner of a file can always change its rights.
	if err := command("icacls", dir, "/setowner", theAdmins, "/t", "/l", "/q"); err != nil {
		return err
	}
	if err := ordinary(); err != nil { // it could still be swapped for a link until now
		return err
	}
	files, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, f := range files {
		if err := command("icacls", filepath.Join(dir, f.Name()), "/reset", "/t", "/l", "/q"); err != nil {
			return err
		}
	}
	return nil
}

// Full rights for the system and administrators, and for the service all but changing rights,
// also in everything inside. "P": nothing comes from the folder above.
const closed = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;LS)"

var (
	advapi32  = syscall.NewLazyDLL("advapi32.dll")
	readList  = advapi32.NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
	setRights = advapi32.NewProc("SetKernelObjectSecurity")
)

// onlyOurs replaces all rights on the folder at once. With icacls that takes two steps, between
// which the folder would be open to everyone who may add files to ProgramData.
func onlyOurs(dir string) error {
	name, err := syscall.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	const writeRights, backup, linkItself = 0x40000, 0x02000000, 0x00200000 // a folder needs "backup" to be opened
	h, err := syscall.CreateFile(name, writeRights, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE, nil, syscall.OPEN_EXISTING, backup|linkItself, 0)
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(h)
	text, err := syscall.UTF16PtrFromString(closed)
	if err != nil {
		return err
	}
	var list *byte
	if ok, _, err := readList.Call(uintptr(unsafe.Pointer(text)), 1, uintptr(unsafe.Pointer(&list)), 0); ok == 0 {
		return err
	}
	defer syscall.LocalFree(syscall.Handle(unsafe.Pointer(list)))
	const rights, apart = 0x4, 0x80000000
	if ok, _, err := setRights.Call(uintptr(h), rights|apart, uintptr(unsafe.Pointer(list))); ok == 0 {
		return err
	}
	return nil
}

// takeOver moves the results and settings of a finder that this person had without admin rights.
func takeOver(dir string) error {
	base, err := os.UserConfigDir()
	if err != nil {
		return nil // there can't be any
	}
	return adopt(filepath.Join(base, service), dir)
}

// taskOptionsNow is what the installed task starts the finder with; nil if there is none.
func taskOptionsNow() (options []string, sure bool, err error) {
	if exec.Command("schtasks", "/query", "/tn", service).Run() != nil {
		return nil, false, nil
	}
	b, err := exec.Command("schtasks", "/query", "/tn", service, "/xml").Output()
	if err != nil {
		return nil, false, err
	}
	return readTask(string(b), localService)
}
