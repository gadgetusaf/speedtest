package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// slowHome is a home with alerts about slow internet, whose line has 30 Mbps instead of 100 in
// the given hours.
func slowHome(t *testing.T, c alertSettings, from, to time.Duration) (*home, *phone) {
	h := &home{t: t, calm: true, perDay: 24, seed: 7, net: &fakeNet{}, dir: t.TempDir()}
	h.speed = func(now time.Duration) (float64, float64) {
		if now >= from && now < to {
			return 30, 20
		}
		return 100, 20
	}
	alertsOn(t, h.dir, c)
	p := &phone{start: time.Now()}
	h.visit = p.visit(h.net)
	return h, p
}

func TestSlowInternetIsToldOnceAndWhenItIsOver(t *testing.T) {
	const h = time.Hour
	on := alertSettings{After: two, Slow: true}
	const slow, back = "The internet seemed slow at", "The speed is back to usual: 100 Mbps down and 20 Mbps up at"
	inHomes(t, func(t *testing.T) {
		x, p := slowHome(t, on, 12*h, 40*h)
		for range 30 { // also over restarts
			x.live(2 * h)
		}
		wantMessages(t, p, slow, back)
		if len(p.at) != 2 {
			return
		}
		if p.at[0] < 12*h || p.at[0] > 16*h || p.at[1] < 40*h || p.at[1] > 44*h {
			t.Errorf("told at %v", p.at)
		}
		for _, part := range []string{"30 Mbps down and 20 Mbps up, where 100 Mbps and 20 Mbps are usual", "test before that was low too", "isn't known what else your home"} {
			if !strings.Contains(p.messages[0], part) {
				t.Errorf("no %q in %q", part, p.messages[0])
			}
		}
		if strings.Contains(p.messages[0], "Wi-Fi") || !strings.Contains(p.messages[1], "It was low since") {
			t.Errorf("%q", p.messages)
		}
	})
	t.Run("over Wi-Fi", func(t *testing.T) {
		inHomes(t, func(t *testing.T) {
			x, p := slowHome(t, on, 12*h, 40*h)
			x.how = connection{How: byWifi}
			x.live(20 * h)
			wantMessages(t, p, "on Wi-Fi, which may be the reason")
		})
	})
	t.Run("off unless asked for", func(t *testing.T) {
		inHomes(t, func(t *testing.T) {
			x, p := slowHome(t, alertSettings{After: two}, 12*h, 40*h)
			x.live(60 * h)
			wantMessages(t, p)
		})
	})
	t.Run("nobody could be told until it was over", func(t *testing.T) {
		inHomes(t, func(t *testing.T) {
			x, p := slowHome(t, on, 12*h, 20*h)
			p.broken = func(now time.Duration) error {
				if now < 28*h {
					return errors.New("no")
				}
				return nil
			}
			x.live(40 * h)
			wantMessages(t, p, slow)
			if len(p.messages) == 1 && !strings.Contains(p.messages[0], back) {
				t.Errorf("%q", p.messages)
			}
		})
	})
	// After two weeks, the slow tests are what is usual. That isn't "back".
	t.Run("for weeks", func(t *testing.T) {
		inHomes(t, func(t *testing.T) {
			x, p := slowHome(t, on, 24*h, 1000*24*h)
			x.perDay = 4
			x.live(35 * 24 * h)
			wantMessages(t, p, slow)
		})
	})
}

func slowAlerts(t *testing.T, dir string, sent *[]string) *alerts {
	a := openAlerts(dir, func(string, ...any) {})
	a.nextSend = time.Time{}
	a.visit = func(_ context.Context, _, text string) error { *sent = append(*sent, text); return nil }
	return a
}

func TestWhatCountsAsSlow(t *testing.T) {
	low := speedTest{At: at(clock()), Down: 30, Up: 20, Home: "quiet", Low: true, Again: true}
	for name, c := range map[string]struct {
		change func(*speedTest)
		want   int
	}{
		"confirmed":    {func(*speedTest) {}, 1},
		"only once":    {func(r *speedTest) { r.Again = false }, 0},
		"home busy":    {func(r *speedTest) { r.Low, r.Home = false, "busy" }, 0},
		"asked for it": {func(r *speedTest) { r.Asked = true }, 0},
	} {
		dir := t.TempDir()
		alertsOn(t, dir, alertSettings{After: two, Slow: true})
		var sent []string
		a := slowAlerts(t, dir, &sent)
		r := low
		c.change(&r)
		a.speed(r, 100, 20)
		a.send(t.Context())
		if len(sent) != c.want {
			t.Errorf("%s: %q", name, sent)
		}
		if name == "confirmed" && strings.Contains(strings.Join(sent, ""), "isn't known") {
			t.Errorf("the home was quiet: %q", sent)
		}
	}
}

// A finder that dies at the worst moment, over and over, must not send the same again.
func TestCrashesDontRepeatSlowAlerts(t *testing.T) {
	dir := t.TempDir()
	alertsOn(t, dir, alertSettings{After: two, Slow: true})
	var sent []string
	r := speedTest{At: at(clock()), Down: 30, Up: 20, Home: "quiet", Low: true, Again: true}
	crash := func(a *alerts) {
		defer func() { recover() }()
		a.visit = func(_ context.Context, _, text string) error { sent = append(sent, text); panic("the power went") }
		a.send(t.Context())
	}
	a := slowAlerts(t, dir, &sent)
	a.speed(r, 100, 20)
	crash(a)
	for range 5 {
		b := slowAlerts(t, dir, &sent)
		r.At += 600_000
		b.speed(r, 100, 20)
		crash(b)
	}
	if len(sent) != 1 {
		t.Errorf("sent %q", sent)
	}
	b := slowAlerts(t, dir, &sent)
	b.speed(speedTest{At: r.At + 1, Down: 95, Up: 20}, 100, 20)
	crash(b)
	crash(slowAlerts(t, dir, &sent))
	if len(sent) != 2 || !strings.Contains(sent[1], "back to usual") {
		t.Errorf("sent %q", sent)
	}
	// If nothing can be saved, a restart would forget that it was sent.
	c := slowAlerts(t, dir, &sent)
	c.speed(r, 100, 20)
	c.dir = filepath.Join(dir, "gone")
	if c.send(t.Context()); len(sent) != 2 {
		t.Errorf("sent without a note of it: %q", sent[2:])
	}
}

func TestQueuesOfOtherFinders(t *testing.T) {
	// An older one reads only what it knows, and that must still make sense to it.
	type older struct {
		Going, Held, Ready []*alertEvent
		More               int
		Last               ms
	}
	now := at(clock())
	b, _ := json.Marshal(alertQueue{Last: now, Slow: &slowSpell{Since: now, Down: 1, Up: 1, UsualDown: 9, UsualUp: 9}})
	var o older
	if err := json.Unmarshal(b, &o); err != nil || o.Last != now || len(o.Going)+len(o.Held)+len(o.Ready) != 0 {
		t.Errorf("%+v, %v", o, err)
	}
	good := fmt.Sprintf(`{"since":%d,"down":30,"up":20,"usualDown":100,"usualUp":20}`, now)
	for slow, kept := range map[string]bool{
		good: true, "null": false, `{"since":-5}`: false, strings.Replace(good, `"down":30`, `"down":-30`, 1): false, strings.Replace(good, "}", `,"back":9}`, 1): false,
	} {
		dir := t.TempDir()
		alertsOn(t, dir, alertSettings{After: two, Slow: true})
		os.WriteFile(filepath.Join(dir, queueName), []byte(fmt.Sprintf(`{"ready":[{"outage":{"start":%d,"end":%d,"fault":"line"},"key":1}],"slow":%s}`, now-200_000, now, slow)), 0o600)
		var sent []string
		a := slowAlerts(t, dir, &sent)
		a.send(t.Context())
		if len(sent) != 1 || !strings.Contains(sent[0], "The internet was out") || strings.Contains(sent[0], "seemed slow") != kept {
			t.Errorf("%s: %q", slow, sent)
		}
	}
}

// A full message mustn't grow past what Discord takes.
func TestSlowAlertsWaitForRoom(t *testing.T) {
	dir := t.TempDir()
	alertsOn(t, dir, alertSettings{After: two, Slow: true})
	var sent []string
	a := slowAlerts(t, dir, &sent)
	for i := range ms(20) {
		a.q.Ready = append(a.q.Ready, &alertEvent{Outage: outage{Start: at(clock()) - 86_000_000 - i, End: at(clock()), Fault: onLine}})
	}
	a.speed(speedTest{At: at(clock()), Down: 30, Up: 20, Low: true, Again: true, Home: "unknown", How: byWifi}, 100, 20)
	a.send(t.Context())
	a.nextSend = time.Time{}
	a.send(t.Context())
	all := strings.Join(sent, "\n")
	if strings.Count(all, "seemed slow") != 1 || len(sent[0]) > 2000 {
		t.Errorf("%d letters first: %q", len(sent[0]), sent)
	}
}

func TestTurningSlowAlertsOn(t *testing.T) {
	s, all := pretend(t, nil)
	dir := t.TempDir()
	set := func(in string) string {
		var out bytes.Buffer
		if err := setUpAlerts(t.Context(), dir, nil, strings.NewReader(in), &out); err != nil {
			fmt.Fprint(&out, "error: ", err)
		}
		return out.String()
	}
	saved := func() alertSettings { c, _ := loadAlertSettings(dir); return c }
	first := alertSettings{Address: s.URL + "/" + alertSecret, Call: s.URL + "/call", After: two}
	if out := set(first.Address + "\n" + first.Call + "\n\n"); saved() != first || !strings.Contains(out, "will then see your speeds") {
		t.Errorf("by default: %+v\n%s", saved(), out)
	}
	n := len(*all)
	yes := first
	yes.Slow = true
	if out := set("\ny\n"); saved() != yes || !strings.Contains(out, "slow internet are off") || !strings.Contains(out, "low twice in a row") || len(*all) != n {
		t.Errorf("turned on: %+v\n%s", saved(), out)
	}
	if out := set("\n\n"); saved() != yes || !strings.Contains(out, "slow internet are on") || !strings.Contains(out, "nothing was changed") {
		t.Errorf("looked at: %+v\n%s", saved(), out)
	}
	if out := set("\nmaybe\n"); saved() != yes || !strings.Contains(out, "neither y nor n") {
		t.Errorf("nonsense: %+v\n%s", saved(), out)
	}
	if set("\nNo"); saved() != first {
		t.Errorf("turned off: %+v", saved())
	}
	// What older finders saved has no such choice.
	alertsOn(t, dir, alertSettings{After: two})
	if b, _ := os.ReadFile(filepath.Join(dir, alertName)); strings.Contains(string(b), "slow") || saved().Slow {
		t.Errorf("%s", b)
	}
}

func TestSlowAlertsTurnedOffForgetWhatWaits(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		dir := t.TempDir()
		alertsOn(t, dir, alertSettings{After: two, Slow: true})
		var sent []string
		a := slowAlerts(t, dir, &sent)
		a.speed(speedTest{At: at(clock()), Down: 30, Up: 20, Low: true, Again: true}, 100, 20)
		alertsOn(t, dir, alertSettings{After: two})
		a.reload()
		a.send(t.Context())
		if len(sent) != 0 {
			t.Errorf("sent %q", sent)
		}
	})
}
