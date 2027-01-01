package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"io"
	"log"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// Short share links. Each stores one packed result, exactly as the long link has
// it, until its time is over or the browser that made it says so.

const (
	maxLinks     = 10_000
	linksPerHour = 20  // per visitor
	linksHeld    = 100 // per visitor at a time, or one could take all the room and leave none for others
	maxLinkDays  = 365
	linksFile    = "links.json"
)

// Only a packed result fits: see encode in web/record.ts, which checks it again
// when it is opened. So nobody can keep anything else here.
var packedResult = func() *regexp.Regexp {
	n := `\d{1,9}(\.\d{1,2})?`
	ping := n + `(,` + n + `){5}`
	return regexp.MustCompile(`^1_[0-9a-z]{1,9}_` + n + `_` + n + `_` + ping + `(,` + n + `,` + n + `)?_(n|` + ping + `)_(n|` + ping + `)$`)
}()

type link struct {
	Result string    `json:"result"`
	Key    string    `json:"key"` // SHA-256 of what may delete it
	Until  time.Time `json:"until"`
	Made   string    `json:"made,omitempty"` // the UTC day; links from before this was noted have none
}

type links struct {
	*saved[link]
	days    int
	mu      sync.Mutex
	buckets map[string]bucket // by visitor; in memory only
	wide    map[string]bucket // by IPv6 /48; in memory only
	held    map[string]string // whose link a code is, scrambled; in memory only
	near    map[string]string // the same for the IPv6 /48, for those that have one
	full    bool              // it was said that there is no room
	clock   clockCheck
}

func openLinks(dir string, days int) (*links, error) {
	if days < 1 || days > maxLinkDays {
		return nil, errors.New("-link-days must be from 1 to 365")
	}
	s, err := openSaved[link](dir, linksFile)
	if err != nil {
		return nil, err
	}
	l := &links{saved: s, days: days, buckets: map[string]bucket{}, wide: map[string]bucket{}, held: map[string]string{}, near: map[string]string{}, clock: checkClock(dir, time.Now())}
	l.sweep(time.Now())
	return l, nil
}

func (l *links) sweep(now time.Time) {
	if l == nil {
		return
	}
	if !l.clock.odd(now) {
		l.expire(now)
	}
	n := len(l.now())
	l.mu.Lock()
	if n < maxLinks*9/10 {
		l.full = false // not at the first free place, or this would be said again for each link
	}
	l.mu.Unlock()
	l.sayFull(n)
	l.mu.Lock()
	defer l.mu.Unlock()
	kept := l.now()
	for _, by := range []map[string]string{l.held, l.near} {
		maps.DeleteFunc(by, func(code, _ string) bool { _, ok := kept[code]; return !ok })
	}
	forget(l.buckets, linksPerHour, now)
	forget(l.wide, widePerHour*linksPerHour, now)
}

// sayFull tells the owner once that there is no more room.
func (l *links) sayFull(n int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if n >= maxLinks && !l.full {
		l.full = true
		log.Printf("there are %d short links, the most there can be, so visitors can't make new ones. Links go when their time is over; /links on the owner's pages deletes those of a day", n)
	}
}

// expire deletes the links whose time is over.
func (l *links) expire(now time.Time) {
	// A shorter time set since then holds for older links too.
	// In UTC, as add does: where the clocks change, local days have 23 or 25 hours.
	last := now.UTC().AddDate(0, 0, l.days)
	l.drop(func(_ string, x link) bool { return !now.Before(x.Until) })
	early := false
	for _, x := range l.now() {
		early = early || x.Until.After(last)
	}
	if early {
		l.change(func(m map[string]link) error {
			for k, x := range m {
				if x.Until.After(last) {
					x.Until = last
					m[k] = x
				}
			}
			return nil
		})
	}
	l.dropDamaged(now, l.days)
}

// linkDay is how many links were made on a day.
type linkDay struct {
	Day   string // empty for links from before this was noted
	Count int
}

// perDay returns the days with links, newest first.
func (l *links) perDay() (days []linkDay) {
	counts := map[string]int{}
	for _, x := range l.now() {
		counts[x.Made]++
	}
	for day, n := range counts {
		days = append(days, linkDay{day, n})
	}
	slices.SortFunc(days, func(a, b linkDay) int { return strings.Compare(b.Day, a.Day) })
	return days
}

// removeDay deletes all links that were made on a day.
func (l *links) removeDay(day string) error {
	return l.change(func(m map[string]link) error {
		maps.DeleteFunc(m, func(_ string, x link) bool { return x.Made == day })
		return nil
	})
}

// allowed counts one more link for a visitor, if they may have it.
func (l *links) allowed(client string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return takeBoth(l.buckets, l.wide, client, linksPerHour, now) == 0
}

// enough says if a visitor, or an IPv6 /48 if there is one, made as many links that are still
// there as it may have. Both are scrambled.
func (l *links) enough(who, wide string) bool {
	kept := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()
	count := func(made map[string]string, who string) (n int) {
		for code, by := range made {
			if _, ok := kept[code]; ok && by == who {
				n++
			}
		}
		return n
	}
	return count(l.held, who) >= linksHeld || wide != "" && count(l.near, wide) >= wideTimes*linksHeld
}

var scrambler = []byte(rand.Text())

// scramble turns a visitor's key into something that only this running server can recognize,
// so that who used up what can be remembered for longer than an address should be.
func scramble(client string) string {
	h := hmac.New(sha256.New, scrambler)
	h.Write([]byte(client))
	return string(h.Sum(nil)[:16])
}

func fingerprint(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

var errLinksFull = errors.New("no room for more links")

func (l *links) add(result string, now time.Time) (code, key string, until time.Time, err error) {
	code, key = strings.ToLower(rand.Text()[:8]), rand.Text()
	until = now.UTC().AddDate(0, 0, l.days).Truncate(time.Second)
	n := 0
	err = l.change(func(m map[string]link) error {
		if n = len(m); n >= maxLinks {
			return errLinksFull
		}
		if _, taken := m[code]; taken {
			return errors.New("that code is taken") // about one in a hundred million
		}
		m[code] = link{result, fingerprint(key), until, now.UTC().Format(time.DateOnly)}
		n++
		return nil
	})
	l.sayFull(n)
	return
}

func (a *api) makeLink(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<10))
	if err != nil || !packedResult.Match(body) {
		http.Error(w, "that isn't a result", http.StatusBadRequest)
		return
	}
	now, client := time.Now(), clientKey(r, a.trusts(r))
	who, wide := scramble(client), wideOf(client)
	if wide != "" {
		wide = scramble(wide)
	}
	if a.links.enough(who, wide) {
		http.Error(w, "too many links; delete some first", http.StatusTooManyRequests)
		return
	}
	if !a.links.allowed(client, now) {
		http.Error(w, "too many links in an hour", http.StatusTooManyRequests)
		return
	}
	code, key, until, err := a.links.add(string(body), now)
	if err != nil {
		http.Error(w, "the link couldn't be saved", http.StatusServiceUnavailable)
		return
	}
	a.links.mu.Lock()
	a.links.held[code] = who
	if wide != "" {
		a.links.near[code] = wide
	}
	a.links.mu.Unlock()
	writeJSON(w, http.StatusCreated, map[string]any{"code": code, "key": key, "until": until.UnixMilli()})
}

func (a *api) deleteLink(w http.ResponseWriter, r *http.Request) {
	code := r.PathValue("code")
	x, ok := a.links.now()[code]
	if ok && subtle.ConstantTimeCompare([]byte(fingerprint(r.Header.Get("X-Link-Key"))), []byte(x.Key)) != 1 {
		http.Error(w, "wrong key", http.StatusForbidden)
		return
	}
	if ok {
		if a.links.change(func(m map[string]link) error { delete(m, code); return nil }) != nil {
			http.Error(w, "it couldn't be deleted", http.StatusServiceUnavailable)
			return
		}
	}
	w.WriteHeader(http.StatusNoContent) // also if it was gone already
}

// openLink sends the browser on to the long link, which it reads by itself.
func (a *api) openLink(w http.ResponseWriter, r *http.Request) {
	to := "/#r=gone"
	if x, ok := a.links.now()[r.PathValue("code")]; ok && time.Now().Before(x.Until) {
		to = "/#r=" + x.Result
	}
	w.Header().Set("Location", to)
	w.WriteHeader(http.StatusFound)
}
