package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"slices"
	"sync"
	"time"

	"speedtest/version"
)

// The running finder tells the paired site about once a minute that this home is there, and
// which outages are going on. The results go when they changed: at once after an outage, soon
// after a speed test, and else once an hour, when an hour is complete. The hour under way is
// left out, as it would change every time.

const (
	pairLook     = 5 * time.Second  // how often to see if anything is due
	pairReload   = 30 * time.Second // how often to see if "finder pair" changed anything
	pairSave     = 5 * time.Minute  // the time of the last contact; SD cards wear out
	stateFrom    = 55 * time.Second
	stateTo      = 65 * time.Second // a random moment, so that homes don't all send at once
	resultsEvery = 10 * time.Minute // at most
	resultsSoon  = 3 * time.Minute  // a random wait up to this, as every hour ends at the same time
	hourLate     = 5 * time.Minute  // for an hour that the watcher never ended
	askRarely    = time.Hour        // when the site keeps saying that it doesn't know this home
	askLess      = 5 * time.Minute  // when it answers with errors
	askSoon      = 45 * time.Second // when it just began to
	soonFor      = 4 * time.Minute  // the site calls a home silent after 5 without a state
	quietFail    = 10 * time.Minute // before a site that can't be reached is worth a line
	mostUnpacked = 4_900_000        // the page reads up to 5 MB
)

// openOutage is an outage in the state.
type openOutage struct {
	Start   ms    `json:"start"`
	Fault   fault `json:"fault"`
	Offline bool  `json:"offline,omitempty"`
	VPN     bool  `json:"vpn,omitempty"`
}

func (o openOutage) is(x outage) bool {
	return o.Start == x.Start && o.Fault.check() == x.Fault.check()
}

type homeState struct {
	At      ms           `json:"at"`
	Open    []openOutage `json:"open"`
	Results int64        `json:"results,omitempty"`
	Made    ms           `json:"made,omitempty"`
	// The date of this finder's version, such as 2027-01-31, if it has one. Older pages ignore it.
	Finder string `json:"finder,omitempty"`
}

// versions is what the site has now.
type versions struct{ Now, State, Results, Name int64 }

func (v versions) good() bool {
	for _, n := range []int64{v.State, v.Results, v.Name} {
		if n < 0 || n > mostVersion {
			return false
		}
	}
	return v.Now > 0
}

// pairSender does all of it in a goroutine of its own, so that a slow site never holds up
// the checks. What the watcher tells it only touches what `mu` guards.
type pairSender struct {
	dir string
	b   *beside
	say func(format string, args ...any)
	// Tests replace these.
	luck   func() float64
	now    func() time.Time // the computer's clock, which may be changed; waits follow Go's own
	load   func(now time.Time) (results, error)
	client func(site string) *http.Client

	mu     sync.Mutex
	open   []openOutage
	news   bool // the results changed
	urgent bool // an outage is over, so this may be the first moment that anything gets out
	wake   chan struct{}

	// Only its own goroutine uses these.
	c        pairing
	k        homeKeys
	on       bool
	problem  string // said about pair.json
	http     *http.Client
	s, saved pairState

	nextLook, nextState, nextSave, nextName time.Time
	held                                    time.Time // the site said to wait until then
	due, floor                              time.Time // the results: when to send, and not before
	changed                                 bool
	left                                    ms // when the hour that was left out is over
	lost, resultFails, unknown              int
	failing                                 time.Time // since then nothing gets through
	said                                    bool      // and that was logged
}

func newPairSender(dir, watched string, b *beside, say func(string, ...any), luck func() float64) *pairSender {
	p := &pairSender{
		dir: dir, b: b, say: say, luck: luck, now: clock, client: pairClient, wake: make(chan struct{}, 1),
		load: func(now time.Time) (results, error) { return load(dir, now) },
	}
	p.s = loadPairState(dir)
	p.saved = p.s
	p.s.Watched = homeSite(watched)
	return p
}

// pairJournal is a journal that also tells the sender.
type pairJournal struct {
	journal
	p *pairSender
}

func (j pairJournal) outage(o outage) {
	j.journal.outage(o)
	j.p.over(o)
}

func (j pairJournal) hour(h hour) {
	j.journal.hour(h)
	j.p.more(false)
}

func (j pairJournal) now(h hour, open ...*outage) {
	j.journal.now(h, open...)
	j.p.going(open)
}

func (p *pairSender) going(open []*outage) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.open = nil
	for _, o := range open {
		if o == nil || o.Fault == noSix {
			continue // the internet works; the results have it
		}
		f := o.Fault
		if f == noFour {
			f = unclear // a page from before would refuse the whole message
		}
		p.open = append(p.open, openOutage{o.Start, f, o.Offline, o.VPN})
	}
}

func (p *pairSender) over(o outage) {
	p.mu.Lock()
	p.open = slices.DeleteFunc(slices.Clone(p.open), func(x openOutage) bool { return x.is(o) })
	p.mu.Unlock()
	p.more(true)
}

// more says that there are new results.
func (p *pairSender) more(urgent bool) {
	p.mu.Lock()
	p.news, p.urgent = true, p.urgent || urgent
	p.mu.Unlock()
	if urgent {
		select {
		case p.wake <- struct{}{}:
		default:
		}
	}
}

func (p *pairSender) run(ctx context.Context) {
	for ctx.Err() == nil {
		p.tick(ctx)
		select {
		case <-ctx.Done():
		case <-p.wake:
		case <-time.After(pairLook):
		}
	}
	p.keep()
	if p.http != nil {
		p.http.CloseIdleConnections()
	}
}

func (p *pairSender) keep() {
	p.nextSave = time.Now().Add(pairSave)
	if p.s != p.saved && p.s.save(p.dir) == nil { // without it, the site only gets some of it twice
		p.saved = p.s
	}
}

// reload sees if "finder pair" or "finder unpair" was used.
func (p *pairSender) reload() {
	p.nextLook = time.Now().Add(pairReload)
	c, err := loadPairing(p.dir)
	problem := ""
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		problem = "Can't read which site this home is paired with, so nothing is sent. Use \"finder unpair -force\", then pair again."
	}
	if problem != "" && problem != p.problem {
		p.say("%s", problem)
	}
	p.problem = problem
	on := err == nil && c.Invite == ""
	switch {
	case !on:
		if p.on {
			p.http.CloseIdleConnections()
			if problem == "" {
				p.say("This home isn't paired any more.")
			}
		}
		p.on, p.c, p.k, p.http = false, pairing{}, homeKeys{}, nil
		if problem == "" {
			p.s = pairState{Watched: p.s.Watched}
		}
		if p.s != p.saved {
			p.keep()
		}
	case !p.on || c.Key != p.c.Key || c.Site != p.c.Site:
		k, err := c.keys()
		if err != nil {
			return
		}
		p.on, p.c, p.k, p.http = true, c, k, p.client(c.Site)
		if p.s.Home != k.id {
			p.s = pairState{Watched: p.s.Watched, Home: k.id}
		}
		p.lost, p.resultFails, p.unknown, p.failing, p.said = 0, 0, 0, time.Time{}, false
		p.held, p.nextName, p.floor = time.Time{}, time.Time{}, time.Time{}
		p.nextState = time.Now().Add(time.Duration(p.luck() * float64(2*pairLook)))
		p.changed, p.due = true, p.nextState
		p.say("This home is paired with %s, which gets its results.", c.Site)
		p.keep()
	default:
		if c.Name != p.c.Name { // "finder pair" promised it within a minute
			p.nextName, p.nextState = time.Time{}, time.Now()
		}
		p.c = c
	}
}

func (p *pairSender) tick(ctx context.Context) {
	now := time.Now()
	if !now.Before(p.nextLook) {
		p.reload()
	}
	p.mu.Lock()
	news, urgent := p.news, p.urgent
	p.news, p.urgent = false, false
	p.mu.Unlock()
	if p.left > 0 && at(p.now()) >= p.left+ms(hourLate.Milliseconds()) {
		p.left, news = 0, true
	}
	if news && !p.changed {
		p.changed, p.due = true, now.Add(time.Duration(p.luck()*float64(resultsSoon)))
	}
	if urgent {
		p.nextState, p.due = now, now
		if p.http != nil {
			p.http.CloseIdleConnections() // it won't have survived the outage
		}
	}
	if !p.on || now.Before(p.nextState) || now.Before(p.held) {
		return
	}
	if !p.state(ctx) {
		return
	}
	if p.c.Name != "" && p.c.Name != p.s.Name && !now.Before(p.nextName) {
		p.nextName = now.Add(resultsEvery)
		p.name(ctx)
	}
	if p.changed && !now.Before(p.due) && !now.Before(p.floor) && p.results(ctx) {
		p.state(ctx) // so that pages know that these are the latest
	}
	if !now.Before(p.nextSave) {
		p.keep()
	}
}

// put sends something sealed. A site that has a higher version is believed once.
func (p *pairSender) put(ctx context.Context, kind string, last *int64, plain []byte, wait time.Duration, mark func(uploads bool)) (have versions, err error) {
	nonsense := siteRefusal{status: http.StatusOK}
	if mark == nil {
		mark = func(bool) {}
	}
	for range 2 {
		*last = max(*last+1, p.now().UnixMilli())
		if *last > mostVersion {
			*last = 0 // only after a site that lies
			return have, nonsense
		}
		nonce := make([]byte, 12)
		rand.Read(nonce)
		mark(true)
		_, err = askSite(ctx, p.http, p.c.Site, siteAsk{method: http.MethodPut, path: "/api/home/" + kind, k: p.k, version: *last, body: p.k.sealed(nonce, kind, *last, plain), wait: wait, written: func() { mark(false) }}, &have)
		if err == nil && !have.good() {
			err = nonsense
		}
		var no siteRefusal
		if !errors.As(err, &no) || no.status != http.StatusConflict {
			return have, err
		}
		if no.higher < *last || no.higher >= mostVersion {
			return have, nonsense
		}
		*last = no.higher
	}
	return have, err
}

// state says that this home is there. It is false if that didn't get through.
func (p *pairSender) state(ctx context.Context) bool {
	p.nextState = time.Now().Add(stateFrom + time.Duration(p.luck()*float64(stateTo-stateFrom)))
	p.mu.Lock()
	open := append([]openOutage{}, p.open...)
	p.mu.Unlock()
	plain, err := padded(homeState{At: at(p.now()), Open: open[:min(5, len(open))], Results: p.s.Taken, Made: p.s.Made, Finder: version.Day()})
	if err != nil {
		return false
	}
	have, err := p.put(ctx, "state", &p.s.State, plain, sendWait, nil)
	if err != nil {
		p.failed(ctx, err)
		return false
	}
	p.through()
	if have.Results < p.s.Taken { // they were lost there
		p.lost++
		p.s.Print, p.s.Taken, p.s.Made, p.s.From = "", 0, 0, 0
		p.changed, p.due = true, time.Now()
		p.floor = later(p.floor, time.Now().Add(slower(p.lost-1)))
	} else if p.s.Taken > 0 && time.Since(p.floor) > 0 {
		p.lost = 0
	}
	if have.Name < p.s.NameAt {
		p.s.Name = ""
	}
	return true
}

func later(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// slower is the wait after n tries that were for nothing.
func slower(n int) time.Duration {
	if n <= 0 {
		return 0
	}
	return min(askRarely, resultsEvery<<min(n-1, 5))
}

func (p *pairSender) through() {
	p.s.Last = at(p.now())
	if p.s.Trouble != "" {
		p.s.Trouble = ""
		p.keep()
	}
	if p.said {
		p.say("%s hears from this home again.", p.c.Site)
	}
	p.unknown, p.failing, p.said = 0, time.Time{}, false
}

// failed decides when to try again. A site that can't be reached is no outage.
func (p *pairSender) failed(ctx context.Context, err error) {
	if ctx.Err() != nil {
		return
	}
	now := time.Now()
	if p.failing.IsZero() {
		p.failing = now
	}
	var no siteRefusal
	refused := errors.As(err, &no)
	// A proxy can say 403 or 405 too, while the site restarts. So only many in a row count.
	if no.unknown() || no.status == http.StatusForbidden {
		p.unknown++
	} else {
		p.unknown = 0
	}
	if refused {
		// Often at first: a proxy that is back soon mustn't make this home look silent.
		wait := askSoon
		if failing := now.Sub(p.failing); failing >= soonFor {
			wait = min(askLess, failing/2)
		}
		switch {
		case p.unknown > 0:
			wait = min(askRarely, time.Minute<<min(p.unknown-1, 6))
		case no.after > 0:
			wait = max(no.after, time.Minute)
		}
		p.held = now.Add(wait)
		p.nextState = p.held
	}
	if text := err.Error(); text != p.s.Trouble {
		p.s.Trouble = text
		p.keep()
	}
	// Without internet that is no news. A server that restarts isn't either.
	known := p.unknown > 3
	if p.said || !known && (now.Sub(p.failing) < quietFail || !p.b.online.calm(clock(), quietFail/2)) {
		return
	}
	// "finder unpair" may have just deleted it.
	if c, err := loadPairing(p.dir); err != nil || c.Key != p.c.Key {
		p.nextLook = time.Time{}
		return
	}
	p.said = true
	if no.unknown() {
		p.say("%s doesn't know this home any more: someone deleted it there, or \"My homes\" is off. Asking again now and then. \"finder unpair -force\" ends that, and \"finder pair\" with a new invitation pairs it again.", p.c.Site)
		return
	}
	p.say("Couldn't tell %s about this home: %v. Trying again.", p.c.Site, err)
}

func (p *pairSender) name(ctx context.Context) {
	plain, err := padded(map[string]string{"name": p.c.Name})
	if err != nil {
		return
	}
	if _, err := p.put(ctx, "name", &p.s.NameAt, plain, sendWait, nil); err != nil {
		return // the state says what is wrong
	}
	p.s.Name = p.c.Name
	p.keep()
}

// results sends them if they changed, and says if it did.
func (p *pairSender) results(ctx context.Context) bool {
	now := time.Now()
	all, err := p.load(p.now())
	if err != nil {
		p.floor = now.Add(resultsEvery)
		return false
	}
	p.mu.Lock()
	open := slices.Clone(p.open)
	p.mu.Unlock()
	p.left = all.finished(p.now(), open)
	print := all.print()
	if len(all.Hours) == 0 || print == p.s.Print {
		p.changed = false
		return false
	}
	packed, from, err := pack(&all)
	if err != nil {
		p.floor = now.Add(askRarely)
		return false
	}
	// It may fill a slow line for some seconds, so it counts as one of the finder's own tests:
	// what is slow then is nobody's fault. That also keeps it out of those tests' way.
	if !p.b.turn.TryLock() {
		p.floor = now.Add(time.Minute)
		return false
	}
	defer p.b.turn.Unlock()
	sending, stop := context.WithCancel(ctx)
	defer stop()
	var mu sync.Mutex
	on := false
	mark := func(uploads bool) { // it can be told twice that an upload is over
		mu.Lock()
		defer mu.Unlock()
		if uploads && !on {
			p.b.ours.begin(clock(), stop)
		} else if !uploads && on {
			p.b.ours.end(clock())
		}
		on = uploads
	}
	defer mark(false)
	wait := sendWait + time.Duration(len(packed)>>14)*time.Second // 16 KB a second is little
	_, err = p.put(sending, "results", &p.s.Results, packed, wait, mark)
	if err != nil {
		p.resultFails++
		p.floor = now.Add(slower(p.resultFails))
		var no siteRefusal
		if errors.As(err, &no) {
			p.floor = later(p.floor, now.Add(no.after))
		}
		p.s.Print = "" // it may have arrived all the same
		return false
	}
	if from > 0 && p.s.From == 0 {
		p.say("The results are too big for %s, so it only gets those since %s.", p.c.Site, from.time().Format("Jan 2"))
	}
	p.resultFails, p.changed = 0, false
	p.floor = later(p.floor, now.Add(resultsEvery))
	p.s.Print, p.s.Taken, p.s.Made, p.s.From = print, p.s.Results, all.Made, from
	p.keep()
	return true
}

// finished leaves out the hour under way and the outages that aren't over, which the state
// has. It returns when that hour ends, or 0 if there was none.
func (r *results) finished(now time.Time, open []openOutage) (left ms) {
	long := ms(time.Hour.Milliseconds())
	r.Hours = slices.DeleteFunc(r.Hours, func(h hour) bool {
		if h.At <= at(now) && at(now) < h.At+long {
			left = h.At + long
			return true
		}
		return false
	})
	r.Outages = slices.DeleteFunc(r.Outages, func(o outage) bool {
		return slices.ContainsFunc(open, func(x openOutage) bool { return x.is(o) })
	})
	return left
}

// print is the same for the same results, whenever they were exported.
func (r results) print() string {
	r.Made = 0
	b, _ := json.Marshal(r)
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

// pack makes them small enough, if need be without the oldest. `from` is when they then start.
func pack(r *results) (packed []byte, from ms, err error) {
	for range 100 {
		b, err := json.Marshal(r)
		if err != nil {
			return nil, 0, err
		}
		var z bytes.Buffer
		w, _ := gzip.NewWriterLevel(&z, gzip.BestCompression)
		w.Write(b)
		if err := w.Close(); err != nil {
			return nil, 0, err
		}
		share := min(float64(mostSealed-sealExtra)/float64(z.Len()), float64(mostUnpacked)/float64(len(b)))
		if share >= 1 {
			return z.Bytes(), from, nil
		}
		// At least one hour stays. If that isn't enough, there are far too many of the others.
		n := len(r.Hours)
		if n == 1 {
			r.Outages = r.Outages[(len(r.Outages)+1)/2:]
			r.Tests = r.Tests[(len(r.Tests)+1)/2:]
			from = r.Hours[0].At
			continue
		}
		r.Hours = r.Hours[n-max(1, min(n-1, int(float64(n)*share*0.97))):]
		from = r.Hours[0].At
		r.Outages = slices.DeleteFunc(r.Outages, func(o outage) bool { return o.End < from })
		r.Tests = slices.DeleteFunc(r.Tests, func(t speedTest) bool { return t.At < from })
	}
	return nil, 0, errors.New("the results are too big")
}
