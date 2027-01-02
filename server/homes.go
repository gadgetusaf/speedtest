package main

import (
	"cmp"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// My homes: a problem finder at home tells this server that it is there, and leaves its
// results for the browsers that have the home's link. We can't read them.
//
// # The protocol, version 1
//
// The finder makes a home's key: 16 random bytes. It is written as 26 characters of
// 0123456789ABCDEFGHJKMNPQRSTVWXYZ, 5 bits each, the highest first, as one number of 130
// bits whose first two are 0. So the first character is 0 to 7. Readers ignore spaces and
// hyphens, take small letters too, O as 0, and I and L as 1. The link is
//
//	https://site/#home=<key>
//
// Everything else comes from the key by HKDF-SHA-256 without a salt, with these infos:
//
//	"speedtest home 1 id"      16 bytes, the home's number
//	"speedtest home 1 seal"    32 bytes, for AES-256-GCM
//	"speedtest home 1 read"    32 bytes, the secret of whoever may read
//	"speedtest home 1 delete"  32 bytes, the secret of whoever may delete
//
// Writing needs a third secret, 32 random bytes that don't come from the key. Only the finder
// has it, so whoever has the link can see and delete the home, but not change what it says.
//
// Numbers, secrets and hashes are sent as small hex digits. We keep only the SHA-256 of the
// three secrets' bytes, never the secrets.
//
// Sealed data is a random nonce of 12 bytes, then what AES-256-GCM makes, with its tag of
// 16 bytes at the end. The additional data is this text, with single spaces:
//
//	speedtest home 1 <number in hex> <kind> <version>
//
// The kind is state, results or name. The version is a whole number from 1 to 2^53-1. Each
// kind has its own, and each new one must be higher than all before. The finder uses the
// later of "the last one plus 1" and "now, in ms since 1970", so that a lost file or a wrong
// clock doesn't stop it. So we can't swap two parts, or show an old one as new without the
// browser noticing. What is sealed:
//
//	state    JSON, then spaces up to exactly 1024 bytes, so that its size tells nothing:
//	         {"at": ms,                 when it was made
//	          "open": [{"start": ms, "fault": "line", "offline": true, "vpn": true}],
//	                                    outages going on, as in the export; at most 5
//	          "results": 123,           version of the last results we took; left out if none
//	          "made": ms}               "made" of those results
//	name     JSON, then spaces up to exactly 1024 bytes: {"name": "Cabin"}, one line of 1 to
//	         40 characters
//	results  gzip of the finder's export (`results` in cmd/finder/store.go) with at least one
//	         hour. Sealed, it has at most 1 MiB (1048576 bytes).
//
// We do see the sizes of results, and when everything is sent.
//
// Requests. X-Home is the home's number, in a header because proxies log addresses. A wrong
// secret gets the same 404 as a home that isn't there, except when deleting.
//
//	POST /api/home            X-Home; {"invite": "ABCD-…", "write": hash, "read": hash, "delete": hash}
//	     Adds a home. 201: done. 200: it was there with the same hashes, as when the first
//	     answer got lost. 403 {"reason": "invite"}: the invitation is wrong, used or too old.
//	     409: the number is taken. 503 {"reason": "full"}: no room; the invitation stays good.
//	PUT  /api/home/state      X-Home, X-Home-Write, X-Home-Version; the sealed bytes
//	PUT  /api/home/results    the same
//	PUT  /api/home/name       the same
//	     200 {"now": ms, "state": 5, "results": 3, "name": 1}: the versions we have now, 0 for
//	     none. If "results" or "name" is lower than what was sent before, they were lost here
//	     and should be sent again. 409 {"version": 7}: it must be higher than 7.
//	     Send the state about once a minute, also if nothing changed: it shows that the home
//	     is there. Results at most every 10 minutes; under 5 minutes we answer 429.
//	GET  /api/home            X-Home, X-Home-Read
//	     {"now", "made", "heard": ms, "silent": true|false|null, "away": [from, to]|null,
//	      "push": "public key, or empty if this site sends no messages",
//	      "state": {"version", "data": base64}|null, "name": the same,
//	      "results": {"version", "size"}|null}
//	     "silent" is null if this server was away itself, and so can't tell yet.
//	GET  /api/home/results    X-Home, X-Home-Read: the sealed bytes, with X-Home-Version
//	GET  /api/home/alive      X-Home, X-Home-Write or X-Home-Read: {"now", "heard", "silent", "away"}
//	POST /api/home/push       X-Home, X-Home-Read; {"endpoint": "https://…", "on": true}
//	     204. 400: not a push service that we know. 409: too many devices.
//	DELETE /api/home          X-Home, X-Home-Delete. 204, also if it was gone already.
//
// Every route: 403 for other websites' pages and for blocked addresses, 429 and 503 with
// Retry-After. A finder that keeps getting our own 404 asks only once an hour: the home was
// deleted, or its file here was damaged. It does the same with 405, which is the answer while
// HOMES is off. Another 404 is a proxy's, and counts like any error.
//
// Test vectors, checked in homes_test.go and tests/unit/homes.keys.test.ts:
//
//	key bytes  000102030405060708090a0b0c0d0e0f
//	key        00041061050R3GG28A1C60T3GF
//	number     aff43d5e1504c65c6208b6c686c9eab6
//	seal key   7cd2ca6037246c6832c6cc00172e8c9ead556a523981e96e327b412464ac67ce
//	delete     3d57738b81cd8bcea8b0b3d16a927308ca44646eda78461127d16135c7077c98
//	its hash   80d088700de06acea85f5144bc8894469e6f3c0df4f86a40acb88715282a6079
//	read       1d68b2994a69afcb8e52fd85146977c85dba64064f5a3053dde4c974ad99ba2f
//	its hash   a93a9257d3be4bc7a689e5914ccaaea8e8ede62aa9362bdf664bf58010e42edf
//	sealed     nonce 101112131415161718191a1b, kind name, version 7, {"name":"Cabin"} and
//	           1008 spaces: 1052 bytes with the SHA-256
//	           d7522fa67b5dfad87147243adc93efdecf444c30f12a7ab92bbc117d42d3d310
//
// # What is kept
//
// In data-dir/homes: a file for each home, <number>.json, and its sealed results beside it.
// Results, new homes, deletions and devices are on the disk before we answer. States and the
// time of the last contact come every minute, which would wear out a disk, so they are saved
// every few minutes and when the server stops. A crash loses at most that: the state is a few
// minutes old until the finder's next one, and pages say so.

const (
	maxHomes       = 100
	maxResults     = 1 << 20
	smallSealed    = 12 + 1024 + 16 // a sealed state or name
	maxVersion     = 1<<53 - 1
	maxDevices     = 20 // with messages, per home
	maxInvites     = 20 // open ones
	inviteLife     = 7 * 24 * time.Hour
	silentAfter    = 5 * time.Minute
	unheard        = 2 * time.Minute  // from any home: longer than their 65 seconds, so it may be us
	settling       = 10 * time.Minute // after a start or sleep of our own, before we call anyone silent
	settlingToDrop = time.Hour        // and before homes count as abandoned
	homeKept       = 90 * 24 * time.Hour
	homeTick       = 15 * time.Second
	homeSave       = 5 * time.Minute
	homeSlept      = 2 * time.Minute // more between two ticks than this, and we slept
	resultsGap     = 5 * time.Minute
	messagesPerHr  = 6 // per home, to each of its devices

	writesPerHour    = 240  // per home: states and names
	readsPerHour     = 3000 // per home
	homeAsksPerHour  = 3000 // per client, who may have many homes and phones
	registersPerHour = 20   // per client

	homesFolder = "homes"
	invitesFile = "invites.json"
)

// sealed is something that only the home's browsers can open.
type sealed struct {
	Version int64  `json:"version"`
	Data    []byte `json:"data"`
}

// homeFile is what is kept of a home. Values behind pointers and slices are replaced, never
// changed, so that a copy can be written while the server goes on.
type homeFile struct {
	Write string    `json:"write"` // SHA-256 of the secrets
	Read  string    `json:"read"`
	Drop  string    `json:"delete"`
	Made  time.Time `json:"made"`
	Heard time.Time `json:"heard"`
	State *sealed   `json:"state,omitempty"`
	Name  *sealed   `json:"name,omitempty"`
	Push  []string  `json:"push,omitempty"` // devices with messages; whoever has these can send some
	Told  bool      `json:"told,omitempty"` // it was called silent, so its return is news
	Away  *[2]int64 `json:"away,omitempty"` // the last silence that was told, in ms
	// Devices that haven't got the message about that silence yet, or about its end if Told is
	// false. Without it, a restart would lose the message for good.
	Waiting []string `json:"waiting,omitempty"`
}

type home struct {
	homeFile
	results     sealed // without the data, which stays on the disk
	size        int64
	lastResults time.Time
	receiving   bool // results are on their way
	news        int  // counts what was told, so that older messages aren't sent again
	unsaved     bool
	// Since when it may only seem silent, because of trouble on our side.
	doubt time.Time
	// What Heard was before the clock showed an earlier time; zero if it didn't. If that clock was
	// wrong, this counts again once it is right, or 90 days of silence would seem to be over.
	ahead time.Time
}

type homes struct {
	dir     string
	most    int
	invites *saved[time.Time] // by hash, until when
	push    *pusher           // nil if this site can't send messages
	damaged int               // files set aside at the start
	clock   func() time.Time
	loads   chan struct{} // results being received, which are held in memory

	disk sync.Mutex // for whoever changes files of homes; taken before mu
	mu   sync.Mutex
	all  map[string]*home
	// These tell if we were there ourselves. Wall clock, as Go's other one stops in sleep.
	looked, trusted, anyone time.Time
	saved                   time.Time
	broken                  bool // saving failed, and that has been said
	clients, joins          map[string]bucket
	writes, reads, messages map[string]bucket // by home
	out                     chan message
	later                   []message
}

var (
	homeNumber = regexp.MustCompile(`^[0-9a-f]{32}$`)
	hexSecret  = regexp.MustCompile(`^[0-9a-f]{64}$`)

	errNoHome    = errors.New("no such home")
	errInvite    = errors.New("that invitation doesn't work")
	errHomesFull = errors.New("there is no room for more homes")
	errTaken     = errors.New("that number is taken")
	errOlder     = errors.New("the version must be higher")
	errDevices   = errors.New("too many devices")
)

func openHomes(dir string, most int, contact string, now time.Time) (*homes, error) {
	if most < 1 || most > maxHomes {
		return nil, fmt.Errorf("-homes must be from 0 to %d", maxHomes)
	}
	now = now.Round(0)
	h := &homes{dir: filepath.Join(dir, homesFolder), most: most, clock: time.Now, loads: make(chan struct{}, 8), all: map[string]*home{},
		looked: now, trusted: now, anyone: now, saved: now, out: make(chan message, 1000),
		clients: map[string]bucket{}, joins: map[string]bucket{}, writes: map[string]bucket{}, reads: map[string]bucket{}, messages: map[string]bucket{}}
	if err := openFolder(h.dir); err != nil {
		return nil, fmt.Errorf("the folder for homes can't be written: %w", err)
	}
	var err error
	if h.invites, err = openSaved[time.Time](h.dir, invitesFile); err != nil {
		return nil, err
	}
	files, err := os.ReadDir(h.dir)
	if err != nil {
		return nil, err
	}
	for _, f := range files {
		if id, ok := strings.CutSuffix(f.Name(), ".json"); ok && homeNumber.MatchString(id) {
			h.load(id)
		}
	}
	fresh := false
	if h.push, fresh, err = openPusher(h.dir, contact); err != nil {
		return nil, err
	}
	if fresh { // devices only take messages signed with the key they were given
		for _, x := range h.all {
			x.unsaved = x.unsaved || len(x.Push) > 0
			x.Push, x.Waiting = nil, nil
		}
		h.flush() // or a crash now would bring them back
	}
	if h.push != nil {
		for id, x := range h.all {
			if len(x.Waiting) > 0 {
				// By then we can tell again if it is still silent, or had time to hear from it.
				// This counts as a second try: after a first one that reaches nobody, all devices
				// would be told anew.
				due := now.Add(unheard)
				if x.Told {
					due = now.Add(settling)
				}
				h.later = append(h.later, message{home: id, gone: x.Told, to: slices.Clone(x.Waiting), tries: 1, due: due})
			}
		}
	}
	h.sweep(now)
	return h, nil
}

func (h *homes) path(id string) string        { return filepath.Join(h.dir, id+".json") }
func (h *homes) resultsPath(id string) string { return filepath.Join(h.dir, id+".results") }

// load reads one home. A file that can't be used is set aside, and never stops the others.
func (h *homes) load(id string) {
	x := &home{}
	info, err := os.Stat(h.path(id))
	switch {
	case err != nil:
	case !info.Mode().IsRegular() || info.Size() > 1<<18:
		err = errDamaged
	default:
		err = readWhole(h.path(id), &x.homeFile)
		if errors.Is(err, errDamaged) { // and already set aside
			h.damaged++
			return
		}
	}
	// Another version may know more push services. One of them is no reason to lose the home.
	x.Push = slices.DeleteFunc(x.Push, func(e string) bool { return !knownPushService(e) })
	x.Waiting = slices.DeleteFunc(x.Waiting, func(e string) bool { return !slices.Contains(x.Push, e) })
	x.notAfter(h.looked) // it was saved by a clock that was wrong, or this one is
	if err == nil && !x.good() {
		err = errDamaged
	}
	if err != nil {
		h.damaged++
		log.Printf("a home can't be read, and has to be paired again: %s: %v", h.path(id), err)
		if errors.Is(err, errDamaged) {
			os.Rename(h.path(id), h.path(id)+".damaged")
		}
		return
	}
	h.all[id] = x
	if x.results.Version, x.size, err = readResultsHead(h.resultsPath(id)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		log.Printf("a home's results can't be read, so its finder has to send them again: %s: %v", h.resultsPath(id), err)
		os.Rename(h.resultsPath(id), h.resultsPath(id)+".damaged")
	}
}

// notAfter is for a clock that shows a time before the last contact.
func (x *home) notAfter(now time.Time) {
	if x.Heard.After(now) {
		if x.ahead.IsZero() { // or the clock was set back twice, and the first time counts
			x.ahead = x.Heard
		}
		x.Heard = now
	}
}

func (f *homeFile) good() bool {
	small := func(s *sealed) bool {
		return s == nil || s.Version > 0 && s.Version <= maxVersion && len(s.Data) == smallSealed
	}
	return hexSecret.MatchString(f.Write) && hexSecret.MatchString(f.Read) && hexSecret.MatchString(f.Drop) && !f.Made.IsZero() && !f.Heard.IsZero() && small(f.State) && small(f.Name) &&
		len(f.Push) <= maxDevices
}

// The results' file is the version in 8 bytes, then the sealed data.
func readResultsHead(path string) (version, size int64, err error) {
	f, version, size, err := openResults(path)
	if err == nil {
		f.Close()
	}
	return version, size, err
}

func openResults(path string) (f *os.File, version, size int64, err error) {
	if f, err = os.Open(path); err != nil {
		return nil, 0, 0, err
	}
	info, err := f.Stat()
	head := make([]byte, 8)
	if err == nil {
		_, err = io.ReadFull(f, head)
	}
	version = int64(binary.BigEndian.Uint64(head))
	if err == nil {
		if size = info.Size() - 8; version < 1 || version > maxVersion || size < 1 || size > maxResults {
			err = errDamaged
		}
	}
	if err != nil {
		f.Close()
		return nil, 0, 0, err
	}
	return f, version, size, nil
}

// look notices when we were away ourselves. mu must be held.
func (h *homes) look(now time.Time) time.Time {
	now = now.Round(0)
	gap := now.Sub(h.looked)
	if gap < 0 && gap >= -5*time.Second {
		// Another request was faster to get here. If that counted as a clock that was set
		// back, homes would seem to have been heard from, and saving would be put off.
		return h.looked
	}
	if gap > homeSlept || gap < 0 {
		h.trusted = now
	}
	if gap < 0 { // the clock was set back
		for _, x := range h.all {
			x.notAfter(now)
			if x.doubt.After(now) {
				x.doubt = now
			}
		}
		if h.trusted.After(now) {
			h.trusted = now
		}
		h.anyone, h.saved = now, now
	}
	for _, x := range h.all {
		if !x.ahead.IsZero() && !now.Before(x.ahead) {
			if gap > homeSlept && x.Heard.Before(x.ahead) { // the clock was set right
				x.Heard = x.ahead
			}
			x.ahead = time.Time{}
		}
	}
	h.looked = now
	return now
}

type quiet int

const (
	here quiet = iota
	silent
	cantTell
)

// quiet says if a home is silent. mu must be held, and look called.
func (h *homes) quiet(x *home, now time.Time) quiet {
	switch {
	case now.Sub(x.Heard) < silentAfter:
		return here
	case now.Sub(h.trusted) < settling || now.Sub(x.doubt) < settling:
		return cantTell
	}
	return silent
}

// atOnce returns the homes that were last heard from at about the same time as the last one
// of all. mu must be held.
func (h *homes) atOnce() (together []*home) {
	for _, x := range h.all {
		if h.anyone.Sub(x.Heard) < silentAfter {
			together = append(together, x)
		}
	}
	return together
}

// hear notes that a home's finder was in touch. mu must be held.
func (h *homes) hear(id string, x *home, now time.Time) {
	// If several homes went silent at the same time, it was more likely us. This says nothing
	// about those that were silent before, or one home that reports rarely could hide them.
	// Short breaks count too: after a few failures a finder only tries again minutes later.
	if now.Sub(h.anyone) >= unheard {
		if together := h.atOnce(); len(together) > 1 {
			for _, y := range together {
				y.doubt = now
			}
		}
	}
	h.anyone = now
	if x.Told {
		x.Told, x.Waiting, x.Away = false, nil, &[2]int64{x.Heard.UnixMilli(), now.UnixMilli()}
		if h.tell(id, x, false, now) && h.push != nil {
			x.Waiting = x.Push
		}
	}
	x.Heard, x.unsaved = now, true
	if h.settled(now) { // by now, the clock is believed
		x.ahead = time.Time{}
	}
}

// tell sends the home's devices a message, if there are any. A silence is only told while
// there is room for the message about its end, too.
func (h *homes) tell(id string, x *home, gone bool, now time.Time) bool {
	if len(x.Push) == 0 || h.push == nil {
		return true
	}
	need := 1.0
	if gone {
		need = 2
	}
	b := refillHome(h.messages, id, messagesPerHr, now)
	if b.tokens < need-1e-6 {
		return false
	}
	b.tokens--
	h.messages[id] = b
	x.news++
	select {
	case h.out <- message{home: id, gone: gone, to: x.Push, news: x.news}:
		return true
	default:
		return false
	}
}

// tick finds homes that went silent, and does what is due now and then.
func (h *homes) tick(now time.Time) {
	h.mu.Lock()
	now = h.look(now)
	var told []string
	// Several that went silent at once are probably fine, and we are what can't be reached.
	// So give them a while to come back before anyone is alarmed.
	since := now.Sub(h.anyone)
	hold := since >= unheard && since < 2*silentAfter && len(h.atOnce()) > 1
	for id, x := range h.all {
		if hold && h.anyone.Sub(x.Heard) < silentAfter {
			continue
		}
		if !x.Told && h.quiet(x, now) == silent && h.tell(id, x, true, now) {
			x.Told, x.unsaved = true, true
			if h.push != nil {
				x.Waiting = x.Push
			}
			told = append(told, id)
		}
	}
	h.again(now)
	due := now.Sub(h.saved) >= homeSave
	if due {
		h.saved = now
	}
	h.mu.Unlock()
	for _, id := range told {
		h.save(id)
	}
	if due {
		h.flush()
		h.sweep(now)
	}
}

// again sends messages that didn't get through, once it is time. mu must be held.
func (h *homes) again(now time.Time) {
	var waiting []message
	for _, m := range h.later {
		x := h.all[m.home]
		if x == nil || x.Told != m.gone || x.news != m.news { // it is no news any more
			continue
		}
		if left := m.due.Sub(now); left > 0 && left <= time.Hour { // more is a clock that was set back
			waiting = append(waiting, m)
			continue
		}
		// Not to those that turned messages off since.
		m.to = slices.DeleteFunc(m.to, func(e string) bool { return !slices.Contains(x.Push, e) })
		if len(m.to) == 0 {
			continue
		}
		select {
		case h.out <- m:
		default:
			waiting = append(waiting, m)
		}
	}
	h.later = waiting
}

// save writes one home to the disk.
func (h *homes) save(id string) error {
	h.disk.Lock()
	defer h.disk.Unlock()
	h.mu.Lock()
	x := h.all[id]
	if x == nil {
		h.mu.Unlock()
		return errNoHome
	}
	f := x.homeFile
	if f.Heard.Before(x.ahead) {
		f.Heard = x.ahead // or a restart would take this clock's word for it
	}
	x.unsaved = false
	h.mu.Unlock()
	err := writeWhole(h.path(id), f)
	h.mu.Lock()
	defer h.mu.Unlock()
	if err != nil {
		x.unsaved = true
		if !h.broken {
			log.Printf("homes couldn't be saved, so a restart would lose their latest news: %v", err)
		}
	}
	h.broken = err != nil
	return err
}

func (h *homes) flush() {
	h.mu.Lock()
	var ids []string
	for id, x := range h.all {
		if x.unsaved {
			ids = append(ids, id)
		}
	}
	h.mu.Unlock()
	for _, id := range ids {
		h.save(id)
	}
}

// settled says if it has been long enough since a start, a sleep or a new time on the clock to
// delete what seems old. A wrong clock or a long break of our own could make all look abandoned.
// mu must be held.
func (h *homes) settled(now time.Time) bool { return now.Sub(h.trusted) >= settlingToDrop }

// sweep deletes what is over: homes nobody heard from for 90 days, invitations, what is
// left of damaged files, and addresses in the memory.
func (h *homes) sweep(now time.Time) {
	h.mu.Lock()
	var old []string
	settled := h.settled(now)
	if settled {
		for id, x := range h.all {
			if now.Sub(x.Heard) >= homeKept {
				old = append(old, id)
			}
		}
	}
	for _, m := range []struct {
		buckets map[string]bucket
		most    int
	}{{h.clients, homeAsksPerHour}, {h.joins, registersPerHour}, {h.writes, writesPerHour}, {h.reads, readsPerHour}, {h.messages, messagesPerHr}} {
		maps.DeleteFunc(m.buckets, func(k string, _ bucket) bool { return refill(m.buckets, k, m.most, now).tokens >= float64(m.most) })
	}
	h.mu.Unlock()
	for _, id := range old {
		if err := h.remove(id); err != nil {
			log.Printf("an abandoned home couldn't be deleted: %v", err)
		}
	}
	if settled {
		h.invites.drop(func(_ string, until time.Time) bool { return !now.Before(until) })
		h.sweepFiles(now)
	}
}

// sweepFiles deletes files that belong to no home, once they are old too.
func (h *homes) sweepFiles(now time.Time) {
	h.disk.Lock()
	defer h.disk.Unlock()
	files, _ := os.ReadDir(h.dir)
	for _, f := range files {
		id, kind, _ := strings.Cut(f.Name(), ".")
		info, err := f.Info()
		if err != nil || !homeNumber.MatchString(id) || now.Sub(info.ModTime()) < homeKept {
			continue
		}
		h.mu.Lock()
		_, known := h.all[id]
		h.mu.Unlock()
		if !known || kind != "json" && kind != "results" {
			os.Remove(filepath.Join(h.dir, f.Name()))
		}
	}
}

// remove deletes a home and everything of it. It counts only once it is off the disk.
func (h *homes) remove(id string) error {
	h.disk.Lock()
	defer h.disk.Unlock()
	h.mu.Lock()
	_, ok := h.all[id]
	h.mu.Unlock()
	if !ok {
		return errNoHome
	}
	if err := h.removeFiles(id); err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.all, id)
	return nil
}

// removeLeft deletes what is left of a home that can't be read.
func (h *homes) removeLeft(id string) error {
	h.disk.Lock()
	defer h.disk.Unlock()
	h.mu.Lock()
	_, known := h.all[id]
	h.mu.Unlock()
	if known {
		return errNoHome // it was paired again just now
	}
	return h.removeFiles(id)
}

func (h *homes) removeFiles(id string) error {
	var err error
	for _, p := range []string{h.resultsPath(id), h.path(id)} { // the home itself last, or a failure would hide the rest
		for _, end := range []string{".new", ".damaged", ""} {
			if e := os.Remove(p + end); !errors.Is(e, fs.ErrNotExist) {
				err = cmp.Or(err, e)
			}
		}
	}
	return err
}

const inviteLetters = "0123456789ABCDEFGHJKMNPQRSTVWXYZ" // as in web/move.ts

// invite makes a code for one more home. Only its hash is kept.
func (h *homes) invite(now time.Time) (string, error) {
	h.mu.Lock()
	now = h.look(now)
	full, settled := len(h.all) >= h.most, h.settled(now)
	h.mu.Unlock()
	if full {
		return "", fmt.Errorf("there are already %d homes, the most that HOMES allows", h.most)
	}
	raw := make([]byte, 16) // 80 random bits
	rand.Read(raw)
	for i := range raw {
		raw[i] = inviteLetters[raw[i]&31]
	}
	code := string(raw)
	err := h.invites.change(func(m map[string]time.Time) error {
		open := 0
		maps.DeleteFunc(m, func(_ string, until time.Time) bool {
			if now.Before(until) {
				open++
				return false
			}
			return settled
		})
		if open >= maxInvites {
			return fmt.Errorf("there are already %d unused invitations", maxInvites)
		}
		m[fingerprint(code)] = now.Add(inviteLife).UTC().Truncate(time.Second)
		return nil
	})
	return code[:4] + "-" + code[4:8] + "-" + code[8:12] + "-" + code[12:], err
}

// invited counts the invitations that can still be used. Ended ones may be there a while longer.
func (h *homes) invited(now time.Time) (n int) {
	for _, until := range h.invites.now() {
		if now.Before(until) {
			n++
		}
	}
	return n
}

// readInvite understands a code that was typed.
func readInvite(typed string) string {
	return strings.NewReplacer("-", "", " ", "", "O", "0", "I", "1", "L", "1").Replace(strings.ToUpper(typed))
}

// register adds a home, and uses up the invitation. Only one of several at once can.
func (h *homes) register(id, write, read, drop, invite string, now time.Time) (added bool, err error) {
	h.disk.Lock()
	defer h.disk.Unlock()
	h.mu.Lock()
	x, full := h.all[id], len(h.all) >= h.most
	h.mu.Unlock()
	if x != nil {
		if sameText(x.Write, write) && sameText(x.Read, read) && sameText(x.Drop, drop) {
			return false, nil
		}
		return false, errTaken
	}
	code, until := fingerprint(readInvite(invite)), time.Time{}
	err = h.invites.change(func(m map[string]time.Time) error {
		var ok bool
		if until, ok = m[code]; !ok || !now.Before(until) {
			return errInvite
		}
		if full { // only told to those who were invited
			return errHomesFull
		}
		delete(m, code)
		return nil
	})
	if err != nil {
		return false, err
	}
	now = now.Round(0)
	x = &home{homeFile: homeFile{Write: write, Read: read, Drop: drop, Made: now.UTC(), Heard: now.UTC()}}
	err = h.removeFiles(id) // of a damaged one that is paired again
	if err == nil {
		err = writeWhole(h.path(id), x.homeFile)
	}
	if err != nil {
		log.Printf("a new home couldn't be saved: %v", err)
		h.invites.change(func(m map[string]time.Time) error { m[code] = until; return nil })
		return false, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.all[id] = x
	return true, nil
}

func sameText(a, b string) bool { return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1 }

type access int

const (
	toRead access = iota
	toWrite
	toEither // of these two
	toDelete
)

// allowed says if the secrets that were sent open the home.
func (h *homes) allowed(id string, sent http.Header, need access) bool {
	hash := func(secret string) string {
		raw, err := hex.DecodeString(secret)
		if err != nil || !hexSecret.MatchString(secret) {
			return ""
		}
		sum := sha256.Sum256(raw)
		return hex.EncodeToString(sum[:])
	}
	h.mu.Lock()
	x := h.all[id]
	h.mu.Unlock()
	if x == nil {
		return false
	}
	// The hashes of a home never change, so this needs no lock.
	if need == toDelete {
		return sameText(hash(sent.Get("X-Home-Delete")), x.Drop)
	}
	writes, reads := sameText(hash(sent.Get("X-Home-Write")), x.Write), sameText(hash(sent.Get("X-Home-Read")), x.Read)
	return need != toRead && writes || need != toWrite && reads
}

// putSmall takes a state or a name.
func (h *homes) putSmall(id, kind string, s sealed, now time.Time) (have versions, err error) {
	h.mu.Lock()
	x := h.all[id]
	if x == nil {
		h.mu.Unlock()
		return have, errNoHome
	}
	now = h.look(now)
	was := x.Told
	place := &x.Name
	if kind == "state" {
		place = &x.State
		h.hear(id, x, now) // also if the version is wrong: it is there
	}
	if *place != nil && s.Version <= (*place).Version {
		have = versions{Version: (*place).Version}
		err = errOlder
	} else {
		*place, x.unsaved = &s, true
		have = x.versions(now)
	}
	h.mu.Unlock()
	if was || kind == "name" {
		if e := h.save(id); err == nil && kind == "name" {
			err = e
		}
	}
	return have, err
}

// versions is what we have of a home.
type versions struct {
	Now     int64 `json:"now,omitempty"`
	State   int64 `json:"state"`
	Results int64 `json:"results"`
	Name    int64 `json:"name"`
	Version int64 `json:"version,omitempty"` // of what was refused
}

func (x *home) versions(now time.Time) versions {
	v := versions{Now: now.UnixMilli(), Results: x.results.Version}
	if x.State != nil {
		v.State = x.State.Version
	}
	if x.Name != nil {
		v.Name = x.Name.Version
	}
	return v
}

// expectResults says if a home may send results now, and keeps others of it waiting until
// done is called.
func (h *homes) expectResults(id string, version int64, now time.Time) (done func(), wait time.Duration, have int64, err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	x := h.all[id]
	if x == nil {
		return nil, 0, 0, errNoHome
	}
	if version <= x.results.Version {
		return nil, 0, x.results.Version, errOlder
	}
	since := now.Round(0).Sub(x.lastResults)
	if x.receiving || since >= 0 && since < resultsGap {
		return nil, max(time.Second, resultsGap-max(0, since)), 0, nil
	}
	x.receiving = true
	return func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		x.receiving = false
	}, 0, 0, nil
}

func (h *homes) putResults(id string, s sealed) (have versions, err error) {
	h.disk.Lock()
	h.mu.Lock()
	x := h.all[id]
	h.mu.Unlock()
	if x == nil { // deleted while they were on their way
		h.disk.Unlock()
		return have, errNoHome
	}
	err = writeBytes(h.resultsPath(id), append(binary.BigEndian.AppendUint64(nil, uint64(s.Version)), s.Data...))
	h.mu.Lock()
	now := h.look(h.clock()) // only now, as a slow disk can take a while
	was := x.Told
	h.hear(id, x, now)
	if err == nil {
		x.results.Version, x.size, x.lastResults = s.Version, int64(len(s.Data)), now
	}
	have = x.versions(now)
	h.mu.Unlock()
	h.disk.Unlock()
	if was {
		h.save(id)
	}
	if err != nil {
		log.Printf("a home's results couldn't be saved: %v", err)
	}
	return have, err
}

// device turns messages to one browser on or off.
func (h *homes) device(id, endpoint string, on bool) error {
	h.mu.Lock()
	x := h.all[id]
	if x == nil {
		h.mu.Unlock()
		return errNoHome
	}
	before := x.Push
	next := slices.DeleteFunc(slices.Clone(before), func(e string) bool { return e == endpoint })
	if on {
		next = append(next, endpoint)
	}
	if len(next) > maxDevices {
		h.mu.Unlock()
		return errDevices
	}
	x.Push = next
	if !on { // its address goes from everywhere
		x.Waiting = slices.DeleteFunc(slices.Clone(x.Waiting), func(e string) bool { return e == endpoint })
	}
	h.mu.Unlock()
	if len(next) == len(before) { // it was as asked already
		return nil
	}
	err := h.save(id)
	if err != nil {
		h.mu.Lock()
		defer h.mu.Unlock()
		if on {
			x.Push = slices.DeleteFunc(slices.Clone(x.Push), func(e string) bool { return e == endpoint })
		} else {
			x.Push = append(slices.Clone(x.Push), endpoint)
		}
	}
	return err
}

// run goes on until the program ends.
func (h *homes) run(stop <-chan struct{}) {
	go func() {
		for {
			select {
			case m := <-h.out:
				h.deliver(m)
			case <-stop:
				return
			}
		}
	}()
	tick := time.NewTicker(homeTick)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
			h.tick(h.clock())
		case <-stop:
			return
		}
	}
}

// close saves what is only in the memory.
func (h *homes) close() {
	if h != nil {
		h.flush()
	}
}

// homeRow is a home as its owner's page shows it: nothing about what is in it.
type homeRow struct {
	ID, Short     string
	Made, Heard   time.Time
	Size          int64
	Devices       int
	Silent, Never bool
}

func (h *homes) list(now time.Time) (rows []homeRow) {
	h.mu.Lock()
	defer h.mu.Unlock()
	now = h.look(now)
	for id, x := range h.all {
		r := homeRow{ID: id, Short: id[:4] + " " + id[4:8], Made: x.Made, Heard: x.Heard, Size: x.size, Devices: len(x.Push), Silent: h.quiet(x, now) == silent, Never: x.State == nil}
		for _, s := range []*sealed{x.State, x.Name} {
			if s != nil {
				r.Size += int64(len(s.Data))
			}
		}
		rows = append(rows, r)
	}
	slices.SortFunc(rows, func(a, b homeRow) int { return cmp.Or(a.Made.Compare(b.Made), strings.Compare(a.ID, b.ID)) })
	return rows
}
