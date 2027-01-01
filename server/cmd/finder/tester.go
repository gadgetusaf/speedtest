package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"path/filepath"
	"slices"
	"time"
)

const (
	testsName   = "tests.json"
	mostTests   = 24 // a day
	testLook    = 15 * time.Second
	settleFirst = 5 * time.Minute // everything must have worked this long before a test
	soonFrom    = 5 * time.Minute // a test that couldn't be done comes this much later, or up
	soonTo      = 35 * time.Minute
	lateAfter   = 10 * time.Minute // a test this late was slept through
	quietWait   = time.Hour        // for the home to stop using the line
	missWait    = 90 * time.Second // for the router's counter to answer again
	againAfter  = 10 * time.Minute
	lowShare    = 0.8
	lowNeeds    = 5 // tests, to know what is usual
	countWait   = 25 * time.Second
	monthsKept  = 12
	defaultGB   = 20
	longOutage  = 2 * time.Minute // after one of these, it tests if the line is as fast as before
	afterGap    = 3 * time.Hour   // between two such tests, as some lines break all day
	// With a limit, the next test can be a day into the next month, or later if only few fit in one.
	farthestTest = 50 * 24 * time.Hour
)

// testPlan is what tests.json holds. It is saved before each test, so neither a restart nor
// a power cut leads to more tests or more data than asked for.
type testPlan struct {
	Next ms `json:"next"`
	// Again means that the next one checks a low result.
	Again bool `json:"again,omitempty"`
	// After means that the next one follows an outage, and Followed is when one was last planned.
	After    bool `json:"after,omitempty"`
	Followed ms   `json:"followed,omitempty"`
	// Stopped means that the last test was, as the internet didn't answer.
	Stopped bool `json:"stopped,omitempty"`
	// PerDay is what the plan was made for, so that a change shows soon.
	PerDay int `json:"perDay"`
	// Most is the monthly limit it was made for, likewise, and Made is when. A plan from later than
	// now means that the clock was set back.
	Most int64 `json:"most,omitempty"`
	Made ms    `json:"made,omitempty"`
	// Data is the bytes our tests moved in each month, such as "2026-12". There are several
	// because a clock may be wrong for a while.
	Data map[string]int64 `json:"data"`
}

// tester runs speed tests now and then.
type tester struct {
	perDay int
	most   int64 // bytes a month; 0 for no limit
	dir    string
	b      *beside
	say    func(format string, args ...any)
	save   func(speedTest)
	alerts *alerts // hears of confirmed low results; nil for none
	// Tests replace these.
	luck func() float64
	how  func() connection
	test func(ctx context.Context, most int64) (found speedTest, down, up int64, err error)

	plan    testPlan
	begun   bool
	waiting time.Time // for quiet, since then
	missing time.Time // the router's count, since then
	said    string
	warned  bool // that the limit won't last
	loaded  bool
	asked   int64 // what the last test used that someone at home asked for
	// When phones tested, and when the line was tested for them, in the last hour. They are here
	// because the page's server is a new one each time "finder home" opens it.
	phones, lines []time.Time
}

// newTester is what "run" and "home" have in common. `by` is as for measure.
func newTester(dir, site string, most int64, b *beside, by dial) *tester {
	t := &tester{most: most, dir: dir, b: b, how: ownConnection}
	t.test = func(ctx context.Context, most int64) (speedTest, int64, int64, error) {
		return measure(ctx, site, most, by)
	}
	if r, err := load(dir, time.Now()); err == nil {
		b.past.add(r.Tests...)
		t.lines = lately(r.Tests, time.Now())
	}
	return t
}

func (t *tester) run(ctx context.Context) {
	for ctx.Err() == nil {
		t.tick(ctx, clock())
		rest(ctx, testLook)
	}
}

func (t *tester) load() {
	if t.loaded {
		return
	}
	t.loaded = true
	b, err := readSmall(filepath.Join(t.dir, testsName))
	if err != nil || json.Unmarshal(b, &t.plan) != nil {
		t.plan = testPlan{} // `used` still knows the tests that were kept
	}
	maps.DeleteFunc(t.plan.Data, func(_ string, n int64) bool { return n < 0 })
	if t.plan.Data == nil {
		t.plan.Data = map[string]int64{}
	}
}

func (t *tester) store() error {
	for len(t.plan.Data) > monthsKept {
		delete(t.plan.Data, slices.Min(slices.Collect(maps.Keys(t.plan.Data))))
	}
	b, err := json.Marshal(t.plan)
	if err == nil {
		err = savePrivately(t.dir, testsName, b)
	}
	return err
}

func (t *tester) between() time.Duration { return 24 * time.Hour / time.Duration(t.perDay) }

// pace is the time between tests, longer if the month's data wouldn't last otherwise. Some of it is
// kept for the tests after an outage and after a low result. Without enough for another planned test
// before the month ends, `next` is when the new one begins.
func (t *tester) pace(now time.Time) (gap time.Duration, next time.Time) {
	gap = t.between()
	each := t.expected(now)
	if t.most == 0 || each <= 0 {
		return gap, time.Time{}
	}
	end := time.Date(now.Year(), now.Month()+1, 1, 0, 0, 0, 0, now.Location())
	tests := (t.most - min(2*each, t.most/5) - t.used(now)) / each
	if tests < 1 {
		return gap, end
	}
	return max(gap, end.Sub(now)/time.Duration(tests)), time.Time{}
}

// draw picks a moment at random, so that tests get to every hour of the day, and many
// homes don't test together.
func (t *tester) draw(now time.Time, from, to time.Duration) {
	t.waiting, t.missing = time.Time{}, time.Time{}
	t.plan.Again, t.plan.PerDay, t.plan.Most, t.plan.Made = false, t.perDay, t.most, at(now)
	t.plan.Next = at(now.Add(from + time.Duration(t.luck()*float64(to-from))))
	if err := t.store(); err != nil {
		t.tell("Couldn't save the plan for speed tests, so there are none for now: %v", err)
	}
}
func (t *tester) usual(now time.Time) {
	t.plan.After = false
	gap, next := t.pace(now)
	if !next.IsZero() { // homes shouldn't all test as the month begins
		t.draw(now, next.Sub(now), next.Sub(now)+gap)
		return
	}
	t.draw(now, gap/2, gap*3/2)
}
func (t *tester) soon(now time.Time) { t.draw(now, soonFrom, soonTo) }

// follow brings the next test forward if a long outage has just ended. Not to that very moment:
// everybody on the same line would test together.
func (t *tester) follow(now time.Time) {
	end := t.b.back.Swap(0)
	if gap := now.Sub(t.plan.Followed.time()); end == 0 || t.plan.Next == 0 || t.plan.Again || gap >= 0 && gap < afterGap {
		return
	}
	if _, ok := t.left(now); !ok {
		t.tell("The internet is back. Too little is left of this month's data for a speed test, so none shows if it is as fast as before.")
		return
	}
	t.plan.After, t.plan.Followed = true, at(now)
	if t.plan.Next.time().Sub(now) > soonTo {
		t.soon(now)
	} else {
		t.store()
	}
	t.say("The internet is back. A speed test within about half an hour shows if it is as fast as before.")
}

// tell says a thing once until something else is said.
func (t *tester) tell(format string, args ...any) {
	if line := fmt.Sprintf(format, args...); line != t.said {
		t.said = line
		t.say("%s", line)
	}
}

func month(now time.Time) string { return now.Format("2006-01") }

// used is this month's data. The results in the log count if they know more, as when the
// plan got lost.
func (t *tester) used(now time.Time) int64 {
	var sum int64
	for _, r := range t.b.past.recent(now.AddDate(0, 0, -1)) { // that goes back 30 days, and a month can have 31
		if month(r.At.time()) == month(now) {
			sum += r.Data
		}
	}
	return max(sum, t.plan.Data[month(now)])
}

// expected is about what the next test will use; 0 if there was none yet.
func (t *tester) expected(now time.Time) (n int64) {
	tests := t.b.past.recent(now)
	for _, r := range tests[max(0, len(tests)-3):] {
		n = max(n, r.Data)
	}
	return n
}

// left is what the next test may use, 0 for no limit. Without enough for one it isn't ok.
func (t *tester) left(now time.Time) (n int64, ok bool) {
	if t.most == 0 {
		return 0, true
	}
	n = t.most - t.used(now)
	return n, n > max(0, t.expected(now))
}

func (t *tester) tick(ctx context.Context, now time.Time) {
	if !t.b.turn.TryLock() {
		return // someone at home is testing, so this one waits
	}
	defer t.b.turn.Unlock()
	t.load()
	t.follow(now)
	next := t.plan.Next.time()
	first := !t.begun
	t.begun = true
	switch {
	case t.plan.Next == 0, t.plan.PerDay != t.perDay, t.plan.Most != t.most,
		t.plan.Made.time().Sub(now) > time.Minute, next.Sub(now) > farthestTest, // the clock was set back
		// Passed while the finder or the computer was off. Not at once: after a power cut,
		// many homes would test together.
		!next.After(now) && (first || t.waiting.IsZero() && now.Sub(next) > lateAfter):
		t.soon(now)
		return
	case next.After(now):
		return
	case !t.b.online.calm(now, settleFirst):
		t.soon(now)
		return
	}
	left, ok := t.left(now)
	if !ok {
		t.tell("The speed tests have used up their data for this month (%s of %s), so there are none until the next.", dataText(float64(t.used(now))/1e6), dataText(float64(t.most)/1e6))
		t.usual(now)
		return
	}
	share, known := t.b.meter.inUse(now)
	if known {
		t.missing = time.Time{}
	}
	if known && share > quietShare {
		if t.waiting.IsZero() {
			t.waiting = now
		}
		if waited := now.Sub(t.waiting); waited >= quietWait || waited < 0 {
			t.tell("Your home was using the line for an hour, so a speed test was left out.")
			t.usual(now)
		}
		return
	}
	// A reading that was missed says nothing about the home. But a router that misses them all the time
	// shouldn't end all tests.
	if !known && t.b.meter.knew(now) {
		if t.missing.IsZero() {
			t.missing = now
		}
		if waited := now.Sub(t.missing); waited >= 0 && waited < missWait {
			return
		}
	}
	t.once(ctx, now, left, known)
}

// once runs a test and plans the next one.
func (t *tester) once(ctx context.Context, now time.Time, left int64, quiet bool) {
	again, after := t.plan.Again, t.plan.After
	thisMonth := month(now)
	before := t.used(now)
	// If the power goes during the test, this much counts.
	guess := t.expected(now)
	if guess == 0 {
		guess = 1e9
	}
	if left > 0 {
		guess = min(guess, left)
	}
	t.plan.Data[thisMonth] = before + guess
	t.usual(now)
	if t.unsaved() {
		t.plan.Data[thisMonth] = before
		return // or a restart would test again at once, and the limit wouldn't hold
	}

	testing, stop := context.WithCancel(ctx)
	defer stop()
	t.b.ours.begin(now, stop)
	r, down, up, err := t.test(testing, left)
	end := clock()
	t.b.ours.end(end)
	t.plan.Data[thisMonth] = before + down + up
	var no refusedTest
	switch {
	case err == nil:
	case ctx.Err() != nil:
		t.store()
		return
	case errors.As(err, &no):
		t.tell("No speed test: %v. Trying again later.", err)
		if wait := max(no.after, soonFrom); no.reason == "blocked" {
			t.usual(end)
		} else {
			t.plan.After = after
			t.draw(end, wait, wait+soonTo-soonFrom)
		}
		return
	case testing.Err() != nil:
		t.tell("A speed test was stopped, as the internet didn't answer any more.")
		if t.plan.Stopped { // perhaps each test does that here, and trying again soon would never end
			t.usual(end)
			return
		}
		t.plan.Stopped, t.plan.After = true, after
		t.soon(end)
		return
	default:
		t.plan.Stopped = false
		t.tell("A speed test didn't work: %v.", err)
		t.usual(end)
		return
	}

	t.plan.Stopped = false
	r.At, r.Again, r.After = at(now), again, after
	r.made(t.how())
	r.VPN = t.b.online.tunneled(now)
	t.compare(ctx, &r, now, end, down, up, quiet)
	usualDown, usualUp, n := t.typical(now, r.VPN)
	// If the home or other people were using the line or the site, that explains it.
	r.Low = n >= lowNeeds && r.Home != "busy" && !r.Crowded && (r.Down < lowShare*usualDown || r.Up < lowShare*usualUp)
	t.said = ""
	t.say("Speed test: %s", r)
	if r.Low && !again {
		t.say("That is less than usual (%s down, %s up), so it tests once more in %.0f minutes.", mbpsText(usualDown), mbpsText(usualUp), againAfter.Minutes())
		t.plan.Next, t.plan.Again, t.plan.After = at(clock().Add(againAfter)), true, after
	}
	if t.store(); again && r.Low {
		t.say("That is still less than usual (%s down, %s up).%s", mbpsText(usualDown), mbpsText(usualUp), r.homeText(usualDown, usualUp))
	}
	t.save(r)
	t.b.past.add(r)
	if t.alerts != nil && n >= lowNeeds {
		t.alerts.speed(r, usualDown, usualUp)
	}
	if lasts := t.most / max(1, r.Data); t.most > 0 && lasts < int64(t.perDay)*30 && !t.warned {
		t.warned = true
		t.say("A test moves about %s here, so %s a month are enough for %d tests. They are spread over the month. -monthly-gb changes that.", dataText(float64(r.Data)/1e6), dataText(float64(t.most)/1e6), lasts)
	}
}

// unsaved says if the plan can't be kept.
func (t *tester) unsaved() bool { return t.store() != nil }

// typical is the middle of the last 30 days' tests. Those that someone asked for don't count:
// people tend to test when something feels slow. A VPN has a speed of its own, so tests through one
// are only compared with each other.
func (t *tester) typical(now time.Time, vpn bool) (down, up float64, n int) {
	var downs, ups []float64
	for _, r := range planned(t.b.past.recent(now)) {
		if r.VPN == vpn {
			downs, ups = append(downs, r.Down), append(ups, r.Up)
		}
	}
	return middling(downs), middling(ups), len(downs)
}

// compare looks at what the router counted during the test: whether it noticed the test
// at all, and whether there was much more than that.
func (t *tester) compare(ctx context.Context, r *speedTest, from, to time.Time, down, up int64, quiet bool) {
	r.Home = "unknown"
	if t.b.meter == nil {
		return
	}
	var gotDown, gotUp float64
	ok := false
	for waited := time.Duration(0); !ok && waited < countWait && ctx.Err() == nil; waited += time.Second {
		if gotDown, gotUp, ok = t.b.meter.across(from, to.Add(time.Second)); !ok {
			rest(ctx, time.Second)
		}
	}
	if !ok {
		return
	}
	own := func(got float64, sent int64) float64 { return got / max(1, float64(sent)) }
	// A test that ended early moved half the data, but the router is asked as rarely as ever.
	// So what the home may use beside it is a share of what a whole test moves.
	much := func(got float64, sent int64, mbps float64) bool {
		whole := mbps * 125 * (warmup + counted) // 1 Mbps is 125 bytes per ms
		return got-float64(sent) > 0.25*max(float64(sent), whole)
	}
	// What arrives is acknowledged the other way. That takes up to a fiftieth, which is a lot beside a
	// far slower upload.
	busy := func(answers float64) bool {
		return much(gotDown-answers*float64(up), down, r.Down) || much(gotUp-answers*float64(down), up, r.Up)
	}
	if own(gotDown, down) < 0.5 || own(gotUp, up) < 0.5 {
		r.Counter = "missed"
		return
	}
	r.Counter = "ok"
	// Addresses and checks on the way add up to a tenth. If only the answers explain the rest, it may
	// still be the home, so that stays unknown.
	if busy(0.02) {
		r.Home = "busy"
	} else if quiet && !busy(0) {
		r.Home = "quiet"
	}
}

func mbpsText(x float64) string {
	if x < 10 {
		return fmt.Sprintf("%.1f Mbps", x)
	}
	return fmt.Sprintf("%.0f Mbps", x)
}

func (r speedTest) String() string {
	return fmt.Sprintf("%s down, %s up, ping %.0f ms.", mbpsText(r.Down), mbpsText(r.Up), r.Ping)
}

// made notes how this computer was connected.
func (r *speedTest) made(c connection) { r.How, r.Port = c.How, c.Port }

// fills says if a speed is about what this computer's own port can do.
func (r speedTest) fills(mbps float64) bool { return r.Port > 0 && mbps >= 0.8*float64(r.Port) }

// homeText says what at home may be the reason for a low result, if anything is known to fit:
// a VPN, Wi-Fi, or a port that was full in each direction that was low.
func (r speedTest) homeText(usualDown, usualUp float64) string {
	slowDown, slowUp := r.Down < lowShare*usualDown, r.Up < lowShare*usualUp
	switch {
	case r.VPN:
		return " This computer used a VPN, which may be the reason."
	case r.How == byWifi:
		return " This computer was on Wi-Fi, which may be the reason."
	case (slowDown || slowUp) && (!slowDown || r.fills(r.Down)) && (!slowUp || r.fills(r.Up)):
		return fmt.Sprintf(" This computer's network port ran at %d Mbps, which may be the reason.", r.Port)
	}
	return ""
}

// portText warns if the result is about what this computer's own port can do.
func (r speedTest) portText() string {
	if !r.fills(max(r.Down, r.Up)) {
		return ""
	}
	return fmt.Sprintf("This computer's network port runs at %d Mbps, so the line may be faster than that.", r.Port)
}

// good says if a result makes sense, as files can hold anything.
func (r speedTest) good() bool {
	return r.At > 0 && r.Down > 0 && r.Up > 0 && r.Down < 1e7 && r.Up < 1e7 && r.Ping >= 0 && r.Data >= 0
}

// planned is the tests that the finder did by itself.
func planned(tests []speedTest) []speedTest {
	return slices.DeleteFunc(slices.Clone(tests), func(r speedTest) bool { return r.Asked })
}

// testsText is for the report.
func testsText(all []speedTest) (out []string) {
	tests := planned(all)
	if n := len(all) - len(tests); n > 0 {
		var last speedTest
		for _, r := range all {
			if r.Asked {
				last = r
			}
		}
		out = append(out, fmt.Sprintf("Speed tests that someone at home asked for: %d, which don't count as usual. The latest, %s: %s", n, last.At.time().Format("Mon Jan 2 15:04"), last))
	}
	if len(tests) == 0 {
		return out
	}
	var downs, ups, pings []float64
	var low []speedTest
	// What is typical is about the line, unless all of them went through a VPN.
	direct := slices.DeleteFunc(slices.Clone(tests), func(r speedTest) bool { return r.VPN })
	vpn := len(tests) - len(direct)
	for _, r := range tests {
		if !r.VPN || len(direct) == 0 {
			downs, ups, pings = append(downs, r.Down), append(ups, r.Up), append(pings, r.Ping)
		}
		if r.Low && r.Again {
			low = append(low, r)
		}
	}
	middle := speedTest{Down: middling(downs), Up: middling(ups), Ping: middling(pings)}
	out = append(out, fmt.Sprintf("Speed tests: %d. Typically %s", len(tests), middle))
	if len(direct) == 0 {
		out = append(out, "All of them went through a VPN, which can be slower than the line.")
	} else if vpn > 0 {
		out = append(out, fmt.Sprintf("Of these, %d went through a VPN, which can be slower than the line and isn't part of what is typical.", vpn))
	}
	if len(low) > 0 {
		times := "once"
		if len(low) > 1 {
			times = fmt.Sprintf("%d times", len(low))
		}
		out = append(out, fmt.Sprintf("The speed was under 80%% of usual %s, and still was %.0f minutes later:", times, againAfter.Minutes()))
		for _, r := range slices.Backward(low[max(0, len(low)-5):]) {
			note := ""
			if r.Home == "unknown" {
				note = " (it isn't known what else your home was doing)"
			}
			if home := r.homeText(middle.Down, middle.Up); home != "" {
				note += "." + home
			}
			out = append(out, fmt.Sprintf("  %s  %s down, %s up%s", r.At.time().Format("Mon Jan 2 15:04"), mbpsText(r.Down), mbpsText(r.Up), note))
		}
		if n := len(low) - 5; n > 0 {
			out = append(out, fmt.Sprintf("  and %d earlier", n))
		}
	}
	if line := afterText(tests); line != "" {
		out = append(out, line)
	}
	if port := tests[len(tests)-1].portText(); port != "" {
		out = append(out, port)
	}
	return out
}

// afterText says how the speed was after outages, once it is known what is usual.
func afterText(tests []speedTest) string {
	var after, low int
	for _, r := range tests {
		if r.After && !r.Again {
			after++
		}
		if r.After && r.Again && r.Low {
			low++
		}
	}
	if after == 0 || len(tests) <= lowNeeds {
		return ""
	}
	if low == 0 {
		return fmt.Sprintf("After outages it tested %d %s, and the speed was never low twice in a row.", after, plural(after, "time"))
	}
	return fmt.Sprintf("After outages it tested %d %s. In %d of them the speed was under 80%% of usual, and still was %.0f minutes later.", after, plural(after, "time"), low, againAfter.Minutes())
}

// testNow is "finder test".
func testNow(ctx context.Context, site string, asJSON bool, out io.Writer, by dial) error {
	if !asJSON {
		fmt.Fprintln(out, "Testing. This takes up to 30 seconds.")
	}
	now := clock()
	r, _, _, err := measure(ctx, site, 0, by)
	var no refusedTest
	if errors.As(err, &no) {
		return fmt.Errorf("%w; try again in %s", err, lasted(ms(no.after.Milliseconds())))
	}
	if err != nil {
		return err
	}
	r.At, r.Home = at(now), "unknown"
	r.made(ownConnection())
	if asJSON {
		return json.NewEncoder(out).Encode(r)
	}
	fmt.Fprintf(out, "Download  %s\nUpload    %s\n", mbpsText(r.Down), mbpsText(r.Up))
	busy := func(p float64) string {
		if p == 0 {
			return "unknown"
		}
		return fmt.Sprintf("%.0f ms", p)
	}
	fmt.Fprintf(out, "Ping      %.0f ms, %s while downloading, %s while uploading\n", r.Ping, busy(r.DownPing), busy(r.UpPing))
	if r.Crowded {
		fmt.Fprintln(out, "Other people's tests may have slowed this one.")
	}
	if r.How == byWifi {
		fmt.Fprintln(out, "This computer is on Wi-Fi, so this is the speed over Wi-Fi.")
	}
	if port := r.portText(); port != "" {
		fmt.Fprintln(out, port)
	}
	return nil
}

// testBytes turns -monthly-gb into bytes.
func testBytes(gb float64) int64 { return int64(math.Ceil(gb * 1e9)) }
