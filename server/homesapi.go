package main

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"math"
	"net/http"
	"strconv"
	"time"
)

// The routes for homes; homes.go has the protocol. What they get may be anything.

const homeUpload = 2 * time.Minute // for results over a slow line

func (a *api) homeRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/home", a.ownPage(a.unlessBlocked(a.addHome)))
	mux.HandleFunc("PUT /api/home/state", a.ownPage(a.unlessBlocked(a.putSmall("state"))))
	mux.HandleFunc("PUT /api/home/name", a.ownPage(a.unlessBlocked(a.putSmall("name"))))
	mux.HandleFunc("PUT /api/home/results", a.ownPage(a.unlessBlocked(a.putResults)))
	mux.HandleFunc("GET /api/home", a.ownPage(a.unlessBlocked(a.getHome)))
	mux.HandleFunc("GET /api/home/results", a.ownPage(a.unlessBlocked(a.getResults)))
	mux.HandleFunc("GET /api/home/alive", a.ownPage(a.unlessBlocked(a.homeAlive)))
	mux.HandleFunc("POST /api/home/push", a.ownPage(a.unlessBlocked(a.homePush)))
	mux.HandleFunc("DELETE /api/home", a.ownPage(a.deleteHome)) // what is yours, you can always delete
}

// ownPage keeps other websites out, also where they could only read.
func (a *api) ownPage(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !fromOwnPage(r) {
			http.Error(w, "only for this site's own page", http.StatusForbidden)
			return
		}
		next(w, r)
	}
}

// refillHome is refill, but a clock that was set back doesn't use up what is left: a finder
// would be refused, and called silent, until the clock is where it was.
func refillHome(buckets map[string]bucket, key string, perHour int, now time.Time) bucket {
	if b, ok := buckets[key]; ok && b.at.Sub(now) > time.Minute {
		b.at = now
		buckets[key] = b
	}
	return refill(buckets, key, perHour, now)
}

// spend takes one from a bucket, or says how long to wait. h.mu must be held.
func spend(buckets map[string]bucket, key string, perHour int, now time.Time) (wait int) {
	b := refillHome(buckets, key, perHour, now)
	if b.tokens < 1-1e-6 {
		return max(1, int(math.Ceil((1-b.tokens)/float64(perHour)*3600)))
	}
	b.tokens--
	buckets[key] = b
	return 0
}

// mayAsk counts a request for its sender, or answers it itself.
func (a *api) mayAsk(w http.ResponseWriter, r *http.Request) bool {
	h, now := a.homes, a.homes.clock()
	h.mu.Lock()
	wait := spend(h.clients, clientKey(r, a.trusts(r)), homeAsksPerHour, now)
	h.mu.Unlock()
	if wait > 0 {
		tooMany(w, http.StatusTooManyRequests, wait)
	}
	return wait == 0
}

// homeFor returns the number of the home that a request may use, or answers it itself.
func (a *api) homeFor(w http.ResponseWriter, r *http.Request, need access) string {
	if !a.mayAsk(w, r) {
		return ""
	}
	return a.openedHome(w, r, need)
}

// openedHome is homeFor for a request that was counted already.
func (a *api) openedHome(w http.ResponseWriter, r *http.Request, need access) string {
	h, id, now := a.homes, r.Header.Get("X-Home"), a.homes.clock()
	if !homeNumber.MatchString(id) {
		http.Error(w, "not a home's number", http.StatusBadRequest)
		return ""
	}
	if !h.allowed(id, r.Header, need) {
		http.Error(w, "no such home", http.StatusNotFound)
		return ""
	}
	// Those who only read can't use up what the finder needs.
	buckets, perHour := h.reads, readsPerHour
	if need == toWrite {
		buckets, perHour = h.writes, writesPerHour
	}
	h.mu.Lock()
	wait := spend(buckets, id, perHour, now)
	h.mu.Unlock()
	if wait > 0 {
		tooMany(w, http.StatusTooManyRequests, wait)
		return ""
	}
	return id
}

func (a *api) addHome(w http.ResponseWriter, r *http.Request) {
	h, now := a.homes, a.homes.clock()
	h.mu.Lock()
	wait := spend(h.joins, clientKey(r, a.trusts(r)), registersPerHour, now)
	h.mu.Unlock()
	if wait > 0 {
		tooMany(w, http.StatusTooManyRequests, wait)
		return
	}
	var asked struct{ Invite, Write, Read, Delete string }
	id := r.Header.Get("X-Home")
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10)).Decode(&asked) != nil || !homeNumber.MatchString(id) || !hexSecret.MatchString(asked.Write) || !hexSecret.MatchString(asked.Read) || !hexSecret.MatchString(asked.Delete) ||
		asked.Write == asked.Read || asked.Write == asked.Delete || asked.Read == asked.Delete {
		http.Error(w, "that isn't a home", http.StatusBadRequest)
		return
	}
	added, err := h.register(id, asked.Write, asked.Read, asked.Delete, asked.Invite, now)
	switch {
	case errors.Is(err, errInvite):
		writeJSON(w, http.StatusForbidden, map[string]string{"reason": "invite"})
	case errors.Is(err, errTaken):
		http.Error(w, "that number is taken", http.StatusConflict)
	case errors.Is(err, errHomesFull):
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"reason": "full"})
	case err != nil:
		notSaved(w)
	case added:
		w.WriteHeader(http.StatusCreated)
	default:
		w.WriteHeader(http.StatusOK)
	}
}

func notSaved(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "300")
	http.Error(w, "it couldn't be saved", http.StatusServiceUnavailable)
}

// homeVersion reads the version of what is sent, or answers the request itself.
func homeVersion(w http.ResponseWriter, r *http.Request) int64 {
	v, err := strconv.ParseInt(r.Header.Get("X-Home-Version"), 10, 64)
	if err != nil || v < 1 || v > maxVersion {
		http.Error(w, "not a version", http.StatusBadRequest)
		return 0
	}
	return v
}

func answerPut(w http.ResponseWriter, have versions, err error) {
	switch {
	case errors.Is(err, errOlder):
		writeJSON(w, http.StatusConflict, map[string]int64{"version": have.Version})
	case errors.Is(err, errNoHome):
		http.Error(w, "no such home", http.StatusNotFound)
	case err != nil:
		notSaved(w)
	default:
		writeJSON(w, http.StatusOK, have)
	}
}

func (a *api) putSmall(kind string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := a.homeFor(w, r, toWrite)
		if id == "" {
			return
		}
		version := homeVersion(w, r)
		if version == 0 {
			return
		}
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, smallSealed))
		if err != nil || len(data) != smallSealed {
			http.Error(w, "that has the wrong size", http.StatusBadRequest)
			return
		}
		have, err := a.homes.putSmall(id, kind, sealed{version, data}, a.homes.clock())
		answerPut(w, have, err)
	}
}

func (a *api) putResults(w http.ResponseWriter, r *http.Request) {
	h, id := a.homes, a.homeFor(w, r, toWrite)
	if id == "" {
		return
	}
	version := homeVersion(w, r)
	if version == 0 {
		return
	}
	if r.ContentLength > maxResults {
		http.Error(w, "too big", http.StatusRequestEntityTooLarge)
		return
	}
	done, wait, have, err := h.expectResults(id, version, h.clock())
	if err != nil {
		answerPut(w, versions{Version: have}, err)
		return
	}
	if wait > 0 {
		tooMany(w, http.StatusTooManyRequests, int(math.Ceil(wait.Seconds())))
		return
	}
	defer done()
	select {
	case h.loads <- struct{}{}:
		defer func() { <-h.loads }()
	default:
		tooMany(w, http.StatusServiceUnavailable, 30)
		return
	}
	setDeadline(w, time.Now().Add(homeUpload))
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxResults))
	var big *http.MaxBytesError
	if errors.As(err, &big) {
		http.Error(w, "too big", http.StatusRequestEntityTooLarge)
		return
	}
	if err != nil || len(data) <= 12+16 {
		http.Error(w, "that has the wrong size", http.StatusBadRequest)
		return
	}
	got, err := h.putResults(id, sealed{version, data})
	answerPut(w, got, err)
}

// alive is how a home is doing, as far as we can tell.
type alive struct {
	Now    int64     `json:"now"`
	Heard  int64     `json:"heard"`
	Silent *bool     `json:"silent"` // null if we can't tell
	Away   *[2]int64 `json:"away"`
}

func (h *homes) alive(x *home, now time.Time) alive {
	now = h.look(now)
	v := alive{Now: now.UnixMilli(), Heard: x.Heard.UnixMilli(), Away: x.Away}
	if q := h.quiet(x, now); q != cantTell {
		is := q == silent
		v.Silent = &is
	}
	return v
}

func (a *api) homeAlive(w http.ResponseWriter, r *http.Request) {
	h, id := a.homes, a.homeFor(w, r, toEither)
	if id == "" {
		return
	}
	h.mu.Lock()
	x, v := h.all[id], alive{}
	if x != nil {
		v = h.alive(x, h.clock())
	}
	h.mu.Unlock()
	if x == nil {
		http.Error(w, "no such home", http.StatusNotFound)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func (a *api) getHome(w http.ResponseWriter, r *http.Request) {
	h, id := a.homes, a.homeFor(w, r, toRead)
	if id == "" {
		return
	}
	type head struct {
		Version int64 `json:"version"`
		Size    int64 `json:"size"`
	}
	var v struct {
		alive
		Made    int64   `json:"made"`
		Push    string  `json:"push"`
		State   *sealed `json:"state"`
		Name    *sealed `json:"name"`
		Results *head   `json:"results"`
	}
	h.mu.Lock()
	x := h.all[id]
	if x != nil {
		v.alive, v.Made, v.State, v.Name = h.alive(x, h.clock()), x.Made.UnixMilli(), x.State, x.Name
		if x.results.Version > 0 {
			v.Results = &head{x.results.Version, x.size}
		}
	}
	h.mu.Unlock()
	if x == nil {
		http.Error(w, "no such home", http.StatusNotFound)
		return
	}
	if h.push != nil {
		v.Push = h.push.public
	}
	writeJSON(w, http.StatusOK, v)
}

func (a *api) getResults(w http.ResponseWriter, r *http.Request) {
	id := a.homeFor(w, r, toRead)
	if id == "" {
		return
	}
	// Straight from the disk, so that slow readers don't fill the memory.
	f, version, size, err := openResults(a.homes.resultsPath(id))
	if errors.Is(err, fs.ErrNotExist) {
		http.Error(w, "no results yet", http.StatusNotFound)
		return
	}
	if err != nil { // there may well be some
		w.Header().Set("Retry-After", "300")
		http.Error(w, "the results can't be read", http.StatusServiceUnavailable)
		return
	}
	defer f.Close()
	setDeadline(w, time.Now().Add(homeUpload))
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("X-Home-Version", strconv.FormatInt(version, 10))
	if r.Method != http.MethodHead {
		io.CopyN(w, f, size)
	}
}

func (a *api) homePush(w http.ResponseWriter, r *http.Request) {
	h, id := a.homes, a.homeFor(w, r, toRead)
	if id == "" {
		return
	}
	var asked struct {
		Endpoint string
		On       bool
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<10)).Decode(&asked) != nil || !knownPushService(asked.Endpoint) {
		http.Error(w, "not a push service that we know", http.StatusBadRequest)
		return
	}
	if asked.On && h.push == nil {
		http.Error(w, "this site sends no messages", http.StatusBadRequest)
		return
	}
	switch err := h.device(id, asked.Endpoint, asked.On); {
	case errors.Is(err, errNoHome):
		http.Error(w, "no such home", http.StatusNotFound)
	case errors.Is(err, errDevices):
		http.Error(w, "too many devices", http.StatusConflict)
	case err != nil:
		notSaved(w)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

func (a *api) deleteHome(w http.ResponseWriter, r *http.Request) {
	if !a.mayAsk(w, r) {
		return
	}
	id := r.Header.Get("X-Home")
	h := a.homes
	h.mu.Lock()
	known := h.all[id] != nil
	h.mu.Unlock()
	if homeNumber.MatchString(id) && !known {
		// Its file may have been damaged. Nobody else knows the number.
		if err := h.removeLeft(id); err != nil {
			notSaved(w)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if id = a.openedHome(w, r, toDelete); id == "" {
		return
	}
	if err := h.remove(id); err != nil && !errors.Is(err, errNoHome) {
		notSaved(w)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
