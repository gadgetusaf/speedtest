package main

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

// longSite serves the real page and policy.
func longSite(t *testing.T, c Config) client {
	t.Helper()
	files := fstest.MapFS{}
	for _, name := range []string{"index.html", "privacy.html"} {
		b, err := os.ReadFile("../web/" + name)
		if err != nil {
			t.Fatal(err)
		}
		files[name] = &fstest.MapFile{Data: b}
	}
	return serve(t, c, files)
}

func TestLongTestIsOffUnlessAsked(t *testing.T) {
	out, err := srvhandlerRulesCommand(t, "-help").CombinedOutput()
	if _, after, ok := strings.Cut(string(out), "  -long-test\n"); err != nil || !ok || strings.Contains(strings.SplitN(after, "\n", 2)[0], "default true") {
		t.Errorf("-long-test: %v, %s", err, out)
	}
	for _, on := range []bool{false, true} {
		c := longSite(t, Config{LongTest: on, Log: newLog(t, "full")})
		want := `name="long-test" content=""`
		if on {
			want = `name="long-test" content="on"`
		}
		if _, _, page := c.do("GET", "/", nil); !strings.Contains(page, want) {
			t.Errorf("%v: the page isn't told", on)
		}
		if _, _, policy := c.do("GET", "/privacy", nil); strings.Contains(policy, "the test of one minute") != on {
			t.Errorf("%v: the policy is wrong", on)
		}
	}
}

// The switch only shows the tool: a minute fits into what the server lets any test take, and
// the limits are the same either way.
func TestLongTestChangesNoLimit(t *testing.T) {
	for _, on := range []bool{false, true} {
		g := newRegistry(Limits{MaxTests: 1, PerHour: 2, VisitorBytes: 1000})
		g.long = on
		start := time.Now()
		id, no := g.begin("a", start)
		if no != nil {
			t.Fatal(no)
		}
		s := g.tests[id]
		if g.find(id, start.Add(75*time.Second)) == nil {
			t.Errorf("%v: a minute and its preparations don't fit", on)
		}
		if g.find(id, start.Add(testLife)) != nil {
			t.Errorf("%v: it goes on after %v", on, testLife)
		}
		s.transfers = 1
		s.moved.Store(int64(60 * time.Second))
		if _, no := g.begin("b", start.Add(61*time.Second)); no == nil || no.Reason != "busy" {
			t.Errorf("%v: it holds no place: %+v", on, no)
		}
		g.countSent(s, 999)
		s.seconds.Store(longTest)
		s.second.Store(-1)
		g.countSent(s, 1) // the limit is reached, after more seconds than a usual test has
		if g.tests[id] != nil || s.over.Err() == nil {
			t.Errorf("%v: it goes on past the visitor's data", on)
		}
		if _, no := g.begin("a", start.Add(62*time.Second)); no == nil || no.Reason != "client_daily" {
			t.Errorf("%v: its data doesn't count: %+v", on, no)
		}
	}
}

func TestLongTestIsLoggedAsItself(t *testing.T) {
	l := newLog(t, "full")
	c := serve(t, Config{Log: l, LongTest: true}, nil)
	_, _, body := c.do("POST", "/api/test", nil)
	var v struct{ ID string }
	json.Unmarshal([]byte(body), &v)
	c.do("GET", "/api/test/"+v.ID+"/download?bytes=1000", nil)
	c.do("DELETE", "/api/test/"+v.ID+"?long", nil)
	if n := c.reg.completed.Load(); n != 1 {
		t.Errorf("%d completed", n)
	}
	rs := l.logged(t)
	if len(rs) != 1 || rs[0].End != endLongTest || rs[0].Result != nil || rs[0].Sent != 1000 || rs[0].Received != 0 {
		t.Errorf("got %+v", rs)
	}
	if endings[endLongTest] == "" {
		t.Error("the owner isn't told what that is")
	}
}

func TestOthersInAPartOfALongTest(t *testing.T) {
	for _, tc := range []struct {
		name          string
		on            bool
		down          float64
		others        int64 // in the last 5 of 60 seconds, in which we move 500
		before, notes bool
	}{
		{"alone", true, 0, 0, false, false},
		{"a short test at the end", true, 0, 300, false, true},
		{"next to nothing", true, 0, 40, false, false},
		{"room for both", true, 1e9, 300, false, false},
		{"over before our data began", true, 0, 0, true, false},
		{"not offered", false, 0, 300, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newRegistry(Limits{})
			g.long, g.down.most = tc.on, tc.down
			now := time.Now()
			mine, _ := g.begin("a", now)
			other, _ := g.begin("b", now)
			a, b := g.tests[mine], g.tests[other]
			if tc.before {
				g.countSent(b, 5000)
			}
			g.noticeOthers(a, now.Add(2*time.Second))
			got := false
			for i := 3; i <= 62; i++ {
				g.countSent(a, 100)
				if i > 57 {
					g.countSent(b, tc.others/5)
				}
				got = g.noticeOthers(a, now.Add(time.Duration(i)*time.Second))
			}
			if got != tc.notes {
				t.Errorf("got %v", got)
			}
			if tc.others == 300 && g.crowded(a) {
				t.Error("the count over the whole test would have been enough")
			}
		})
	}
}
