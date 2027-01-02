package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	alertGap    = 15 * time.Minute // between messages
	alertKeep   = 24 * time.Hour   // to try again
	alertLook   = 10 * time.Second // how often to see if anything is due
	alertReload = 30 * time.Second // how often to see if the settings changed
	sameOutage  = 10 * time.Minute // one that was cut off may go on this much later
	cutWaits    = 5                // calls of now(), about a minute apart, for that to show
	alertLines  = 10
	maxEvents   = 200
)

// alertEvent is one outage to tell about.
type alertEvent struct {
	Outage outage `json:"outage"`
	// Key stays the same while Outage.Start may be of an earlier part.
	Key ms `json:"key"`
	// Told means that a message said it is down.
	Told bool `json:"told,omitempty"`
	// Cut means the finder stopped looking before it ended.
	Cut  bool `json:"cut,omitempty"`
	Wait int  `json:"wait,omitempty"`
	// Before is the part from before the finder stopped looking, if it went on after that.
	Before *outage `json:"before,omitempty"`
}

func (e *alertEvent) is(o outage) bool {
	return e.Key == o.Start && e.Outage.Fault.check() == o.Fault.check()
}

// alertQueue is what alerts.json holds. It is saved before anything is sent, so a
// restart loses nothing. If the power goes after a message was sent and before that
// was saved, the message comes twice, which is better than not at all.
type alertQueue struct {
	Going []*alertEvent `json:"going,omitempty"` // not over yet
	Held  []*alertEvent `json:"held,omitempty"`  // cut off; may go on
	Ready []*alertEvent `json:"ready,omitempty"` // over, and to be sent
	More  int           `json:"more,omitempty"`  // left out, as there were too many
	Last  ms            `json:"last,omitempty"`  // when the last message was sent
	Slow  *slowSpell    `json:"slow,omitempty"`  // older finders skip it
}

// alerts collects outages from the watcher, and sends them from a goroutine of its own,
// so that a slow service never holds up the checks.
type alerts struct {
	dir string
	say func(format string, args ...any)
	// visit is the function of that name, except in tests.
	visit func(ctx context.Context, address, text string) error

	mu       sync.Mutex // never held while sending
	settings alertSettings
	on       bool
	problem  string // said about the settings
	q        alertQueue
	saved    string
	broken   bool

	// Only the sender uses these. They follow Go's own clock, as the computer's may be changed.
	nextSend, nextCall, nextLook time.Time
	fails                        int
	callFailed                   bool
}

func openAlerts(dir string, say func(string, ...any)) *alerts {
	a := &alerts{dir: dir, say: say, visit: visit}
	a.reload()
	if !a.on && a.problem == "" {
		return a
	}
	b, err := readSmall(filepath.Join(dir, queueName))
	if err == nil {
		err = json.Unmarshal(b, &a.q)
	}
	if err != nil {
		a.q = alertQueue{}
		if !errors.Is(err, fs.ErrNotExist) {
			say("Couldn't read which alerts were still to be sent, so older ones are forgotten.")
		}
	}
	a.q.tidy()
	if a.on && !a.settings.Slow {
		a.q.Slow = nil
	}
	a.q.Slow = a.q.Slow.restarted()
	// Whatever was going on, nobody was looking since.
	for _, e := range a.q.Going {
		a.q.hold(e)
	}
	a.q.Going = nil
	// A clock that was set back mustn't silence alerts for longer than usual.
	wait := a.q.Last.time().Add(alertGap).Sub(clock())
	a.nextSend = time.Now().Add(min(max(0, wait), alertGap))
	return a
}

// tidy drops what can't be right, as files can be damaged.
func (q *alertQueue) tidy() {
	bad := func(e *alertEvent) bool {
		return e == nil || e.Outage.Start <= 0 || e.Outage.End < e.Outage.Start || e.Outage.End > ms(1)<<50
	}
	for _, l := range []*[]*alertEvent{&q.Going, &q.Held, &q.Ready} {
		*l = slices.DeleteFunc(*l, bad)
	}
	if !q.Slow.good() {
		q.Slow = nil
	}
	q.trim()
}

func (q *alertQueue) trim() {
	if n := len(q.Ready) - maxEvents; n > 0 {
		q.Ready = slices.Delete(q.Ready, 0, n)
		q.More += n
	}
}

func (q *alertQueue) hold(e *alertEvent) {
	e.Cut, e.Wait = true, cutWaits
	q.Held = append(q.Held, e)
}

// resume finds the part of an outage from before the finder stopped looking.
func (q *alertQueue) resume(o outage) *alertEvent {
	i := slices.IndexFunc(q.Held, func(h *alertEvent) bool {
		gap := o.Start - h.Outage.End
		return h.Outage.Fault.check() == o.Fault.check() && gap > -ms(sameOutage.Milliseconds()) && gap <= ms(sameOutage.Milliseconds())
	})
	if i < 0 {
		return &alertEvent{Outage: o, Key: o.Start}
	}
	e := q.Held[i]
	before := e.Outage
	e.Before = &before
	q.Held = slices.Delete(q.Held, i, i+1)
	e.Key, e.Cut, e.Wait = o.Start, false, 0
	return e
}

// update takes over what is known now, but not an earlier start. After a restart the finder can't
// know yet which steps usually answer, so what it found before that counts, if it says more.
func (e *alertEvent) update(o outage) {
	o.Start = min(o.Start, e.Outage.Start)
	if b := e.Before; b != nil && !b.Offline && o.Fault.vaguer(b.Fault) {
		o.Fault, o.VPN = b.Fault, b.VPN
	}
	e.Outage = o
}

// vaguer means that it fits the other fault, and only says less.
func (f fault) vaguer(than fault) bool {
	switch f {
	case unclear:
		return than == atHome || than == onLine || than == beyond || than == pastHome
	case pastHome:
		return than == onLine || than == beyond
	}
	return false
}

func (q *alertQueue) find(o outage) *alertEvent {
	if i := slices.IndexFunc(q.Going, func(e *alertEvent) bool { return e.is(o) }); i >= 0 {
		return q.Going[i]
	}
	return q.resume(o)
}

// now is told once a minute what is going on.
func (a *alerts) now(open []*outage) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.on {
		return
	}
	var going []*alertEvent
	for _, o := range open {
		if o != nil {
			e := a.q.find(*o)
			e.update(*o)
			going = append(going, e)
		}
	}
	a.q.Going = going
	on := func(f fault) bool {
		return slices.ContainsFunc(going, func(e *alertEvent) bool { return e.Outage.Fault.check() == f })
	}
	a.q.Held = slices.DeleteFunc(a.q.Held, func(e *alertEvent) bool {
		kind := e.Outage.Fault.check()
		if on("") || kind == siteDown && on(lookups) {
			return false // it can't be seen now
		}
		// A single check without the internet would be in `open`, so that is over. The others need
		// some time to fail again.
		if e.Wait--; kind != "" && e.Wait > 0 {
			return false
		}
		a.ready(e)
		return true
	})
	a.save()
}

// takeBack drops what was going on, as it was no outage. That doesn't show that the internet works.
func (a *alerts) takeBack() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.on {
		a.q.Going = nil
		a.save()
	}
}

// over is told when an outage ended, or was cut off.
func (a *alerts) over(o outage, cut bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.on {
		return
	}
	e := a.q.find(o)
	e.update(o)
	a.q.Going = slices.DeleteFunc(a.q.Going, func(g *alertEvent) bool { return g == e })
	if cut {
		a.q.hold(e)
	} else {
		a.ready(e)
	}
	a.save()
}

func (a *alerts) ready(e *alertEvent) {
	if e.Told || a.long(e) {
		e.Wait = 0
		a.q.Ready = append(a.q.Ready, e)
		a.q.trim()
	}
}

func (a *alerts) long(e *alertEvent) bool {
	return e.Outage.End-e.Outage.Start >= a.settings.After
}

func (a *alerts) save() {
	b, err := json.Marshal(a.q)
	if err == nil && string(b) == a.saved {
		return
	}
	if err == nil {
		err = savePrivately(a.dir, queueName, b)
	}
	if err == nil {
		a.saved = string(b)
	} else if !a.broken {
		a.say("Couldn't save which alerts are still to be sent: %v", err)
	}
	a.broken = err != nil
}

// reload sees if "finder alert" changed anything. It never stops the finder.
func (a *alerts) reload() {
	c, err := loadAlertSettings(a.dir)
	a.mu.Lock()
	defer a.mu.Unlock()
	problem := ""
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		problem = fmt.Sprintf("Outage alerts are off: %v. Set them up again with \"finder alert\".", err)
	}
	if problem != "" && problem != a.problem {
		a.say("%s", problem)
	}
	a.problem = problem
	if on := err == nil; on != a.on {
		if a.on = on; on {
			a.say("Outage alerts are on.")
		} else {
			if problem == "" {
				a.say("Outage alerts are off.")
				a.q, a.saved = alertQueue{}, ""
			} // or they may only be unreadable for a moment, and what waits is still to be sent
		}
	}
	if !a.on && problem == "" {
		os.Remove(filepath.Join(a.dir, queueName))
	}
	if err == nil && c.Slow != a.settings.Slow {
		if c.Slow {
			a.say("Alerts about slow internet are on.")
		} else {
			a.say("Alerts about slow internet are off.")
		}
	}
	if err == nil && !c.Slow {
		a.q.Slow = nil
	}
	if c != a.settings {
		a.settings, a.fails, a.nextCall = c, 0, time.Time{}
	}
}

// due is the message to send now, and what it is about.
func (a *alerts) due(now time.Time) (text string, about, going []*alertEvent) {
	old := at(now.Add(-alertKeep))
	a.q.Ready = slices.DeleteFunc(a.q.Ready, func(e *alertEvent) bool { return e.Outage.End < old })
	var lines []string
	for _, e := range a.q.Ready {
		about = append(about, e)
		lines = append(lines, e.tell(now, false))
	}
	for _, e := range a.q.Going {
		if e.Outage.Fault == siteDown && !e.Told && a.long(e) {
			going = append(going, e)
			lines = append(lines, e.tell(now, true))
		}
	}
	if len(lines) == 0 {
		return "", nil, nil
	}
	more := a.q.More
	if n := len(lines) - alertLines; n > 0 { // the latest matter most
		lines, more = lines[n:], more+n
	}
	if more > 0 {
		lines = append(lines, fmt.Sprintf("Before that: %d more. \"finder report\" has them all.", more))
	}
	return strings.Join(lines, "\n"), about, going
}

func (a *alerts) send(ctx context.Context) {
	a.mu.Lock()
	if !a.on || time.Now().Before(a.nextSend) {
		a.mu.Unlock()
		return
	}
	text, about, going := a.due(clock())
	text, spell, over := a.withSpeed(text, clock())
	address, more := a.settings.Address, a.q.More
	a.mu.Unlock()
	if text == "" {
		return
	}
	err := a.visit(ctx, address, text)
	if spell != nil {
		a.mu.Lock()
		a.spoke(spell, over, err == nil)
		a.mu.Unlock()
	}
	if ctx.Err() != nil && err != nil {
		return // it is saved, and sent after the restart
	}
	if err != nil {
		if a.fails == 0 {
			a.say("Couldn't send an alert: %v. Trying again for a day.", err)
		}
		a.fails = min(a.fails+1, 4)
		a.nextSend = time.Now().Add(min(alertGap, time.Minute<<(a.fails-1)))
		return
	}
	a.fails, a.nextSend = 0, time.Now().Add(alertGap)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.q.Ready = slices.DeleteFunc(a.q.Ready, func(e *alertEvent) bool { return slices.Contains(about, e) })
	for _, e := range going {
		e.Told = true // even if it has ended meanwhile
	}
	a.q.More, a.q.Last = max(0, a.q.More-more), at(clock())
	if a.on {
		a.save()
	}
	a.say("Sent an alert.")
}

// call shows a service outside that this home is online.
func (a *alerts) call(ctx context.Context) {
	a.mu.Lock()
	address, now := a.settings.Call, time.Now()
	due := a.on && address != "" && !now.Before(a.nextCall)
	a.mu.Unlock()
	if !due {
		return
	}
	next := callEvery
	err := a.visit(ctx, address, "")
	if err != nil && ctx.Err() == nil {
		next = callAgain
		if !a.callFailed {
			a.say("Couldn't call the second alert address: %v. Trying again every minute.", err)
		}
	}
	a.callFailed = err != nil
	a.mu.Lock()
	defer a.mu.Unlock()
	a.nextCall = now.Add(next)
}

// run sends what is due until ctx ends.
func (a *alerts) run(ctx context.Context) {
	tick := time.NewTicker(alertLook)
	defer tick.Stop()
	a.nextLook = time.Now().Add(alertReload)
	for {
		if now := time.Now(); !now.Before(a.nextLook) {
			a.nextLook = now.Add(alertReload)
			a.reload()
		}
		a.send(ctx)
		a.call(ctx)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// alerting is a journal that also tells the alerts.
type alerting struct {
	journal
	alerts *alerts
	w      *watcher
}

func (j *alerting) outage(o outage) {
	j.journal.outage(o)
	if o.Fault == noSix {
		return // programs go on over IPv4, so it isn't worth a message
	}
	j.alerts.over(o, j.w.cut)
}

func (j *alerting) now(h hour, open ...*outage) {
	j.journal.now(h, open...)
	if j.w.cut {
		j.alerts.takeBack()
		return
	}
	j.alerts.now(slices.DeleteFunc(slices.Clone(open), func(o *outage) bool { return o != nil && o.Fault == noSix }))
}
