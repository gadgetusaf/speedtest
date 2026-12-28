package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var noon = time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

func TestStoreSurvivesAPowerCut(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "finder")
	var said []string
	s, unlock, err := openStore(dir, func(l string) { said = append(said, l) })
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := openStore(dir, func(string) {}); err == nil {
		t.Error("two finders may share a folder")
	}
	now := time.Now()
	h := at(now.Truncate(time.Hour))
	s.outage(outage{Start: h + 1000, End: h + 66_000, Fault: onLine})
	s.hour(hour{At: h, Watched: 60_000, Rounds: 30, InternetPing: 10})
	s.now(hour{At: h, Watched: 120_000, Rounds: 60, InternetPing: 16}, &outage{Start: h + 200_000, End: h + 230_000, Fault: atHome})
	// The last line was only half written.
	f, _ := os.OpenFile(filepath.Join(dir, logName), os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(`{"outage":{"start":17`)
	f.Close()
	unlock()

	s, unlock, err = openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	s.outage(outage{Start: h + 300_000, End: h + 301_000, Fault: beyond}) // must not end up on the broken line
	r, err := load(dir, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Outages) != 3 || r.Outages[1].Fault != atHome || r.Outages[2].Fault != beyond {
		t.Errorf("outages: %+v", r.Outages)
	}
	if len(r.Hours) != 1 || r.Hours[0].Watched != 180_000 || r.Hours[0].InternetPing != 14 {
		t.Errorf("hours: %+v", r.Hours)
	}
	again, _ := load(dir, now)
	if r.ID == "" || again.ID != r.ID {
		t.Error("the id changed")
	}
	if info, _ := os.Stat(filepath.Join(dir, logName)); info.Mode().Perm()&0o077 != 0 && os.PathSeparator == '/' {
		t.Errorf("others can read the results: %v", info.Mode())
	}
	if len(said) != 1 || !strings.Contains(said[0], "1 min 5 s") {
		t.Errorf("said %q", said)
	}
}

func TestOldResultsAreDropped(t *testing.T) {
	old, fresh := at(noon.Add(-91*24*time.Hour)), at(noon.Add(-89*24*time.Hour))
	r := results{Outages: []outage{{Start: fresh, End: fresh + 5}, {Start: old, End: old + 5}}, Hours: []hour{{At: old, Rounds: 1}, {At: fresh, Rounds: 1}}}
	r.tidy(noon)
	if len(r.Outages) != 1 || r.Outages[0].Start != fresh || len(r.Hours) != 1 {
		t.Errorf("%+v", r)
	}
	// Empty lists must stay lists for the page.
	r = results{}
	r.tidy(noon)
	if b, _ := json.Marshal(r); !strings.Contains(string(b), `"outages":[],"hours":[]`) {
		t.Errorf("%s", b)
	}
}

func TestReport(t *testing.T) {
	h := at(noon.Add(-2 * time.Hour))
	r := results{
		Outages: []outage{{Start: h, End: h + 65_000, Fault: onLine}, {Start: h + 100_000, End: h + 103_000, Fault: atHome, Offline: true}, {Start: h - 40*86_400_000, End: h - 40*86_400_000 + 1, Fault: beyond}},
		Hours:   []hour{{At: h, Watched: 3_600_000, Rounds: 1800, Lost: 18, Router: 1800, VPN: 1800, RouterPing: 3.14, InternetPing: 20}},
	}
	var b strings.Builder
	report(&b, r, 30, noon)
	for _, want := range []string{"Watched for 1 h", "Modem, line or provider", "1 min 5 s", "this computer had no network", "20 ms to the internet, 3.1 ms to your router", "Lost pings: 1.0%", "through a VPN"} {
		if !strings.Contains(b.String(), want) {
			t.Errorf("no %q in:\n%s", want, &b)
		}
	}
	if strings.Contains(b.String(), "beyond") || strings.Contains(b.String(), "Your router doesn't") {
		t.Errorf("too much in:\n%s", &b)
	}
	b.Reset()
	report(&b, results{}, 30, noon)
	if !strings.Contains(b.String(), "Nothing recorded") {
		t.Error(b.String())
	}
}
