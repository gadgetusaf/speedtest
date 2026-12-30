package main

import (
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The real program, stopped the way Docker stops it, must still log the test it cuts off.
func TestLogSurvivesAStop(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no SIGTERM")
	}
	program := filepath.Join(t.TempDir(), "speedtest")
	if out, err := exec.Command("go", "build", "-o", program, ".").CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	for range 5 { // it was a race
		dir := t.TempDir()
		addr := freeAddr(t)
		cmd := exec.Command(program, "-addr="+addr, "-log-days=3", "-data-dir="+dir, "-operator=Ann", "-contact=a@example.com")
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		eventually(t, "a test starts", func() bool {
			res, err := http.Post("http://"+addr+"/api/test", "", nil)
			if err != nil {
				return false
			}
			io.Copy(io.Discard, res.Body)
			res.Body.Close()
			return res.StatusCode == http.StatusCreated
		})
		cmd.Process.Signal(syscall.SIGTERM)
		kill := time.AfterFunc(20*time.Second, func() { cmd.Process.Kill() })
		err := cmd.Wait()
		kill.Stop()
		b, _ := os.ReadFile(filepath.Join(dir, "tests-"+today(0)+".jsonl"))
		if err != nil || strings.Count(string(b), `"end":"restart"`) != 1 {
			t.Fatalf("%v, logged %q", err, b)
		}
	}
}

func freeAddr(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().String()
}
