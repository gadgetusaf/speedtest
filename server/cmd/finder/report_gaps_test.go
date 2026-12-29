package main

import (
	"strings"
	"testing"
	"time"
)

func TestGapsFndreportSmallestNumbers(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.Local)
	h := hour{At: at(now.Add(-2 * time.Hour)), Watched: 2000, Rounds: 1, RouterPing: 0.4, InternetPing: 0.9}
	var b strings.Builder
	report(&b, results{Hours: []hour{h}}, 1, now)
	for _, want := range []string{"Watched for 2 s since Mon Dec 28.\n", "Typical ping: 1 ms to the internet, 0.4 ms to your router."} {
		if !strings.Contains(b.String(), want) {
			t.Errorf("no %q in\n%s", want, &b)
		}
	}
}
