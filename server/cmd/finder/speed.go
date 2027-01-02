package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"regexp"
	"slices"
	"sync"
	"sync/atomic"
	"time"
)

// A speed test like the page's, with the same steps and numbers: engine/transfer.ts and
// engine/stats.ts say why. Both must stay the same, or the finder's results can't be
// compared with the page's. The idle pings are as in engine/ping.ts. One thing differs: to a
// distant site the page uploads over WebSockets if it can, and this always in pieces, which
// the page measured to read a few percent low there.
const (
	streams     = 5
	warmup      = 2000 // ms
	counted     = 8000 // ms at most
	idlePings   = 50
	idleEvery   = 100 * time.Millisecond // from one to the next, so that a short hiccup can't decide the result
	idleFewest  = 10                     // enough for a slow link, which would need far longer for all of them
	idleRest    = 30 * time.Millisecond  // at least, as the page waits for its own timing
	sampleEvery = 100 * time.Millisecond
	stalled     = 10 * time.Second
	cutOff      = 5 * time.Second  // without data in a download that had begun; averaged in, it would pass for a slow line
	reportMost  = 25 * time.Second // a count waits in the same queue as the upload it counts
	frozen      = 2 * time.Second  // this computer slept, or did nothing else either
	piece       = 1 << 30
	uploadPiece = 4 << 20
	uploadMost  = 16 << 20
	retries     = 3
	retryPause  = 250 * time.Millisecond
	phaseMost   = 40 * time.Second // the site ends a test after 90
	answerMost  = 4 << 10          // bytes of any answer but a download
	distant     = 80               // ms of ping, usual or first, from which on uploads take their whole time

	// What has to hold still before a direction may end early, and how still.
	steadyFor   = 3000 // ms
	steadyParts = 6
	steadyPings = 20
)

// speedTest is one result. web/finder.ts reads it too.
type speedTest struct {
	At   ms      `json:"at"`   // when it began
	Down float64 `json:"down"` // Mbps
	Up   float64 `json:"up"`
	// Typical ping in ms: before the transfers with its jitter, and during each. The
	// last two are left out if no ping got through.
	Ping     float64 `json:"ping"`
	Jitter   float64 `json:"jitter"`
	DownPing float64 `json:"downPing,omitempty"`
	UpPing   float64 `json:"upPing,omitempty"`
	// Data is how many bytes the test itself moved, both ways.
	Data int64 `json:"data"`
	// Home says what else the home was doing: "quiet" is under 5% of the line, "busy" is
	// more, and "unknown" is without a router that counts.
	Home string `json:"home"`
	// Low is under 80% of what is usual in either direction. It only counts if the test
	// that follows 10 minutes later, which has Again, is low too.
	Low   bool `json:"low,omitempty"`
	Again bool `json:"again,omitempty"`
	// After means that it was done because an outage had ended, as were the ones that check it.
	After bool `json:"after,omitempty"`
	// Asked means that someone at home asked for it. It is never Low, and doesn't count for
	// what is usual.
	Asked bool `json:"asked,omitempty"`
	// Crowded means other people's tests may have slowed this one.
	Crowded bool `json:"crowded,omitempty"`
	// How is how this computer was connected: "cable", "wifi" or "unknown". Older finders don't say.
	How string `json:"how,omitempty"`
	// Port is the speed of this computer's network port in Mbps, if the system tells.
	Port int `json:"port,omitempty"`
	// VPN means that the traffic went through one, which has a speed of its own.
	VPN bool `json:"vpn,omitempty"`
	// Counter says if the router's counter noticed the test: "ok" or "missed".
	Counter string `json:"counter,omitempty"`
}

// sample is how many bytes had arrived at a moment, in ms.
type sample struct {
	T       float64 `json:"t"`
	Bytes   float64 `json:"bytes"`
	Crowded bool    `json:"crowded"`
}

var (
	errNoData  = errors.New("no data was transferred")
	errCutOff  = errors.New("no data came for 5 seconds")
	errShort   = errors.New("the test ended before warm-up finished")
	errFrozen  = errors.New("it was interrupted, as when a computer sleeps")
	errStalled = errors.New("the data stopped arriving")
	errTooMuch = errors.New("it reached the limit for its data")
	errTooSlow = errors.New("it took too long")
	errDamaged = errors.New("the site sent a damaged report")
	errNotSite = errors.New("the site doesn't offer speed tests like this one's")
)

// startIndex is the last sample before any data arrived; -1 if none has.
func startIndex(s []sample) int {
	first := slices.IndexFunc(s, func(s sample) bool { return s.Bytes > 0 })
	if first < 0 {
		return -1
	}
	return max(0, first-1)
}

// elapsed is the ms of actual transfer.
func elapsed(s []sample) float64 {
	start := startIndex(s)
	if start < 0 {
		return 0
	}
	return s[len(s)-1].T - s[start].T
}

// counts tells whether two samples lie after the warm-up, as a speed needs. In a very
// long queue, the first upload reports can take longer than the whole test should.
func counts(s []sample) bool {
	start := startIndex(s)
	return start >= 0 && len(s) > 1 && s[len(s)-2].T >= s[start].T+warmup
}

// throughput is the average in Mbps after the first `warmup` ms of transfer.
func throughput(s []sample, warmup float64) (float64, error) {
	start := startIndex(s)
	if start < 0 {
		return 0, errNoData
	}
	from := slices.IndexFunc(s, func(x sample) bool { return x.T >= s[start].T+warmup })
	to := s[len(s)-1]
	if from < 0 || to.T <= s[from].T {
		return 0, errShort
	}
	return (to.Bytes - s[from].Bytes) * 8 / (to.T - s[from].T) / 1000, nil
}

// bytesAt is how much had arrived at a moment between two samples, as if evenly.
func bytesAt(s []sample, t float64) float64 {
	i := slices.IndexFunc(s, func(x sample) bool { return x.T >= t })
	if i < 0 {
		return s[len(s)-1].Bytes // rounding can put the last moment just past the end
	}
	if i == 0 {
		return s[0].Bytes
	}
	a, b := s[i-1], s[i]
	return a.Bytes + (b.Bytes-a.Bytes)*(t-a.T)/(b.T-a.T)
}

// steadySpeed says if measuring longer would hardly change the result: for 3 seconds after
// warm-up the speed neither jumped nor drifted, and agrees with all that came before.
func steadySpeed(s []sample, warmup float64) bool {
	start := startIndex(s)
	if start < 0 {
		return false
	}
	from := s[len(s)-1].T - steadyFor
	if s[start].T+warmup > from {
		return false
	}
	const part = steadyFor / steadyParts
	// Fewer samples than parts would be guesses in between, which are always even.
	for i := len(s) - 1; i > 0 && s[i].T > from; i-- {
		if s[i].T-s[i-1].T > part {
			return false
		}
	}
	var edges [steadyParts + 1]float64
	for i := range edges {
		edges[i] = bytesAt(s, from+float64(i)*part)
	}
	least, most := math.Inf(1), math.Inf(-1)
	for i := range steadyParts {
		least, most = min(least, edges[i+1]-edges[i]), max(most, edges[i+1]-edges[i])
	}
	mean := (edges[steadyParts] - edges[0]) / steadyParts
	if !(mean > 0) || most-least > mean*0.1 {
		return false
	}
	half := edges[steadyParts/2]
	if math.Abs(edges[steadyParts]-half-(half-edges[0])) > mean*(steadyParts/2)*0.03 {
		return false
	}
	now := mean * 8 / part / 1000
	all, err := throughput(s, warmup)
	return err == nil && math.Abs(all-now) <= now*0.03
}

// steadyPing says if there are enough pings, and they aren't still climbing as a queue fills.
func steadyPing(rtts []float64) bool {
	if len(rtts) < steadyPings {
		return false
	}
	a, b := middling(rtts[:len(rtts)/2]), middling(rtts[len(rtts)/2:])
	return math.Abs(a-b) <= max(5, min(a, b)*0.2)
}

// enough says if a direction has been measured for long enough.
func enough(s []sample, rtts []float64, early bool) bool {
	return elapsed(s) >= warmup+counted && counts(s) || early && steadyPing(rtts) && steadySpeed(s, warmup)
}

// middling is the median as the page counts it, which `median` doesn't for even numbers.
func middling(v []float64) float64 {
	if len(v) == 0 {
		return 0
	}
	v = slices.Sorted(slices.Values(v))
	mid := len(v) / 2
	if len(v)%2 == 1 {
		return v[mid]
	}
	return (v[mid-1] + v[mid]) / 2
}

// latency sums up pings in ms.
type latency struct {
	median, min, max, jitter float64
	spikes, count            int
}

func latencyOf(rtts []float64) (latency, error) {
	if len(rtts) == 0 {
		return latency{}, errors.New("no ping was answered")
	}
	l := latency{median: middling(rtts), min: slices.Min(rtts), max: slices.Max(rtts), count: len(rtts)}
	var off []float64
	for _, r := range rtts {
		off = append(off, math.Abs(r-l.median))
		if r > l.median*1.5+10 {
			l.spikes++
		}
	}
	l.jitter = middling(off)
	return l, nil
}

// refusedTest is the site's no. It isn't a result, and nobody's fault.
type refusedTest struct {
	reason string
	after  time.Duration // when it may work again
}

var refusals = map[string]string{
	"busy":         "the site is busy with other tests",
	"client_busy":  "other tests from this home are running",
	"hourly":       "the site allows no more tests from this home for now",
	"daily":        "the site has used up its data for today",
	"client_daily": "this home has used up its data on the site for today",
	"blocked":      "the site doesn't allow tests from here",
}

func (r refusedTest) Error() string {
	if text, ok := refusals[r.reason]; ok {
		return text
	}
	return "the site refused the test" // its own words could be anything
}

// statusError is an answer that asking again won't change.
type statusError int

func (s statusError) Error() string {
	return fmt.Sprintf("the site answered with an error (%d)", int(s))
}

type dial func(ctx context.Context, network, address string) (net.Conn, error)

// origin is where the site's tests are. The address to watch is often one of its pages.
func origin(site string) (string, error) {
	u, err := url.Parse(site)
	if err != nil || u.Hostname() == "" || u.Scheme != "https" && u.Scheme != "http" {
		return "", errors.New("that isn't a web address")
	}
	return (&url.URL{Scheme: u.Scheme, User: u.User, Host: u.Host}).String(), nil
}

// newClient uses HTTP/1.1 and so a connection for each transfer. All of them sharing one,
// as with HTTP/2, would read low on fast lines.
func newClient(by dial) *http.Client {
	if by == nil {
		by = (&net.Dialer{Timeout: stalled}).DialContext
	}
	only1 := new(http.Protocols)
	only1.SetHTTP1(true)
	return &http.Client{
		Transport: &http.Transport{
			DialContext: by, Protocols: only1, TLSClientConfig: &tls.Config{RootCAs: trusted}, TLSHandshakeTimeout: stalled,
			DisableCompression: true, MaxIdleConnsPerHost: streams, IdleConnTimeout: 30 * time.Second,
			MaxResponseHeaderBytes: 1 << 16, ReadBufferSize: 64 << 10, WriteBufferSize: 64 << 10,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// siteTest is one test that the site agreed to.
type siteTest struct {
	pings, data *http.Client
	url         string
	block       []byte // random, so that nothing on the way can compress it
	down, up    atomic.Int64
	most        int64 // bytes; 0 for no limit
	full        context.CancelCauseFunc
}

// measure runs one test. `moved` is the data it used, also if it failed. `most` is what it
// may use at most, or 0.
func measure(ctx context.Context, site string, most int64, by dial) (found speedTest, down, up int64, err error) {
	from, err := origin(site)
	if err != nil {
		return found, 0, 0, err
	}
	t := &siteTest{pings: newClient(by), data: newClient(by), block: make([]byte, 1<<20), most: most}
	defer t.pings.CloseIdleConnections()
	defer t.data.CloseIdleConnections()
	rand.Read(t.block)
	if t.url, err = t.begin(ctx, from); err != nil {
		return found, 0, 0, plain(ctx, err)
	}
	run, full := context.WithCancelCause(ctx)
	defer full(nil)
	t.full = full
	found, err = t.run(run)
	if cause := context.Cause(run); err != nil && cause != nil {
		err = cause
	}
	how := ""
	switch {
	case ctx.Err() != nil:
		how = "?stopped"
	case err != nil:
		how = "?failed"
	}
	t.end(how)
	found.Data = t.down.Load() + t.up.Load()
	return found, t.down.Load(), t.up.Load(), plain(ctx, err)
}

// plain says what went wrong without addresses, which Go's errors contain.
func plain(ctx context.Context, err error) error {
	var status statusError
	var no refusedTest
	var u *url.Error
	switch {
	case err == nil:
		return nil
	case ctx.Err() != nil:
		return errStopped
	case errors.As(err, &no), errors.As(err, &status):
		return err
	case errors.As(err, &u):
		return why(err)
	}
	for _, own := range []error{errNoData, errShort, errFrozen, errStalled, errCutOff, errTooMuch, errTooSlow, errDamaged, errNotSite} {
		if errors.Is(err, own) {
			return own
		}
	}
	return errors.New("the connection to the site broke")
}

var goodID = regexp.MustCompile(`^[0-9A-Za-z_-]{1,64}$`)

func (t *siteTest) begin(ctx context.Context, from string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, stalled)
	defer cancel()
	res, err := t.send(ctx, t.pings, http.MethodPost, from+"/api/test", nil)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	var said struct {
		ID         string  `json:"id"`
		Reason     string  `json:"reason"`
		RetryAfter float64 `json:"retryAfter"`
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, answerMost))
	if err != nil {
		return "", err
	}
	// A proxy in between may answer with a page of its own.
	good := json.Unmarshal(b, &said) == nil
	switch {
	case good && said.Reason != "" && res.StatusCode >= 400:
		wait := time.Duration(min(max(said.RetryAfter, 1), 24*3600)) * time.Second
		return "", refusedTest{said.Reason, wait}
	case res.StatusCode == http.StatusNotFound || res.StatusCode == http.StatusMethodNotAllowed:
		return "", errNotSite
	case res.StatusCode < 200 || res.StatusCode > 299:
		return "", statusError(res.StatusCode)
	case !good || !goodID.MatchString(said.ID): // it becomes part of an address
		return "", errNotSite
	}
	return from + "/api/test/" + said.ID, nil
}

func (t *siteTest) send(ctx context.Context, c *http.Client, method, address string, body io.Reader) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, address, body)
	if err != nil {
		return nil, errNotSite
	}
	req.Header.Set("User-Agent", service)
	return c.Do(req)
}

// end frees the test's place on the site, also when this finder is about to stop. It
// expires by itself if that fails.
func (t *siteTest) end(how string) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if res, err := t.send(ctx, t.pings, http.MethodDelete, t.url+how, nil); err == nil {
		res.Body.Close()
	}
}

// moved counts data, and ends the test when it is too much.
func (t *siteTest) moved(way *atomic.Int64, n int) {
	way.Add(int64(n))
	if t.tooMuch() {
		t.full(errTooMuch)
	}
}

func (t *siteTest) tooMuch() bool { return t.most > 0 && t.down.Load()+t.up.Load() > t.most }

func (t *siteTest) run(ctx context.Context) (r speedTest, err error) {
	if _, _, err := t.ask(ctx, stalled); err != nil { // opens the connection, so it isn't counted
		return r, err
	}
	rest(ctx, idleRest)
	var rtts []float64
	for begun := time.Now(); len(rtts) < idlePings; {
		asked := time.Now()
		if len(rtts) >= idleFewest && asked.Sub(begun) >= idlePings*idleEvery {
			break
		}
		rtt, _, err := t.ask(ctx, stalled)
		if err != nil {
			return r, err
		}
		rtts = append(rtts, rtt)
		rest(ctx, max(idleRest, idleEvery-time.Since(asked)))
	}
	idle, err := latencyOf(rtts)
	if err != nil {
		return r, err
	}
	down, downPings, err := t.download(ctx)
	if err != nil {
		return r, err
	}
	rest(ctx, 500*time.Millisecond) // for data still on its way
	up, upPings, crowded, err := t.upload(ctx, idle.median)
	if err != nil {
		return r, err
	}
	r = speedTest{Down: tidy(down), Up: tidy(up), Ping: tidy(idle.median), Jitter: tidy(idle.jitter), Crowded: crowded}
	if l, err := latencyOf(downPings); err == nil {
		r.DownPing = tidy(l.median)
	}
	if l, err := latencyOf(upPings); err == nil {
		r.UpPing = tidy(l.median)
	}
	return r, nil
}

func tidy(x float64) float64 { return math.Round(x*100) / 100 }

func rest(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}

// ask is the ping. The site also answers how much of an upload has arrived.
func (t *siteTest) ask(ctx context.Context, patience time.Duration) (rtt float64, s sample, err error) {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	var mu sync.Mutex
	elapsed := stopwatch()
	sent, back := time.Duration(-1), time.Duration(-1) // of the request alone, without opening the connection
	note := func(to *time.Duration) {
		mu.Lock()
		defer mu.Unlock()
		*to = elapsed()
	}
	traced := httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		WroteRequest:         func(httptrace.WroteRequestInfo) { note(&sent) },
		GotFirstResponseByte: func() { note(&back) },
	})
	res, err := t.send(traced, t.pings, http.MethodGet, t.url, nil)
	if err != nil {
		return 0, s, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return 0, s, statusError(res.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, answerMost))
	if err != nil {
		return 0, s, err
	}
	whole := elapsed()
	if json.Unmarshal(b, &s) != nil {
		return 0, s, errDamaged
	}
	mu.Lock()
	defer mu.Unlock()
	if sent >= 0 && back > sent {
		whole = back - sent
	}
	return float64(whole.Microseconds()) / 1000, s, nil
}

// report is ask, trying again if the connection breaks.
func (t *siteTest) report(ctx context.Context) (rtt float64, s sample, err error) {
	for broken := 1; ; broken++ {
		rtt, s, err = t.ask(ctx, reportMost)
		if err == nil || ctx.Err() != nil || errors.As(err, new(statusError)) || errors.Is(err, errDamaged) || broken > retries {
			return rtt, s, err
		}
		rest(ctx, retryPause*time.Duration(broken))
	}
}

// phase runs a transfer's connections until it is cancelled, and ends it if one of them
// fails, if it takes too long, or if this computer slept: no data moved then either, which
// would count as a slow line. `end` waits for all of them.
func phase(ctx context.Context, task func(ctx context.Context) func() error) (inner context.Context, end func()) {
	ctx, cancel := context.WithCancelCause(ctx)
	inner, free := context.WithTimeoutCause(ctx, phaseMost, errTooSlow)
	var wg sync.WaitGroup
	for range streams {
		wg.Go(func() {
			one := task(inner)
			for broken := 0; inner.Err() == nil; {
				err := one()
				if err == nil || inner.Err() != nil {
					continue
				}
				// One that breaks is opened again: the time that takes is part of how the line performs.
				if broken++; broken > retries || errors.As(err, new(statusError)) {
					cancel(err)
					return
				}
				rest(inner, retryPause*time.Duration(broken))
			}
		})
	}
	wg.Go(func() {
		for last := clock(); inner.Err() == nil; {
			rest(inner, sampleEvery)
			now := clock()
			if gap := now.Sub(last); inner.Err() == nil && (gap > frozen || gap < -frozen) {
				cancel(errFrozen)
			}
			last = now
		}
	})
	return inner, func() { cancel(nil); free(); wg.Wait() }
}

func (t *siteTest) download(ctx context.Context) (mbps float64, pings []float64, err error) {
	before := t.down.Load()
	ctx, end := phase(ctx, func(ctx context.Context) func() error {
		buf := make([]byte, 256<<10)
		return func() error { return t.fetch(ctx, buf) }
	})
	defer end()
	var warm atomic.Bool
	var mu sync.Mutex // for pings, until `pinged`
	add := func(rtt float64) {
		mu.Lock()
		defer mu.Unlock()
		pings = append(pings, rtt)
	}
	soFar := func() []float64 {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(pings)
	}
	pinged := make(chan struct{})
	go func() {
		defer close(pinged)
		for ctx.Err() == nil {
			if warm.Load() {
				asked := time.Now()
				rtt, _, err := t.ask(ctx, stalled)
				if ctx.Err() != nil {
					// The slowest is the likeliest to be still under way at the end. It took at
					// least this long, and leaving it out would flatter the line. With no answer at all,
					// it is the only number there is.
					if waited := float64(time.Since(asked).Milliseconds()); waited > middling(pings) && (len(pings) > 0 || waited >= 1000) {
						add(waited)
					}
					return
				}
				if err == nil {
					add(rtt)
				}
			}
			rest(ctx, sampleEvery)
		}
	}()
	begun := time.Now()
	moved := begun
	var s []sample
	tick := time.NewTicker(sampleEvery)
	defer tick.Stop()
	for !enough(s, soFar(), true) {
		select {
		case <-ctx.Done():
			err := context.Cause(ctx)
			end()
			<-pinged
			return 0, nil, err
		case <-tick.C:
		}
		s = append(s, sample{T: float64(time.Since(begun).Microseconds()) / 1000, Bytes: float64(t.down.Load() - before)})
		warm.Store(elapsed(s) >= warmup)
		if n := len(s); n > 1 && s[n-1].Bytes > s[n-2].Bytes {
			moved = time.Now()
		} else if s[n-1].Bytes > 0 && time.Since(moved) > cutOff {
			end()
			<-pinged
			return 0, nil, errCutOff
		}
		if s[len(s)-1].Bytes == 0 && time.Since(begun) > stalled {
			end()
			<-pinged
			return 0, nil, errStalled
		}
	}
	end()
	<-pinged
	mbps, err = throughput(s, warmup)
	return mbps, pings, err
}

func (t *siteTest) fetch(ctx context.Context, buf []byte) error {
	res, err := t.send(ctx, t.data, http.MethodGet, fmt.Sprintf("%s/download?bytes=%d", t.url, piece), nil)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return statusError(res.StatusCode)
	}
	for got := 0; ; {
		n, err := res.Body.Read(buf)
		got += n
		t.moved(&t.down, n)
		if t.tooMuch() {
			return errTooMuch
		}
		if err == io.EOF && got > 0 {
			return nil
		}
		if err != nil { // an empty answer is no way to send data either
			return err
		}
	}
}

// repeated is the body of an upload: the same random block over and over.
type repeated struct {
	t    *siteTest
	left int
}

func (r *repeated) Read(p []byte) (int, error) {
	if r.left == 0 {
		return 0, io.EOF
	}
	if r.t.tooMuch() { // it takes a moment until all transfers hear that they should stop
		return 0, errTooMuch
	}
	at := (len(r.t.block) - r.left%len(r.t.block)) % len(r.t.block)
	n := copy(p[:min(len(p), r.left)], r.t.block[at:])
	r.left -= n
	r.t.moved(&r.t.up, n)
	return n, nil
}

// push sends one piece.
func (t *siteTest) push(ctx context.Context, size int) (status int, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.url+"/upload", &repeated{t, size})
	if err != nil {
		return 0, errNotSite
	}
	req.ContentLength = int64(size)
	req.Header.Set("User-Agent", service)
	req.Header.Set("Content-Type", "application/octet-stream")
	res, err := t.data.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	io.Copy(io.Discard, io.LimitReader(res.Body, answerMost)) // so that the connection is used again
	return res.StatusCode, nil
}

// upload is measured by the site: what has left here may still be in a buffer on the way.
// Each ping brings back how much has arrived. `idle` is the usual ping.
func (t *siteTest) upload(ctx context.Context, idle float64) (mbps float64, pings []float64, crowded bool, err error) {
	// The download's queue may take long to empty, so this waits as long as the counts after it.
	first, start, err := t.report(ctx)
	if err != nil {
		return 0, nil, false, err
	}
	if start.T < 0 || start.Bytes != 0 {
		return 0, nil, false, errDamaged
	}
	s := []sample{start}
	most := atomic.Int64{}
	most.Store(uploadMost)
	ctx, end := phase(ctx, func(ctx context.Context) func() error {
		size := int64(uploadPiece)
		return func() error {
			size = min(size, most.Load())
			begun := time.Now()
			status, err := t.push(ctx, int(size))
			switch {
			case err == nil && status >= 200 && status < 300:
				// Each piece is followed by a wait for its answer. On a distant line that adds up.
				if float64(time.Since(begun).Milliseconds()) < 10*first {
					size *= 2
				}
			case size > uploadPiece && ctx.Err() == nil: // some refuse a big piece, or hang up
				most.Store(uploadPiece)
			case err != nil:
				return err
			default:
				return statusError(status)
			}
			return nil
		}
	})
	defer end()
	fail := func(err error) (float64, []float64, bool, error) { return 0, nil, false, err }
	moved := time.Now()
	asked, waited := clock(), first
	// To a distant site the pieces would still be growing when the speed looks settled.
	// As on the page, either ping can say so: a single one may be quick by chance.
	early := max(idle, first) < distant
	for !enough(s, pings, early) {
		warm := elapsed(s) >= warmup
		rtt, next, err := t.report(ctx)
		if ctx.Err() != nil {
			return fail(context.Cause(ctx))
		}
		if err != nil {
			return fail(err)
		}
		last := s[len(s)-1]
		// It can't have more than was sent.
		if next.T < last.T || next.Bytes < last.Bytes || next.Bytes > float64(t.up.Load()) {
			return fail(errDamaged)
		}
		// Some clocks stop while a computer sleeps, but not the site's. The last answer may have
		// waited behind what was still on its way here, so its own delay is no pause.
		now := clock()
		if next.T-last.T-float64(now.Sub(asked).Milliseconds()) > float64(frozen.Milliseconds())+waited {
			return fail(errFrozen)
		}
		asked, waited, crowded = now, rtt, next.Crowded
		if warm {
			pings = append(pings, rtt)
		}
		if next.Bytes > last.Bytes {
			moved = time.Now()
		} else if time.Since(moved) > stalled {
			return fail(errStalled)
		}
		s = append(s, next)
		rest(ctx, 80*time.Millisecond) // the page waits 50, and 30 for its own timing
	}
	end()
	mbps, err = throughput(s, warmup)
	return mbps, pings, crowded, err
}
