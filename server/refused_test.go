package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Limits go by an IPv6 home's /64, and so must what is logged when they refuse something:
// with a record for each address, one visitor could push out everybody's tests.
func TestRefusalsOfOneHomeShareARecord(t *testing.T) {
	l := newLog(t, "full")
	now := time.Now()
	for i := range 3000 {
		l.addRefused(visitor{key: "2001:db8:1:2::/64", address: fmt.Sprintf("2001:db8:1:2::%x", i+1)}, "hourly", now)
	}
	l.addRefused(visitor{key: "203.0.113.7", address: "203.0.113.7"}, "hourly", now)
	got := map[string]int64{}
	for _, r := range l.logged(t) {
		got[r.Address] += r.Count
	}
	if len(got) != 2 || got["2001:db8:1:2::1"] != 3000 || got["203.0.113.7"] != 1 {
		t.Errorf("got %v", got)
	}
}

func TestRefusalsHaveAShareOfTheLog(t *testing.T) {
	l := newLog(t, "full")
	now := time.Now()
	agent := strings.Repeat("<", maxAgent)
	for i := range 5000 { // from all over one /48
		l.addRefused(visitor{key: fmt.Sprintf("2001:db8:1:%x::/64", i), address: fmt.Sprintf("2001:db8:1:%x::1", i), agent: agent}, "hourly", now)
	}
	l.addRefused(visitor{key: "203.0.113.7", address: "203.0.113.7"}, "hourly", now)
	size, other := 0, 0
	for _, r := range l.logged(t) {
		if r.Address == "203.0.113.7" {
			other++
		} else {
			size += len(agent) * 6
		}
	}
	if most := int(max(leastShare, l.maxBytes/200)); size == 0 || size > most || other != 1 {
		t.Errorf("%d bytes of at most %d, and %d of another visitor", size, most, other)
	}
}

func TestAFileOfAnotherUserSaysWhatToDo(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can read everything")
	}
	path := filepath.Join(t.TempDir(), linksFile)
	if err := os.WriteFile(path, []byte("{}"), 0); err != nil {
		t.Fatal(err)
	}
	if f, err := os.Open(path); err == nil {
		f.Close()
		t.Skip("this system doesn't keep anyone out")
	}
	if _, err := openLinks(filepath.Dir(path), 5); err == nil || !strings.Contains(err.Error(), "65532") {
		t.Errorf("got %v", err)
	}
}
