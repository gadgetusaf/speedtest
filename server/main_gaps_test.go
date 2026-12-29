package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
)

// The README says 0 means no limit, so it has to be accepted.
func TestGapsServerNoLimits(t *testing.T) {
	well := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer well.Close()
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestHostile_srvhandlerHostileMain$") // runs main
	cmd.Env = append(os.Environ(), `SRVHANDLER_HOSTILE_ARGS=["-max-tests=0","-tests-per-hour=0","-daily-gb=0","-health=`+well.URL+`"]`, "GORACE=atexit_sleep_ms=0")
	if out, err := cmd.CombinedOutput(); err != nil || len(out) > 0 {
		t.Errorf("%v: %s", err, out)
	}
}
