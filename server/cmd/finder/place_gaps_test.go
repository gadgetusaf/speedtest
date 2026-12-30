package main

import (
	"context"
	"testing"
	"testing/synctest"
	"time"
)

// silentGapsFndreport is a network where only connecting works.
type silentGapsFndreport struct{ *fakeNet }

func (f silentGapsFndreport) public(i int, second bool) (time.Duration, bool) {
	if !second {
		return f.answer(false, 0)
	}
	return f.fakeNet.public(i, second)
}

func TestGapsFndreportAllServicesIgnorePings(t *testing.T) {
	var n notes
	synctest.Test(t, func(t *testing.T) {
		f := silentGapsFndreport{&fakeNet{start: time.Now()}}
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Hour-time.Second)
		defer cancel()
		newWatcher(f, &n, false).run(ctx)
		time.Sleep(2 * slowWait)
	})
	if len(n.hours) != 2 || len(n.outages) != 0 {
		t.Fatalf("%d hours, %d outages; want 2 and 0", len(n.hours), len(n.outages))
	}
	if got := troubles(n.hours, n.hours); len(got) != 0 {
		t.Errorf("loss that nobody can know of: %q", got)
	}
}
