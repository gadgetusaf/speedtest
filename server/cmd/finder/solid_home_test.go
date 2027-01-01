package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// A finder with -home left its link here. Then "finder home" opens the page by itself, and
// whoever runs it once more must hear of that, and not get the link that is dead.
func TestASecondFinderHome(t *testing.T) {
	for name, port := range map[string]int{"killed": 7575, "stopped": 0} {
		t.Run(name, func(t *testing.T) {
			dir, here := t.TempDir(), freePort(t)
			if err := saveHome(dir, homeNote{Key: testKey, Port: port, Always: true}); err != nil {
				t.Fatal(err)
			}
			ctx, stop := context.WithCancel(t.Context())
			defer stop()
			closed := make(chan error, 1)
			var first bytes.Buffer // only read once it is closed
			go func() { closed <- command4(dir, here, &first).run(ctx) }()
			for up := false; !up; time.Sleep(5 * time.Millisecond) {
				select {
				case err := <-closed:
					t.Fatal(err)
				default:
				}
				res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/", here))
				if up = err == nil; up {
					res.Body.Close()
				}
			}
			over, cancel := context.WithCancel(t.Context())
			cancel() // the wait for an answer is over at once
			var out bytes.Buffer
			if err := command4(dir, here, &out).run(over); err == nil || !strings.Contains(err.Error(), "already open in another window") || out.Len() != 0 {
				t.Errorf("%v\n%s", err, out.String())
			}
			stop()
			if err := <-closed; err != nil || strings.Contains(first.String(), testKey) {
				t.Errorf("%v\n%s", err, first.String())
			}
			// The link of -home is the same again once that finder runs again.
			if n := loadHome(dir); n != (homeNote{Key: testKey, Always: true}) {
				t.Errorf("%+v", n)
			}
		})
	}
	// A link that was only for a while doesn't come back.
	dir := t.TempDir()
	saveHome(dir, homeNote{Key: testKey, Port: 7575, Until: 1})
	c := command4(dir, freePort(t), io.Discard)
	c.open = time.Millisecond
	if err := c.run(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, homeName)); err == nil {
		t.Error("an old link is still there")
	}
}

// A test that moved nothing isn't one of the four an hour; one that broke off in the middle is.
func TestARefusedLineTestIsNotCounted(t *testing.T) {
	now := time.Now()
	h := atHomeServer(t)
	works := h.t.test
	h.t.test = func(context.Context, int64) (speedTest, int64, int64, error) {
		return speedTest{}, 0, 0, refusedTest{"busy", time.Minute}
	}
	for range 2 * lineHourly {
		if s := h.lineNow(t, now); s.State != "failed" {
			t.Fatalf("%+v", s)
		}
	}
	dir := h.t.dir
	h.t.dir = filepath.Join(dir, "none") // where it can't keep the count
	for range 2 * lineHourly {
		if s := h.lineNow(t, now); s.Text != errNoCount.Error() {
			t.Fatalf("%+v", s)
		}
	}
	h.t.dir = dir
	h.t.test = func(context.Context, int64) (speedTest, int64, int64, error) { return speedTest{}, 1, 0, errStalled }
	h.lineNow(t, now)
	h.t.test = works
	for range lineHourly - 1 {
		if s := h.lineNow(t, now); s.State != "done" {
			t.Fatalf("%+v", s)
		}
	}
	if _, no := h.beginLine(now); no == nil || no.Reason != "hourly" {
		t.Errorf("%+v", no)
	}
}

// A phone that slept gets its result also if another phone's test came after it.
func TestALineResultWaitsForItsPhone(t *testing.T) {
	h := atHomeServer(t)
	now := time.Now()
	look := func(id string) (int, string) {
		w := ask4(h, "GET", "/"+testKey+"/api/line/"+id)
		return w.Code, w.Body.String()
	}
	begin := func(now time.Time) string {
		id, no := h.beginLine(now)
		if no != nil {
			t.Fatalf("%+v", no)
		}
		h.jobs.Wait()
		return id
	}
	a := begin(now)
	h.t.test = func(context.Context, int64) (speedTest, int64, int64, error) {
		return speedTest{}, 0, 0, refusedTest{"busy", time.Minute}
	}
	b := begin(now)
	if code, text := look(a); code != 200 || !strings.Contains(text, `"down":100`) {
		t.Errorf("the first phone: %d %s", code, text)
	}
	if code, text := look(b); code != 200 || !strings.Contains(text, `"failed"`) {
		t.Errorf("the second phone: %d %s", code, text)
	}
	// They don't pile up.
	for range 2 * lineKept {
		b = begin(now)
	}
	if code, _ := look(b); code != 200 || len(h.lines) != lineKept {
		t.Errorf("%d, %d kept", code, len(h.lines))
	}
	begin(now.Add(time.Hour))
	if code, _ := look(b); code != 404 || len(h.lines) != 1 {
		t.Errorf("an hour later: %d, %d kept", code, len(h.lines))
	}
}

// The command promises a minute, also for a name that is put right soon after the first.
func TestANameIsPutRightWithinAMinute(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newPairWorld(t)
		w.start()
		defer w.stop()
		w.pass(5 * time.Minute)
		for _, name := range []string{"Mums plaec", "Mum's place", "Mum"} {
			w.c.Name = name
			w.c.save(w.dir)
			w.pass(time.Minute)
			var n struct{ Name string }
			if w.site.read(t, w.k, "name", &n); n.Name != name {
				t.Errorf("%q, not %q", n.Name, name)
			}
		}
		// One that the site doesn't take is tried rarely, as before.
		w.site.answer = func(r *http.Request, _ []byte) *http.Response {
			if strings.HasSuffix(r.URL.Path, "name") {
				return siteReply(500, "")
			}
			return nil
		}
		w.site.asked = nil
		w.c.Name = "Cabin"
		w.c.save(w.dir)
		w.pass(time.Hour)
		if n := w.site.count("name"); n < 5 || n > 7 {
			t.Errorf("%d tries in an hour", n)
		}
	})
}

// The site calls a home silent after 5 minutes, and tells its people. A proxy that fails for
// little more than half of that mustn't lead there.
func TestAShortFaultOfAProxyIsNoSilence(t *testing.T) {
	for name, fault := range map[string]func() *http.Response{
		"502":         func() *http.Response { return siteReply(502, "<html>") },
		"its own 404": func() *http.Response { return siteReply(404, "<html>") },
		"its own 200": func() *http.Response { return siteReply(200, "<html>") },
	} {
		t.Run(name, func(t *testing.T) {
			for _, long := range []time.Duration{70 * time.Second, 3*time.Minute + 12*time.Second, 4*time.Minute + 40*time.Second} {
				synctest.Test(t, func(t *testing.T) {
					w := newPairWorld(t)
					var until, heard time.Time
					var gap time.Duration
					w.site.answer = func(r *http.Request, _ []byte) *http.Response {
						now := time.Now()
						if now.Before(until) {
							return fault()
						}
						if !heard.IsZero() {
							gap = max(gap, now.Sub(heard))
						}
						heard = now
						return nil
					}
					w.start()
					defer w.stop()
					w.pass(10 * time.Minute)
					w.site.mu.Lock()
					until = heard.Add(long) // the worst case: it begins right after a state
					w.site.mu.Unlock()
					w.pass(20 * time.Minute)
					if gap <= time.Minute || gap >= 5*time.Minute {
						t.Errorf("%v without a state after a fault of %v", gap, long)
					}
				})
			}
		})
	}
}

// Only the site itself can say that it doesn't know the home. After a longer fault of a proxy
// the home is back within minutes, and nobody is told that it was deleted.
func TestAProxysOwn404(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newPairWorld(t)
		w.start()
		defer w.stop()
		w.pass(5 * time.Minute)
		w.site.answer = func(*http.Request, []byte) *http.Response { return siteReply(404, "<html>") }
		w.pass(32 * time.Minute)
		if line := pairLine(w.dir, w.now()); strings.Contains(w.log()+line, "doesn't know") || !strings.Contains(line, "error (404)") {
			t.Errorf("%s\n%s", line, w.log())
		}
		w.site.answer, w.site.asked = nil, nil
		w.pass(5*time.Minute + 10*time.Second)
		if w.site.count("state") == 0 {
			t.Error("still waits")
		}
	})
}
