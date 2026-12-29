package main

import (
	"os"
	"testing"
)

// Results that couldn't be saved are added once there is room, and counted once.
func TestGapsFndwatchSavesLater(t *testing.T) {
	fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
		s, unlock := b.open()
		first, second := hour{At: b.base, Rounds: 1800}, hour{At: b.base + 3_600_000, Rounds: 30}
		o := outage{Start: b.base, End: b.base + 5000, Fault: onLine}
		s.now(hour{At: b.base, Rounds: 1790}, nil)
		b.must(os.Rename(b.path(logName), b.path("aside")))
		unblock := b.block(logName)
		s.outage(o)
		s.hour(first)
		note := b.read(nowName)
		s.now(second, nil)
		if b.read(nowName) != note {
			b.Error("the only saved copy of the last hour was replaced")
		}
		if len(b.said) != 2 { // one complaint, and that the outage is over
			b.Errorf("said %q", b.said)
		}
		unblock()
		b.must(os.Rename(b.path("aside"), b.path(logName)))
		s.now(second, nil)
		s.now(second, nil)
		unlock()
		b.open()
		b.wantOutages(o)
		b.wantHours(first, second)
	})
}

// A power cut can come between folding now.json into the log and removing it.
func TestGapsFndwatchPowerCutWhilePruning(t *testing.T) {
	fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
		s, unlock := b.open()
		h := hour{At: b.base, Rounds: 30, Watched: 60_000}
		s.now(h, nil)
		note := b.read(nowName)
		unlock()
		_, unlock = b.open()
		unlock()
		b.write(nowName, note)
		b.wantHours(h)
		s, _ = b.open()
		b.wantHours(h)
		// Watching goes on in the same hour, which is another part of it.
		s.now(h, nil)
		b.wantHours(hour{At: b.base, Rounds: 60, Watched: 120_000})
	})
}

// Two outages at once are kept through the full hour, and the note goes when both are over.
func TestGapsFndwatchTwoOutagesUnderWay(t *testing.T) {
	fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
		s, _ := b.open()
		dns := outage{Start: b.base, End: b.base + 60_000, Fault: lookups}
		site := outage{Start: b.base + 3000, End: b.base + 61_000, Fault: siteDown}
		h := hour{At: b.base, Rounds: 30}
		s.now(h, &dns, &site)
		s.hour(h)
		b.wantOutages(dns, site)
		b.wantHours(h)
		next := hour{At: b.base + 3_600_000, Rounds: 1}
		s.now(next, &site)
		s.outage(site)
		s.hour(next)
		b.gone(nowName)
		b.wantHours(h, next)
	})
}

// The hour holds a line of its own in the log even after half a line, and nothing else changes.
func TestGapsFndwatchLines(t *testing.T) {
	fndstoreSequenceIn(t, func(b *fndstoreSequenceBox) {
		s, _ := b.open()
		id := b.read(logName)
		b.write(logName, id+`{"out`)
		s.hour(hour{At: b.base, Rounds: 1})
		s.hour(hour{At: b.base, Rounds: 2})
		line := func(n int) string { return fndstoreSequenceLine(entry{Hour: &hour{At: b.base, Rounds: n}}) }
		if got, want := b.read(logName), id+"{\"out\n"+line(1)+line(2); got != want {
			b.Errorf("got %q, want %q", got, want)
		}
	})
}
