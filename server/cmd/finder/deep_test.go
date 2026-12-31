package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// A line that an upload fills for five minutes, where the lookup and the visit to the site
// give up as the real ones do.
type fullSite struct{ lateNet }

func (f fullSite) lookup() bool {
	d := f.delay(time.Since(f.start))
	time.Sleep(min(d, slowWait))
	return d < serverWait
}
func (f fullSite) site() bool {
	d := 3 * f.delay(time.Since(f.start)) // TCP, TLS, HTTP
	time.Sleep(min(d, slowWait))
	return d < slowWait
}

func TestAFullLineIsNeitherOutageNorLoss(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := fullSite{lateNet{&fakeNet{start: time.Now()}, func(at time.Duration) time.Duration {
			if at%time.Hour > 30*time.Minute && at%time.Hour < 35*time.Minute {
				return 1500 * time.Millisecond
			}
			return 20 * time.Millisecond
		}}}
		l.pings(t)
		s, unlock, err := openStore(t.TempDir(), func(string) {})
		if err != nil {
			t.Fatal(err)
		}
		defer unlock()
		savePrivately(s.dir, alertName, []byte(`{"address":"https://x.example/x","after":60000}`))
		a := openAlerts(s.dir, func(string, ...any) {})
		a.visit = func(_ context.Context, _, text string) error { t.Errorf("a false alert: %s", text); return nil }
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Hour)
		defer cancel()
		watchAndTell(ctx, l, s, a, true)
		time.Sleep(2 * slowWait)
		r, _ := load(s.dir, time.Now())
		if len(r.Outages) > 0 {
			t.Errorf("outages: %+v", r.Outages)
		}
		for _, h := range r.Hours {
			if h.Lost > 0 {
				t.Errorf("%d lost pings in an hour without any", h.Lost)
			}
		}
		var b bytes.Buffer
		report(&b, r, 30, time.Now())
		if !strings.Contains(b.String(), "In none of 5 hours 1% or more of pings got lost") || !strings.Contains(b.String(), "big downloads or uploads at home") {
			t.Error(b.String())
		}
	})
}

type movedNet struct{ *fakeNet }

func (m movedNet) network() network {
	n := m.fakeNet.network()
	n.six = time.Since(m.start) > 10*time.Minute
	return n
}
func (m movedNet) six(bool) (bool, bool) { return true, true }

func TestMovingToANetworkWithoutIPv4IsNoOutage(t *testing.T) {
	var n notes
	synctest.Test(t, func(t *testing.T) {
		f := &fakeNet{start: time.Now(), cuts: []cut{{"unplugged", 10 * time.Minute, 10*time.Minute + 6*time.Second}}}
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Hour)
		defer cancel()
		newWatcher(movedNet{f}, &n, false).run(ctx)
		time.Sleep(2 * slowWait)
	})
	for _, o := range n.outages {
		if (o.End - o.Start).dur() > time.Minute {
			t.Errorf("%s for %s", o.Fault, lasted(o.End-o.Start))
		}
	}
}

func TestExportKeepsALink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("links need rights there")
	}
	dir := t.TempDir()
	file, link := filepath.Join(dir, "file"), filepath.Join(dir, "link")
	os.WriteFile(file, []byte("old"), 0o600)
	os.Symlink(file, link)
	if err := writeOut(link, []byte("new")); err != nil {
		t.Fatal(err)
	}
	if i, _ := os.Lstat(link); i.Mode().IsRegular() {
		t.Error("the link is gone")
	}
	if b, _ := os.ReadFile(file); string(b) != "new" {
		t.Errorf("%s", b)
	}
	os.Symlink(os.DevNull, filepath.Join(dir, "null"))
	if err := writeOut(filepath.Join(dir, "null"), []byte("new")); err != nil {
		t.Error(err)
	}
	if err := writeOut(filepath.Join(dir, "fresh"), []byte("new")); err != nil {
		t.Error(err)
	}
}

func TestAWaitingAlertSurvivesOneBadRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		dir := t.TempDir()
		path, good := filepath.Join(dir, alertName), []byte(`{"address":"https://ntfy.example/x","after":120000}`)
		os.WriteFile(path, good, 0o600)
		a := openAlerts(dir, func(string, ...any) {})
		var up atomic.Bool
		var sent atomic.Int64
		a.visit = func(context.Context, string, string) error {
			if !up.Load() {
				return errNotHome
			}
			sent.Add(1)
			return nil
		}
		ctx, cancel := context.WithCancel(t.Context())
		go a.run(ctx)
		n := at(time.Now())
		a.over(outage{Start: n - 600000, End: n, Fault: onLine}, false)
		time.Sleep(61 * time.Second) // not when it looks: for a moment there is no file, which means off
		os.Remove(path)
		os.Mkdir(path, 0o700) // which can't be read
		time.Sleep(35 * time.Second)
		os.Remove(path)
		os.WriteFile(path, good, 0o600)
		up.Store(true)
		time.Sleep(time.Hour)
		if n := sent.Load(); n != 1 {
			t.Errorf("sent %d", n)
		}
		cancel()
		synctest.Wait()
	})
}
