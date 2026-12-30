package main

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

var srvlimitsSequenceNoon = time.Date(2026, 3, 10, 12, 0, 0, 0, time.UTC)

// srvlimitsSequenceBegin starts a test that has to be allowed.
func srvlimitsSequenceBegin(t *testing.T, g *registry, client string, now time.Time) string {
	t.Helper()
	id, no := g.begin(client, now)
	if no != nil {
		t.Fatalf("%s at %s was refused: %+v", client, now, *no)
	}
	return id
}

func srvlimitsSequenceRefused(t *testing.T, g *registry, client string, now time.Time, want refusal) {
	t.Helper()
	id, no := g.begin(client, now)
	if no == nil || id != "" || *no != want {
		t.Fatalf("%s at %s: got id %q, refusal %+v; want %+v", client, now, id, no, want)
	}
}

// srvlimitsSequenceAtOnce counts how many of n simultaneous calls succeed.
func srvlimitsSequenceAtOnce(n int, try func(i int) bool) (ok int) {
	var mu sync.Mutex
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range n {
		wg.Go(func() {
			<-start
			if try(i) {
				mu.Lock()
				ok++
				mu.Unlock()
			}
		})
	}
	close(start)
	wg.Wait()
	return ok
}

// srvlimitsSequenceWriter is a connection that can fail when told to.
type srvlimitsSequenceWriter struct {
	h           http.Header
	status      int
	write       func([]byte) (int, error)
	read, wrote time.Time // deadlines
}

func (w *srvlimitsSequenceWriter) Header() http.Header { return w.h }
func (w *srvlimitsSequenceWriter) WriteHeader(s int)   { w.status = s }
func (w *srvlimitsSequenceWriter) Write(b []byte) (int, error) {
	if w.write != nil {
		return w.write(b)
	}
	return len(b), nil
}
func (w *srvlimitsSequenceWriter) SetReadDeadline(t time.Time) error  { w.read = t; return nil }
func (w *srvlimitsSequenceWriter) SetWriteDeadline(t time.Time) error { w.wrote = t; return nil }

func srvlimitsSequenceRequest(method, query, id string, body io.Reader) *http.Request {
	r, _ := http.NewRequest(method, "/x"+query, body)
	r.SetPathValue("id", id)
	return r
}

type srvlimitsSequenceBrokenBody struct {
	left int
	err  error
}

func (b *srvlimitsSequenceBrokenBody) Read(p []byte) (int, error) {
	if b.left == 0 {
		return 0, b.err
	}
	n := min(b.left, len(p))
	b.left -= n
	return n, nil
}

func TestSequence_srvlimitsHourly(t *testing.T) {
	noon := srvlimitsSequenceNoon

	t.Run("a week away earns no more than one hour's tests", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 2})
		srvlimitsSequenceBegin(t, g, "a", noon)
		back := noon.Add(7 * 24 * time.Hour)
		srvlimitsSequenceBegin(t, g, "a", back)
		srvlimitsSequenceBegin(t, g, "a", back)
		srvlimitsSequenceRefused(t, g, "a", back, refusal{"hourly", 1800})
	})

	t.Run("asking again and again doesn't lengthen the wait", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 1})
		srvlimitsSequenceBegin(t, g, "a", noon)
		for s := 10; s < 3600; s += 10 {
			srvlimitsSequenceRefused(t, g, "a", noon.Add(time.Duration(s)*time.Second), refusal{"hourly", 3600 - s})
		}
		srvlimitsSequenceBegin(t, g, "a", noon.Add(time.Hour))
	})

	t.Run("waiting as told works every time, for awkward allowances", func(t *testing.T) {
		for _, perHour := range []int{1, 3, 7, 11, 13, 29, 30, 59, 61, 3601} {
			g := newRegistry(Limits{PerHour: perHour})
			g.buckets["a"] = bucket{0, noon}
			now := noon
			for round := range 50 {
				_, no := g.begin("a", now)
				if no == nil || no.Reason != "hourly" {
					t.Fatalf("%d per hour, round %d: got %+v, want hourly", perHour, round, no)
				}
				now = now.Add(time.Duration(no.RetryAfter) * time.Second)
				id, no := g.begin("a", now)
				if no != nil {
					t.Fatalf("%d per hour, round %d: refused after waiting as told: %+v", perHour, round, *no)
				}
				g.finish(id)
				g.buckets["a"] = bucket{0, now} // whole seconds leave a little over
			}
		}
	})

	t.Run("requests handled in the wrong order cost one test each", func(t *testing.T) {
		// One test every 20 min, from when the first to be handled came.
		for _, c := range []struct{ first, second, wait int }{{0, 2, 10}, {2, 0, 12}} {
			g := newRegistry(Limits{PerHour: 3})
			for _, s := range []int{c.first, c.second, 10} {
				g.finish(srvlimitsSequenceBegin(t, g, "a", noon.Add(time.Duration(s)*time.Second)))
			}
			srvlimitsSequenceRefused(t, g, "a", noon.Add(1190*time.Second), refusal{"hourly", c.wait})
			srvlimitsSequenceBegin(t, g, "a", noon.Add(time.Duration(1190+c.wait)*time.Second))
		}
	})

	t.Run("a refusal for a full server costs nothing", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1, PerHour: 2})
		id := srvlimitsSequenceBegin(t, g, "b", noon)
		for range 5 {
			srvlimitsSequenceRefused(t, g, "a", noon, refusal{"busy", 30})
		}
		g.finish(id)
		for range 2 {
			g.finish(srvlimitsSequenceBegin(t, g, "a", noon))
		}
		srvlimitsSequenceRefused(t, g, "a", noon, refusal{"hourly", 1800})
	})

	t.Run("a refusal for too many at once costs nothing", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 4})
		var id string
		for range maxPerClient {
			id = srvlimitsSequenceBegin(t, g, "a", noon)
		}
		for range 5 {
			srvlimitsSequenceRefused(t, g, "a", noon, refusal{"client_busy", 30})
		}
		g.finish(id)
		g.finish(srvlimitsSequenceBegin(t, g, "a", noon))
		srvlimitsSequenceRefused(t, g, "a", noon, refusal{"hourly", 900})
	})
}

func TestSequence_srvlimitsDaily(t *testing.T) {
	midnight := time.Date(2026, 3, 11, 0, 0, 0, 0, time.UTC)

	t.Run("the wait ends at midnight UTC, rounded up", func(t *testing.T) {
		for _, c := range []struct {
			at   time.Time
			want int
		}{
			{midnight, 86400},
			{midnight.Add(-1200 * time.Millisecond), 2},
			{midnight.Add(-1), 1},
			{time.Date(2028, 2, 28, 23, 0, 0, 0, time.UTC), 3600}, // before a leap day
			{time.Date(2026, 12, 31, 23, 59, 0, 0, time.UTC), 60}, // before a new year
		} {
			g := newRegistry(Limits{DailyBytes: 10})
			g.sent.Add(10)
			srvlimitsSequenceRefused(t, g, "a", c.at, refusal{"daily", c.want})
			srvlimitsSequenceBegin(t, g, "a", c.at.Add(time.Duration(c.want)*time.Second))
		}
	})

	t.Run("local midnight and a clock change don't start a day", func(t *testing.T) {
		winter, summer := time.FixedZone("EST", -5*3600), time.FixedZone("EDT", -4*3600)
		g := newRegistry(Limits{DailyBytes: 10})
		g.today(time.Date(2026, 3, 7, 23, 0, 0, 0, winter)) // 04:00 UTC on the 8th
		g.sent.Add(10)
		srvlimitsSequenceRefused(t, g, "a", time.Date(2026, 3, 8, 0, 30, 0, 0, winter), refusal{"daily", 66600})
		srvlimitsSequenceRefused(t, g, "a", time.Date(2026, 3, 8, 3, 0, 0, 0, summer), refusal{"daily", 61200})
		srvlimitsSequenceRefused(t, g, "a", time.Date(2026, 3, 8, 19, 59, 59, 0, summer), refusal{"daily", 1})
		srvlimitsSequenceBegin(t, g, "a", time.Date(2026, 3, 8, 20, 0, 0, 0, summer))
	})

	t.Run("each day starts from nothing, also after days without visitors", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 100})
		for _, day := range []int{0, 1, 2, 9} { // nobody came from the 3rd to the 8th
			now := midnight.AddDate(0, 0, day)
			if got := g.today(now); got != 0 {
				t.Fatalf("day %d began with %d bytes", day, got)
			}
			g.sent.Add(99)
			srvlimitsSequenceBegin(t, g, "a", now.Add(time.Hour))
			g.received.Add(1)
			srvlimitsSequenceRefused(t, g, "a", now.Add(2*time.Hour), refusal{"daily", 22 * 3600})
		}
	})

	t.Run("the same day a year later is another day", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 100})
		g.today(midnight)
		g.sent.Add(100)
		srvlimitsSequenceBegin(t, g, "a", midnight.AddDate(1, 0, 0))
	})

	t.Run("a test over midnight counts on both days, each its part", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000})
		srvlimitsSequenceBegin(t, g, "a", midnight.Add(-10*time.Second))
		g.sent.Add(700)
		if got := g.today(midnight.Add(-1)); got != 700 {
			t.Errorf("before midnight: %d bytes, want 700", got)
		}
		g.sweep(midnight)
		g.sent.Add(40)
		g.received.Add(2)
		if got := g.today(midnight.Add(10 * time.Second)); got != 42 {
			t.Errorf("after midnight: %d bytes, want 42", got)
		}
	})

	t.Run("a running test goes on after the day's data is used up", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 10})
		now := srvlimitsSequenceNoon
		id := srvlimitsSequenceBegin(t, g, "a", now)
		g.sent.Add(10)
		srvlimitsSequenceRefused(t, g, "a", now, refusal{"daily", 43200})
		// Even when it was quiet for a while.
		s := g.find(id, now.Add(20*time.Second))
		if s == nil {
			t.Fatal("cut off halfway")
		}
		if _, ok := g.transfer(s); !ok {
			t.Error("may not start its next transfer")
		}
	})

	t.Run("a daily refusal uses up neither a test nor a place", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 10, PerHour: 1, MaxTests: 1})
		g.today(midnight.Add(-time.Minute))
		g.sent.Add(10)
		for range 3 {
			srvlimitsSequenceRefused(t, g, "a", midnight.Add(-time.Second), refusal{"daily", 1})
		}
		srvlimitsSequenceBegin(t, g, "a", midnight)
	})

	t.Run("with every limit reached, the longest wait is the one told", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 10, PerHour: 1, MaxTests: 1})
		now := srvlimitsSequenceNoon
		srvlimitsSequenceBegin(t, g, "a", now)
		g.sent.Add(10)
		srvlimitsSequenceRefused(t, g, "a", now, refusal{"daily", 43200})
	})

	t.Run("tests started today are counted from midnight", func(t *testing.T) {
		g := newRegistry(Limits{})
		g.sweep(midnight.Add(-time.Hour))
		for range 3 {
			srvlimitsSequenceBegin(t, g, "a", midnight.Add(-time.Minute))
		}
		if got := g.totals(midnight.Add(-1)).startedToday; got != 3 {
			t.Errorf("before midnight: %d, want 3", got)
		}
		g.sweep(midnight)
		srvlimitsSequenceBegin(t, g, "a", midnight.Add(time.Second))
		if got := g.totals(midnight.Add(time.Minute)); got.startedToday != 1 || got.started != 4 {
			t.Errorf("after midnight: %d today, %d in all; want 1 and 4", got.startedToday, got.started)
		}
	})

	t.Run("a request from before midnight, handled after it, doesn't restart the day", func(t *testing.T) {
		g := newRegistry(Limits{DailyBytes: 1000})
		g.today(midnight.Add(-time.Hour))
		srvlimitsSequenceBegin(t, g, "a", midnight.Add(time.Millisecond))
		g.sent.Add(1000)
		g.begin("b", midnight.Add(-time.Millisecond)) // waited for the lock
		if got := g.today(midnight.Add(2 * time.Millisecond)); got != 1000 {
			t.Errorf("%d bytes today, want 1000", got)
		}
	})

	t.Run("a server started just before midnight starts the day at midnight", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			time.Sleep(24*time.Hour - 30*time.Second) // the bubble begins at midnight UTC
			g := newRegistry(Limits{})
			srvlimitsSequenceBegin(t, g, "a", time.Now())
			g.sent.Add(5e8)
			time.Sleep(time.Minute)
			g.sweep(time.Now())
			if got := g.totals(time.Now()); got.today != 0 || got.startedToday != 0 {
				t.Errorf("%d bytes and %d tests today, all from yesterday", got.today, got.startedToday)
			}
		})
	})
}

func TestSequence_srvlimitsPlaces(t *testing.T) {
	noon := srvlimitsSequenceNoon

	t.Run("a place is free after exactly 5 quiet seconds", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		srvlimitsSequenceBegin(t, g, "a", noon)
		srvlimitsSequenceRefused(t, g, "b", noon.Add(5*time.Second-1), refusal{"busy", 30})
		srvlimitsSequenceBegin(t, g, "b", noon.Add(5*time.Second))
	})

	t.Run("pings hold a place, but not past the end of the test", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		id := srvlimitsSequenceBegin(t, g, "a", noon)
		for s := 4; s < 90; s += 4 {
			now := noon.Add(time.Duration(s) * time.Second)
			if g.find(id, now) == nil {
				t.Fatalf("lost its place after %d s", s)
			}
			srvlimitsSequenceRefused(t, g, "b", now, refusal{"busy", 30})
		}
		if g.find(id, noon.Add(90*time.Second)) != nil {
			t.Error("still going after 90 s")
		}
		srvlimitsSequenceBegin(t, g, "b", noon.Add(90*time.Second))
	})

	t.Run("a stuck transfer holds its place for 25 s at most", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		id := srvlimitsSequenceBegin(t, g, "a", noon)
		g.transfer(g.tests[id])
		srvlimitsSequenceRefused(t, g, "b", noon.Add(25*time.Second-1), refusal{"busy", 30})
		srvlimitsSequenceBegin(t, g, "b", noon.Add(25*time.Second))
		if g.find(id, noon.Add(25*time.Second)) != nil {
			t.Error("a lost test came back")
		}
	})

	t.Run("a quiet test whose place was taken stays out until there is room", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		old := srvlimitsSequenceBegin(t, g, "a", noon)
		now := noon.Add(10 * time.Second)
		taker := srvlimitsSequenceBegin(t, g, "b", now)
		for i := range 3 { // being refused mustn't count as a sign of life
			if g.find(old, now) != nil {
				t.Fatalf("try %d: two tests in one place", i+1)
			}
		}
		g.finish(taker)
		if g.find(old, now) == nil {
			t.Fatal("refused with the place free again")
		}
		srvlimitsSequenceRefused(t, g, "b", now, refusal{"busy", 30}) // it holds the place again
	})

	t.Run("a visitor's quiet test waits for that visitor's others only", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 30})
		quietA := srvlimitsSequenceBegin(t, g, "a", noon)
		quietB := srvlimitsSequenceBegin(t, g, "b", noon)
		now := noon.Add(6 * time.Second)
		for range maxPerClient {
			srvlimitsSequenceBegin(t, g, "a", now)
		}
		if g.find(quietA, now) != nil {
			t.Error("a fourth test at once for a")
		}
		if g.find(quietB, now) == nil {
			t.Error("b had to wait for a")
		}
	})

	t.Run("a test finished twice frees one place", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 2})
		a := srvlimitsSequenceBegin(t, g, "a", noon)
		srvlimitsSequenceBegin(t, g, "b", noon)
		g.finish(a)
		g.finish(a)
		g.finish("never existed")
		if g.find(a, noon) != nil {
			t.Error("a finished test goes on")
		}
		srvlimitsSequenceBegin(t, g, "c", noon)
		srvlimitsSequenceRefused(t, g, "d", noon, refusal{"busy", 30})
	})

	t.Run("the 5 seconds count from the end of a transfer", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			g := newRegistry(Limits{MaxTests: 1})
			s := g.tests[srvlimitsSequenceBegin(t, g, "a", time.Now())]
			first, _ := g.transfer(s)
			second, _ := g.transfer(s)
			time.Sleep(20 * time.Second)
			first()
			time.Sleep(10 * time.Second) // the other is still going
			srvlimitsSequenceRefused(t, g, "b", time.Now(), refusal{"busy", 30})
			second()
			time.Sleep(4 * time.Second)
			srvlimitsSequenceRefused(t, g, "b", time.Now(), refusal{"busy", 30})
			time.Sleep(time.Second)
			srvlimitsSequenceBegin(t, g, "b", time.Now())
		})
	})

	t.Run("deleting a test doesn't let its transfers run on beside a new one", func(t *testing.T) {
		c := serve(t, Config{Limits: Limits{MaxTests: 1}}, nil)
		test := c.begin()
		conn, r := c.dial(test + "/socket/download")
		conn.SetDeadline(time.Now().Add(10 * time.Second))
		c.do("DELETE", test, nil)
		if status, _, _ := c.do("POST", "/api/test", nil); status != http.StatusCreated {
			return // it still holds the place, which is fine too
		}
		// Far more than can have been on its way.
		if n, err := io.CopyN(io.Discard, r, 64<<20); err == nil {
			t.Errorf("the deleted test sent %d more bytes while another had the only place", n)
		}
	})
}

func TestSequence_srvlimitsAtOnce(t *testing.T) {
	noon := srvlimitsSequenceNoon

	t.Run("a rush of visitors gets exactly the places there are", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 5})
		ok := srvlimitsSequenceAtOnce(40, func(i int) bool { _, no := g.begin(fmt.Sprint(i), noon); return no == nil })
		if got := g.totals(noon); ok != 5 || got.active != 5 || got.started != 5 || got.refused[0] != 35 {
			t.Errorf("%d let in, %+v; want 5, and 35 refused as busy", ok, got)
		}
	})

	t.Run("one visitor's rush can't spend the last test twice", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 2}) // fewer than fit at once
		ok := srvlimitsSequenceAtOnce(40, func(int) bool { _, no := g.begin("a", noon); return no == nil })
		if got := g.totals(noon); ok != 2 || got.refused[2] != 38 {
			t.Errorf("%d let in, refused %v; want 2, and 38 for the hour", ok, got.refused)
		}
	})

	t.Run("a test's rush of transfers gets exactly what is allowed", func(t *testing.T) {
		g := newRegistry(Limits{})
		s := g.tests[srvlimitsSequenceBegin(t, g, "a", noon)]
		if ok := srvlimitsSequenceAtOnce(30, func(int) bool { _, ok := g.transfer(s); return ok }); ok != maxTransfers {
			t.Errorf("%d transfers at once, want %d", ok, maxTransfers)
		}
	})

	t.Run("quiet tests that all come back at once share the one free place", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		var ids []string
		now := noon
		for i := range 10 {
			ids = append(ids, srvlimitsSequenceBegin(t, g, fmt.Sprint(i), now))
			now = now.Add(5 * time.Second)
		}
		if ok := srvlimitsSequenceAtOnce(10, func(i int) bool { return g.find(ids[i], now) != nil }); ok != 1 {
			t.Errorf("%d came back, want 1", ok)
		}
	})

	t.Run("a test ended from many sides is completed once", func(t *testing.T) {
		g := newRegistry(Limits{})
		id := srvlimitsSequenceBegin(t, g, "a", noon)
		g.tests[id].received.Add(1)
		srvlimitsSequenceAtOnce(20, func(int) bool { g.finish(id); return true })
		if got := g.totals(noon); got.completed != 1 || got.unfinished != 0 || got.active != 0 {
			t.Errorf("got %+v, want 1 completed and nothing else", got)
		}
	})

	t.Run("a test alone never has company, even halfway through counting", func(t *testing.T) {
		g := newRegistry(Limits{})
		s := g.tests[srvlimitsSequenceBegin(t, g, "a", noon)]
		for i := range 100 {
			// As the transfers do it: the test's own count goes first.
			s.sent.Add(1000)
			if g.crowded(s) {
				t.Fatalf("download step %d: crowded by its own data", i)
			}
			g.sent.Add(1000)
			s.received.Add(10)
			if g.crowded(s) {
				t.Fatalf("upload step %d: crowded by its own data", i)
			}
			g.received.Add(10)
		}
	})

	t.Run("company that has left still counts", func(t *testing.T) {
		g := newRegistry(Limits{})
		a := g.tests[srvlimitsSequenceBegin(t, g, "a", noon)]
		other := srvlimitsSequenceBegin(t, g, "b", noon)
		a.sent.Add(800)
		g.sent.Add(800)
		g.tests[other].sent.Add(200)
		g.sent.Add(200)
		g.finish(other)
		if !g.crowded(a) {
			t.Error("a fifth of the data was another test's, and it isn't noticed")
		}
		// But it is no company for a test that starts now.
		late := g.tests[srvlimitsSequenceBegin(t, g, "c", noon)]
		late.sent.Add(5)
		g.sent.Add(5)
		if g.crowded(late) {
			t.Error("crowded by a test that ended before it began")
		}
	})
}

func TestSequence_srvlimitsCleanUp(t *testing.T) {
	noon := srvlimitsSequenceNoon

	t.Run("a test is forgotten at 90 s, not before", func(t *testing.T) {
		g := newRegistry(Limits{})
		id := srvlimitsSequenceBegin(t, g, "a", noon)
		g.sweep(noon.Add(90*time.Second - 1))
		if g.tests[id] == nil {
			t.Fatal("forgotten while it may still go on")
		}
		g.sweep(noon.Add(90 * time.Second))
		if len(g.tests) != 0 {
			t.Error("kept after its time")
		}
	})

	t.Run("a transfer that outlives its test ends without harm", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1})
		id := srvlimitsSequenceBegin(t, g, "a", noon)
		release, _ := g.transfer(g.tests[id])
		later := noon.Add(2 * time.Minute)
		g.sweep(later)
		srvlimitsSequenceBegin(t, g, "b", later)
		release()
		if g.find(id, later) != nil || len(g.tests) != 1 {
			t.Errorf("the forgotten test is back; %d tests known", len(g.tests))
		}
		srvlimitsSequenceRefused(t, g, "c", later, refusal{"busy", 30})
	})

	t.Run("an abandoned test is unfinished, before and after clean-up", func(t *testing.T) {
		g := newRegistry(Limits{})
		id := srvlimitsSequenceBegin(t, g, "a", noon)
		g.tests[id].received.Add(5)
		if got := g.totals(noon); got.active != 1 || got.unfinished != 0 {
			t.Errorf("running: %d active, %d unfinished", got.active, got.unfinished)
		}
		later := noon.Add(3 * time.Minute)
		for _, when := range []string{"before", "after"} {
			if got := g.totals(later); got.active != 0 || got.unfinished != 1 || got.completed != 0 {
				t.Errorf("%s clean-up: %d active, %d unfinished, %d completed; want 0, 1, 0", when, got.active, got.unfinished, got.completed)
			}
			g.sweep(later)
		}
		g.finish(id) // the page says goodbye far too late
		if got := g.completed.Load(); got != 0 {
			t.Errorf("a forgotten test was completed %d times", got)
		}
	})

	t.Run("a test that never got to its upload isn't completed", func(t *testing.T) {
		g := newRegistry(Limits{})
		id := srvlimitsSequenceBegin(t, g, "a", noon)
		g.tests[id].sent.Add(1 << 20)
		g.finish(id)
		if got := g.totals(noon); got.completed != 0 || got.unfinished != 1 {
			t.Errorf("%d completed, %d unfinished; want 0 and 1", got.completed, got.unfinished)
		}
	})

	t.Run("each address goes when its own hour is over", func(t *testing.T) {
		g := newRegistry(Limits{PerHour: 1})
		srvlimitsSequenceBegin(t, g, "early", noon)
		srvlimitsSequenceBegin(t, g, "late", noon.Add(30*time.Minute))
		g.sweep(noon.Add(time.Hour))
		_, early := g.buckets["early"]
		_, late := g.buckets["late"]
		if early || !late {
			t.Errorf("early kept: %v, late kept: %v; want only late", early, late)
		}
		g.sweep(noon.Add(90 * time.Minute))
		if len(g.buckets) != 0 {
			t.Errorf("still known: %v", g.buckets)
		}
	})

	t.Run("refused visitors leave no trace", func(t *testing.T) {
		g := newRegistry(Limits{MaxTests: 1, PerHour: 30})
		srvlimitsSequenceBegin(t, g, "a", noon)
		for i := range 20 {
			srvlimitsSequenceRefused(t, g, fmt.Sprint("visitor ", i), noon, refusal{"busy", 30})
		}
		if len(g.buckets) != 1 || len(g.tests) != 1 {
			t.Errorf("%d addresses and %d tests kept, want 1 and 1", len(g.buckets), len(g.tests))
		}
	})

	t.Run("addresses from moving history are cleaned up too", func(t *testing.T) {
		g := newRegistry(Limits{})
		g.moves.enter("room", "a", noon)
		g.sweep(noon.Add(time.Hour))
		if len(g.moves.rooms) != 0 || len(g.moves.buckets) != 0 {
			t.Errorf("%d rooms and %d addresses left", len(g.moves.rooms), len(g.moves.buckets))
		}
	})
}

// What the transfers do with their places when a connection fails.
func TestSequence_srvlimitsBrokenTransfers(t *testing.T) {
	setup := func(t *testing.T) (*api, string, *speedTest) {
		a := &api{registry: newRegistry(Limits{MaxTests: 1})}
		id := srvlimitsSequenceBegin(t, a.registry, "a", time.Now())
		return a, id, a.tests[id]
	}
	idle := func(t *testing.T, s *speedTest) {
		t.Helper()
		if s.transfers != 0 {
			t.Errorf("%d transfers still reserved", s.transfers)
		}
	}

	t.Run("a download cut off halfway counts what was sent", func(t *testing.T) {
		a, id, s := setup(t)
		calls := 0
		w := &srvlimitsSequenceWriter{h: http.Header{}, write: func(b []byte) (int, error) {
			if calls++; calls == 3 {
				return 1234, errors.New("connection reset")
			}
			return len(b), nil
		}}
		a.download(w, srvlimitsSequenceRequest("GET", "?bytes=100000000", id, nil))
		if want := int64(2<<20 + 1234); s.sent.Load() != want || a.sent.Load() != want || calls != 3 {
			t.Errorf("counted %d for the test and %d in all after %d writes; want %d after 3", s.sent.Load(), a.sent.Load(), calls, want)
		}
		idle(t, s)
	})

	t.Run("an upload cut off halfway counts what came, and isn't confirmed", func(t *testing.T) {
		a, id, s := setup(t)
		w := &srvlimitsSequenceWriter{h: http.Header{}}
		a.upload(w, srvlimitsSequenceRequest("POST", "", id, &srvlimitsSequenceBrokenBody{300_001, io.ErrUnexpectedEOF}))
		if s.received.Load() != 300_001 || a.received.Load() != 300_001 || w.status != 0 {
			t.Errorf("counted %d and %d, status %d; want 300001 twice and no answer", s.received.Load(), a.received.Load(), w.status)
		}
		idle(t, s)
	})

	t.Run("a crash while sending gives the transfer back", func(t *testing.T) {
		a, id, s := setup(t)
		func() {
			defer func() {
				if e := recover(); e != "boom" {
					t.Errorf("recovered %v", e)
				}
			}()
			a.download(&srvlimitsSequenceWriter{h: http.Header{}, write: func([]byte) (int, error) { panic("boom") }}, srvlimitsSequenceRequest("GET", "?bytes=5", id, nil))
		}()
		idle(t, s)
	})

	t.Run("a socket that can't be opened gives the transfer back", func(t *testing.T) {
		a, id, s := setup(t)
		for i := range maxTransfers + 1 {
			r := srvlimitsSequenceRequest("GET", "", id, nil)
			r.Header.Set("Upgrade", "websocket")
			r.Header.Set("Sec-WebSocket-Version", "13")
			r.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
			w := &srvlimitsSequenceWriter{h: http.Header{}} // has no Hijack
			a.socketUpload(w, r)
			if w.status != http.StatusInternalServerError {
				t.Fatalf("try %d: status %d, want 500", i+1, w.status)
			}
		}
		idle(t, s)
	})

	t.Run("a late transfer gets only what is left of the 90 s", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			a, id, s := setup(t)
			time.Sleep(60 * time.Second)
			w := &srvlimitsSequenceWriter{h: http.Header{}}
			a.upload(w, srvlimitsSequenceRequest("POST", "", id, strings.NewReader("x")))
			if r, wr := w.read.Sub(s.start), w.wrote.Sub(s.start); w.status != http.StatusNoContent || r != 90*time.Second || wr != 90*time.Second {
				t.Errorf("status %d, cut off %s and %s after the start; want 204 and 1m30s", w.status, r, wr)
			}
		})
	})

	t.Run("a seventh transfer is refused without ending the six", func(t *testing.T) {
		a, id, s := setup(t)
		for range maxTransfers {
			a.transfer(s)
		}
		w := &srvlimitsSequenceWriter{h: http.Header{}}
		a.upload(w, srvlimitsSequenceRequest("POST", "", id, strings.NewReader("data")))
		if w.status != http.StatusTooManyRequests || s.received.Load() != 0 || s.transfers != maxTransfers {
			t.Errorf("status %d, %d bytes read, %d transfers; want 429, 0 and 6", w.status, s.received.Load(), s.transfers)
		}
	})
}
