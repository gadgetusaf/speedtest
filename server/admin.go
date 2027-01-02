package main

import (
	"bufio"
	"bytes"
	"cmp"
	"crypto/sha256"
	"crypto/subtle"
	_ "embed"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The owner's view of the test log, on the private port and behind a password.
// Everything in it that came from a visitor may be hostile.

const (
	minPassword = 12
	perPage     = 100
	maxPages    = 1000
)

//go:embed admin.html
var adminHTML string
var adminPages = template.Must(template.New("admin").Funcs(template.FuncMap{
	"size": smallSize, "lasted": lasted, "browser": browserName, "num": num, "when": func(t time.Time) string { return t.UTC().Format("2006-01-02 15:04:05") },
	"curve": curveLine, "half": func(v float64) float64 { return v / 2 }, "reason": func(s string) string { return refusalNames[s] },
	"ending": func(s string) string { return endings[s] }, "mood": mood,
}).Parse(adminHTML))

// pageNames has each page's title and the part of the menu it belongs to.
var pageNames = map[string][2]string{
	"list": {"Tests", "tests"}, "one": {"One record", "tests"}, "delete": {"Delete?", "tests"}, "deleted": {"Deleted", "tests"},
	"trends": {"Trends", "trends"}, "names": {"Names", "names"}, "blocks": {"Blocked addresses", "blocks"}, "links": {"Short links", "links"},
	"linkday": {"Delete these links?", "links"},
	"homes":   {"Homes", "homes"}, "home": {"Delete this home?", "homes"}, "problem": {"That didn't work", ""},
}

// endings explains the words for how a test ended.
var endings = map[string]string{
	endNoResult: "It ran to the end, but the page didn't send its result.",
	endCompared: "It compared a single download with several. Those speeds stay on the visitor's page.",
	endLongTest: "It tested one way for a minute, to see if the speed lasts. Its speeds stay on the visitor's page.",
	endStopped:  "The visitor stopped it.",
	endLost:     "The visitor's browser went away without a word.",
	endRestart:  "The server restarted during it.",
	endLimit:    "It was cut off: a data limit was used up, and it went on for longer than a usual test takes.",
}

// mood is the color of the mark beside that word.
func mood(end string) string {
	switch end {
	case endFinished:
		return "good"
	case endFailed, endLost:
		return "poor"
	}
	return ""
}

// doneTexts say that a form did its work. Only its key is in the address.
var doneTexts = map[string]string{
	"note": "Note saved.", "no-note": "Note deleted.", "name": "Name saved.", "no-name": "Name deleted.",
	"block": "Blocked.", "no-block": "Unblocked.", "link": "Short link deleted.", "links": "Short links deleted.", "invite": "Unused invitations canceled.", "home": "Home deleted.",
}

func doneText(r *http.Request) string { return doneTexts[r.URL.Query().Get("done")] }

type admin struct {
	log      *testLog // nil if tests aren't logged; then there are no names either
	names    *names
	blocks   *blocks
	links    *links
	homes    *homes
	name     string
	zone     *time.Location // for Trends; nil for UTC
	open     bool           // no password; see Config.OpenAdmin
	password [sha256.Size]byte
	wrong    chan struct{} // wrong passwords being answered
	pause    time.Duration
	search   chan struct{} // one at a time: they read a lot
}

func newAdmin(c Config, password string) *admin {
	return &admin{log: c.Log, names: c.Names, blocks: c.Blocks, links: c.Links, homes: c.Homes, name: c.SiteName, zone: c.Zone, open: c.OpenAdmin, password: sha256.Sum256([]byte(password)), wrong: make(chan struct{}, 5), pause: time.Second, search: make(chan struct{}, 1)}
}

// turn waits for a search that is still running. It says no if the browser has gone
// by then, so that reloading a slow page doesn't line up searches nobody waits for.
// Give the turn back before answering, or a slow phone holds up the next search.
func (a *admin) turn(w http.ResponseWriter, r *http.Request) (done func(), ok bool) {
	patient(w)
	select {
	case a.search <- struct{}{}:
		patient(w)
		return sync.OnceFunc(func() { <-a.search }), true
	case <-r.Context().Done():
		return nil, false
	}
}

// read is the log's own, but stops when nobody waits for the answer any more.
func (a *admin) read(r *http.Request, day string, each func(record) bool) error {
	err := a.log.read(day, func(x record) bool { return r.Context().Err() == nil && each(x) })
	return cmp.Or(err, r.Context().Err())
}

func (a *admin) handler() http.Handler {
	mux := http.NewServeMux()
	if a.log != nil {
		mux.HandleFunc("GET /tests", a.list)
		mux.HandleFunc("GET /tests/{id}", a.one)
		mux.HandleFunc("GET /tests/find", a.findNumber)
		mux.HandleFunc("GET /tests.csv", a.csv)
		mux.HandleFunc("GET /tests.jsonl", a.jsonl)
		mux.HandleFunc("GET /tests/delete", a.askDelete)
		mux.HandleFunc("POST /tests/delete", a.delete)
		mux.HandleFunc("POST /tests/{id}/note", a.saveNote)
		mux.HandleFunc("GET /trends", a.trends)
		mux.HandleFunc("GET /names", a.listNames)
		mux.HandleFunc("POST /names", a.saveName)
	}
	if a.blocks != nil {
		mux.HandleFunc("GET /blocks", a.listBlocks)
		mux.HandleFunc("POST /blocks", a.addBlock)
		mux.HandleFunc("POST /blocks/delete", a.endBlock)
	}
	if a.links != nil {
		mux.HandleFunc("GET /links", a.listLinks)
		mux.HandleFunc("POST /links/delete", a.endLink)
		mux.HandleFunc("POST /links/day", a.endLinkDay)
	}
	if a.homes != nil {
		mux.HandleFunc("GET /homes", a.listHomes)
		mux.HandleFunc("POST /homes/invite", a.inviteHome)
		mux.HandleFunc("POST /homes/uninvite", a.uninvite)
		mux.HandleFunc("POST /homes/delete", a.endHome)
	}
	own := http.NewCrossOriginProtection().Handler(mux)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Cache-Control", "no-store")
		h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		r.Body = http.MaxBytesReader(w, r.Body, 8<<10)
		if a.allowed(w, r) {
			own.ServeHTTP(w, r)
		}
	})
}

// Endings of names that only exist inside a network.
var localNames = []string{".localhost", ".local", ".internal", ".home.arpa"}

// known says if pages without a password may be asked for under this name. Any site
// can point a name of its own at an address in the owner's network, and then their browser lets
// that site read whatever answers there. It can't do so with a bare address or a local name.
// Without a list, a name also passes if it comes without a port, as from a proxy: the owner's
// port is hardly ever the usual one, so a browser that asks it directly names it.
func known(hosts []string, host string) bool {
	name, port, err := net.SplitHostPort(host)
	if err != nil {
		name, port = strings.Trim(host, "[]"), ""
	}
	name = strings.ToLower(strings.TrimSuffix(name, "."))
	if _, err := netip.ParseAddr(name); err == nil || name != "" && !strings.Contains(name, ".") {
		return true
	}
	if slices.ContainsFunc(localNames, func(end string) bool { return strings.HasSuffix(name, end) }) || slices.Contains(hosts, name) {
		return true
	}
	return len(hosts) == 0 && name != "" && port == ""
}

// onlyKnown lets requests through that use such a name.
func onlyKnown(hosts []string, next http.Handler) http.Handler {
	var once sync.Once
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if known(hosts, r.Host) {
			next.ServeHTTP(w, r)
			return
		}
		once.Do(func() {
			log.Printf("refused the owner's pages under the name %.100q. If that name is yours, add it to ADMIN_HOSTS (-admin-hosts)", r.Host)
		})
		http.Error(w, "This server doesn't know the name in this address. If it is yours, add it to ADMIN_HOSTS.", http.StatusMisdirectedRequest)
	})
}

// readHosts reads names with commas or spaces between them.
func readHosts(text string) (list []string, err error) {
	for _, s := range strings.FieldsFunc(text, func(r rune) bool { return r == ',' || r == ' ' }) {
		if strings.ContainsAny(s, "/:*@") {
			return nil, fmt.Errorf("%q is no name, such as status.example.com", s)
		}
		list = append(list, strings.ToLower(strings.TrimSuffix(s, ".")))
	}
	return list, nil
}

// allowed checks the password, or answers the request itself.
func (a *admin) allowed(w http.ResponseWriter, r *http.Request) bool {
	if a.open {
		return true
	}
	_, given, asked := r.BasicAuth()
	sum := sha256.Sum256([]byte(given))
	if asked && subtle.ConstantTimeCompare(sum[:], a.password[:]) == 1 {
		return true
	}
	if asked { // slows down guessing
		select {
		case a.wrong <- struct{}{}:
			time.Sleep(a.pause)
			<-a.wrong
		default:
			http.Error(w, "too many wrong passwords; try again in a moment", http.StatusTooManyRequests)
			return false
		}
	}
	w.Header().Set("WWW-Authenticate", `Basic realm="Owner", charset="UTF-8"`)
	http.Error(w, "this page needs the password", http.StatusUnauthorized)
	return false
}

// filter is what the owner looks for.
type filter struct {
	Kind, From, To, Address, End, Browser, Slower string
	slower                                        float64
	network                                       netip.Prefix
	named                                         []netip.Prefix // if the address is a name instead
	shown                                         bool           // the browser is a word of browserName's
}

// ends are all the ways a test can end.
var ends = []string{endFinished, endNoResult, endCompared, endLongTest, endStopped, endFailed, endLost, endRestart, endLimit}

// decimal understands 12,5 as well: many phones offer no point. 1,000 stays an error,
// as nobody can tell what was meant.
func decimal(s string) (float64, error) {
	if i := strings.IndexByte(s, ','); i > 0 && len(s)-i <= 3 {
		s = s[:i] + "." + s[i+1:]
	}
	return strconv.ParseFloat(s, 64)
}

func readFilter(q url.Values, now time.Time) (filter, error) {
	f := filter{Kind: q.Get("kind"), From: q.Get("from"), To: q.Get("to"), Address: strings.TrimSpace(q.Get("address")),
		End: q.Get("end"), Browser: strings.TrimSpace(q.Get("browser")), Slower: strings.TrimSpace(q.Get("slower"))}
	if f.Kind == "" {
		f.Kind = kindTest
	}
	// The form would show another choice than the one that was searched for.
	if f.Kind != kindTest && f.Kind != kindRefused && f.Kind != kindMonitor {
		return f, errors.New("there is no such kind of record")
	}
	if f.End != "" && !slices.Contains(ends, f.End) {
		return f, errors.New("tests don't end that way")
	}
	if f.To == "" {
		f.To = now.UTC().Format(time.DateOnly)
	}
	to, err := time.Parse(time.DateOnly, f.To)
	if err != nil {
		return f, errors.New("the last day isn't a date")
	}
	if f.From == "" {
		f.From = to.AddDate(0, 0, -6).Format(time.DateOnly)
	}
	if _, err := time.Parse(time.DateOnly, f.From); err != nil {
		return f, errors.New("the first day isn't a date")
	}
	if f.From > f.To {
		return f, errors.New("the first day is after the last")
	}
	if f.Slower != "" {
		if f.slower, err = decimal(f.Slower); err != nil || !(f.slower > 0) {
			return f, errors.New("“slower than” must be a speed in Mbps")
		}
	}
	if f.Kind != kindTest {
		f.End, f.Slower, f.slower = "", "", 0 // only tests have these
	}
	f.network = readNetwork(f.Address)
	f.shown = shownName(f.Browser)
	return f, nil
}

// readNetwork understands one address or a range; anything else is compared as text.
func readNetwork(s string) netip.Prefix {
	if ip, err := netip.ParseAddr(s); err == nil {
		ip = ip.Unmap().WithZone("")
		return netip.PrefixFrom(ip, ip.BitLen())
	}
	p, err := netip.ParsePrefix(s)
	if err != nil {
		return netip.Prefix{}
	}
	if p.Addr().Is4In6() && p.Bits() >= 96 { // the same addresses, as they are compared
		p = netip.PrefixFrom(p.Addr().Unmap(), p.Bits()-96)
	}
	return p.Masked()
}

// from says if a record's address, or shortened address, lies in what was asked for.
func from(r record, text string, network netip.Prefix) bool {
	if !network.IsValid() {
		return r.Address == text
	}
	p := readNetwork(r.Address)
	return p.IsValid() && p.Bits() >= network.Bits() && network.Contains(p.Addr())
}

// inBrowser says if the record's browser is what was asked for. The names that the pages show only
// find those, as the whole text of Chrome, Edge and others has "Safari" in it too.
func (f filter) inBrowser(r record) bool {
	text := browserName(r.Agent)
	if !f.shown {
		text = r.Agent + " " + text
	}
	return strings.Contains(strings.ToLower(text), strings.ToLower(f.Browser))
}

func (f filter) match(r record) bool {
	day := r.Start.UTC().Format(time.DateOnly)
	return r.Kind == f.Kind && day >= f.From && day <= f.To &&
		(f.Address == "" || from(r, f.Address, f.network) || slices.ContainsFunc(f.named, func(p netip.Prefix) bool { return from(r, "", p) })) &&
		(f.End == "" || r.End == f.End) &&
		(f.Browser == "" || f.inBrowser(r)) &&
		(f.slower == 0 || r.Result != nil && *r.Result.Download < f.slower)
}

func (f filter) query() url.Values {
	q := url.Values{}
	for k, v := range map[string]string{"kind": f.Kind, "from": f.From, "to": f.To, "address": f.Address, "end": f.End, "browser": f.Browser, "slower": f.Slower} {
		if v != "" {
			q.Set(k, v)
		}
	}
	return q
}

// row is a record with what the owner wrote about it.
type row struct {
	record
	Named, Note string
}

// span is a link to the last days, so that nobody has to type dates.
type span struct {
	Text, Link string
	On         bool
}

func (a *admin) spans(path string, q url.Values, f filter, now time.Time) (all []span) {
	today := now.UTC().Format(time.DateOnly)
	for _, n := range []int{1, 7, 30, a.log.days} {
		if n > a.log.days || slices.ContainsFunc(all, func(s span) bool { return s.Text == lastDays(n) }) {
			continue
		}
		from := now.UTC().AddDate(0, 0, 1-n).Format(time.DateOnly)
		q.Set("from", from)
		q.Set("to", today)
		all = append(all, span{lastDays(n), path + "?" + q.Encode(), f.From == from && f.To == today})
	}
	return all
}

func lastDays(n int) string {
	if n == 1 {
		return "Today"
	}
	return fmt.Sprintf("Last %d days", n)
}

type dayBar struct {
	Day           string
	Count         int
	X, Y, W, H, M float64
}

// For the menu.
func (a *admin) HasLog() bool    { return a.log != nil }
func (a *admin) HasBlocks() bool { return a.blocks != nil }
func (a *admin) HasLinks() bool  { return a.links != nil }
func (a *admin) HasHomes() bool  { return a.homes != nil }

func (a *admin) show(w http.ResponseWriter, status int, page string, v map[string]any) {
	v["Name"], v["Site"] = a.name, a
	v["Title"], v["At"] = pageNames[page][0], pageNames[page][1]
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	adminPages.ExecuteTemplate(w, page, v)
}

func (a *admin) problem(w http.ResponseWriter, status int, text string) {
	a.show(w, status, "problem", map[string]any{"Text": text})
}

func (a *admin) filter(w http.ResponseWriter, r *http.Request) (filter, bool) {
	f, err := readFilter(r.URL.Query(), time.Now())
	if err != nil {
		a.problem(w, http.StatusBadRequest, "That search doesn't work: "+err.Error()+".")
	}
	return a.byName(f), err == nil
}

// byName finds the ranges if a name was given instead of an address.
func (a *admin) byName(f filter) filter {
	if !f.network.IsValid() && f.Address != "" {
		for _, n := range a.names.ranges() {
			if strings.EqualFold(n.Name, f.Address) {
				f.named = append(f.named, n.Range)
			}
		}
	}
	return f
}

// hint says why an address can't find anything, whatever the days.
func (a *admin) hint(f filter) string {
	if f.Address == "" || f.Address == "unknown" || len(f.named) > 0 {
		return ""
	}
	if !f.network.IsValid() {
		return "“" + f.Address + "” isn't an address, a range or a name you gave."
	}
	if a.log.form == "short" && a.log.olderDay() == "" {
		if kept := networkOf(f.Address); kept != f.network.String() {
			return "This log keeps only the first part of an address. Search for " + kept + " instead."
		}
	}
	return ""
}

// patient allows for a large log. The port's own limits are meant for small pages.
// The one for reading counts too: when it passes, the server takes the browser for gone.
func patient(w http.ResponseWriter) {
	c, end := http.NewResponseController(w), time.Now().Add(5*time.Minute)
	c.SetReadDeadline(end)
	c.SetWriteDeadline(end)
}

// patientWriter gives a large file more time for as long as it moves.
type patientWriter struct {
	http.ResponseWriter
	next time.Time
}

func (p *patientWriter) Write(b []byte) (int, error) {
	if now := time.Now(); now.After(p.next) {
		patient(p.ResponseWriter)
		p.next = now.Add(time.Minute)
	}
	return p.ResponseWriter.Write(b)
}

func (a *admin) list(w http.ResponseWriter, r *http.Request) {
	f, ok := a.filter(w, r)
	if !ok {
		return
	}
	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	page = min(max(page, 1), maxPages)
	done, ok := a.turn(w, r)
	if !ok {
		return
	}
	defer done()

	// Before the files, so that what is written meanwhile shows twice rather than not at all.
	var open []record
	if f.Kind == kindRefused && page == 1 {
		open = a.log.counting(f.match)
	}
	total, finished, passed := 0, 0, 0 // passed: on this page or a newer one
	visitors := map[string]struct{}{}
	var down, up, ping []float64
	var rows []record // newest first
	counts := map[string]int{}
	days, err := a.log.between(f.From, f.To)
	if err != nil {
		a.problem(w, http.StatusInternalServerError, "The log couldn't be read: "+err.Error())
		return
	}
	for _, day := range days {
		want := max(0, page*perPage-passed)
		var last []record // the day's newest, oldest first
		err := a.read(r, day, func(x record) bool {
			if !f.match(x) {
				return true
			}
			total++
			counts[day]++
			if x.Address != "" {
				visitors[x.Address] = struct{}{}
			}
			if x.Result != nil {
				finished++
			}
			if x.Result != nil && !x.Doubtful() { // made-up speeds aren't typical
				down, up, ping = append(down, *x.Result.Download), append(up, *x.Result.Upload), append(ping, x.Result.Ping.Median)
			}
			if want > 0 {
				if last = append(last, x); len(last) >= 2*want {
					last = append([]record(nil), last[len(last)-want:]...)
				}
			}
			return true
		})
		if err != nil {
			a.problem(w, http.StatusInternalServerError, "The log couldn't be read: "+err.Error())
			return
		}
		last = last[max(0, len(last)-want):]
		slices.Reverse(last)
		rows = append(rows, last[min(len(last), max(0, (page-1)*perPage-passed)):]...)
		passed += len(last)
	}
	done()

	namer, shown := a.names.namer(), make([]row, len(rows))
	for i, x := range rows {
		shown[i] = row{x, namer(x.Address), a.names.note(x.ID)}
	}
	var now []row
	for _, x := range open[:min(len(open), perPage)] {
		now = append(now, row{record: x, Named: namer(x.Address)})
	}

	addresses := a.log.form
	if a.log.mayHoldOlder() {
		addresses = "older" // these can be seen and searched for too
	}
	link := func(path string, p int) string {
		q := f.query()
		if p > 1 {
			q.Set("page", strconv.Itoa(p))
		}
		return path + "?" + q.Encode()
	}
	pages := min(max(1, (total+perPage-1)/perPage), maxPages)
	v := map[string]any{
		"F": f, "Hint": a.hint(f), "Counted": len(down), "Rows": shown, "Total": total, "Finished": finished, "Visitors": len(visitors), "Addresses": addresses, "Form": a.log.form, "OlderDay": a.log.olderDay(), "Kept": a.log.period(),
		"Down": median(down), "Up": median(up), "Ping": median(ping), "Page": page,
		"Pages": pages, "Spans": a.spans("/tests", f.query(), f, time.Now()),
		"More": f.Browser != "" || f.End != "" || f.Slower != "", "CanDelete": f.Address != "" && len(f.named) == 0,
		"Csv": link("/tests.csv", 1), "Jsonl": link("/tests.jsonl", 1),
		"Ends": ends, "Now": now, "NowMore": len(open) - len(now),
	}
	if page > 1 {
		v["Newer"] = link("/tests", min(page-1, pages)) // not through empty pages one by one
	}
	if total > page*perPage && page < maxPages {
		v["Older"] = link("/tests", page+1)
	}
	// Days that are no longer kept, or are yet to come, aren't days without tests.
	kept := f
	kept.From, kept.To = max(f.From, a.log.oldest(time.Now())), min(f.To, time.Now().UTC().Format(time.DateOnly))
	if bars, most := dayBars(kept, counts); most > 0 && len(bars) > 1 {
		v["Bars"], v["Most"], v["First"], v["Middle"], v["Last"] = bars, most, bars[0].Day, bars[len(bars)/2].Day, kept.To
	}
	a.show(w, http.StatusOK, "list", v)
}

const chartWidth, chartHeight = 720.0, 120.0

// dayBars also has the days without any tests.
func dayBars(f filter, counts map[string]int) (bars []dayBar, most int) {
	from, _ := time.Parse(time.DateOnly, f.From)
	to, _ := time.Parse(time.DateOnly, f.To)
	if from.Before(to.AddDate(0, 0, -maxLogDays)) {
		from = to.AddDate(0, 0, -maxLogDays)
	}
	for d := from; !d.After(to); d = d.AddDate(0, 0, 1) {
		day := d.Format(time.DateOnly)
		bars = append(bars, dayBar{Day: day, Count: counts[day]})
		most = max(most, counts[day])
	}
	step := chartWidth / float64(len(bars))
	for i := range bars {
		b := &bars[i]
		b.M, b.X = step, float64(i)*step
		b.W = min(max(step-2, step*0.7), 24)
		b.X += (step - b.W) / 2
		if b.Count > 0 {
			b.H = max(2, float64(b.Count)/float64(most)*chartHeight)
		}
		b.Y = chartHeight - b.H
	}
	return bars, most
}

// find decodes only days that have the ID somewhere, which is many times faster.
func (a *admin) find(r *http.Request, id string) (found record, ok bool, err error) {
	days, err := a.log.between("", "9")
	for _, day := range days {
		here := false
		bad := readLines(a.log.path(day), func(line []byte) (bool, error) {
			here = bytes.Contains(line, []byte(id))
			return !here, r.Context().Err()
		})
		if bad == nil && here {
			bad = a.read(r, day, func(x record) bool {
				if x.ID == id {
					found, ok = x, true
				}
				return !ok
			})
		}
		if ok {
			return found, true, nil
		}
		if err = errors.Join(err, bad); r.Context().Err() != nil {
			break
		}
	}
	return found, false, err
}

var recordNumber = regexp.MustCompile(`^[A-Z2-7]{26}$`) // as rand.Text makes them

// findNumber opens the record whose number a visitor passed on, however it was typed.
func (a *admin) findNumber(w http.ResponseWriter, r *http.Request) {
	number := strings.Map(func(c rune) rune {
		if c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' {
			return c
		}
		return -1
	}, strings.ToUpper(r.URL.Query().Get("number")))
	if !recordNumber.MatchString(number) {
		a.problem(w, http.StatusBadRequest, "That isn't a record number. It has 26 letters and digits, and never a 0, 1, 8 or 9.")
		return
	}
	http.Redirect(w, r, "/tests/"+number, http.StatusSeeOther)
}

func (a *admin) one(w http.ResponseWriter, r *http.Request) {
	done, ok := a.turn(w, r)
	if !ok {
		return
	}
	x, ok, err := a.find(r, r.PathValue("id"))
	done()
	switch {
	case err != nil:
		a.problem(w, http.StatusInternalServerError, "The log couldn't be read: "+err.Error())
	case !ok:
		a.problem(w, http.StatusNotFound, "There is no such record. It may have been deleted, as all are after "+a.log.period()+" at the latest, or the disk had no room for it.")
	default:
		top, points := 0.0, 0
		if x.Result != nil {
			for _, c := range [][]float64{x.Result.DownloadCurve, x.Result.UploadCurve} {
				points = max(points, len(c))
				for _, v := range c {
					top = max(top, v)
				}
			}
		}
		// The form is about the range that has the name, or emptying it would do nothing.
		owns, whole := x.Address, ""
		named := rangeOf(a.names.ranges(), x.Address)
		if named.Name != "" && named.Range != readNetwork(x.Address) {
			owns, whole = named.Range.String(), named.Range.String()
		}
		a.show(w, http.StatusOK, "one", map[string]any{"R": x, "Top": top, "Over": curveSeconds(points), "Doubtful": x.Doubtful(), "Named": named.Name, "Owns": owns, "Whole": whole, "Note": a.names.note(x.ID), "Done": doneText(r)})
	}
}

// export passes on every match, oldest first.
func (a *admin) export(w http.ResponseWriter, r *http.Request, kind, name string, each func(io.Writer) func(record) error) {
	f, ok := a.filter(w, r)
	if !ok {
		return
	}
	days, err := a.log.between(f.From, f.To)
	if err != nil {
		a.problem(w, http.StatusInternalServerError, "The log couldn't be read: "+err.Error())
		return
	}
	patient(w)
	w.Header().Set("Content-Type", kind)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="tests-%s-to-%s.%s"`, f.From, f.To, name))
	out := bufio.NewWriter(&patientWriter{ResponseWriter: w})
	put := each(out)
	slices.Reverse(days)
	for _, day := range days {
		patient(w) // even if nothing in it matches
		var failed error
		err := a.read(r, day, func(x record) bool {
			if f.match(x) {
				failed = put(x)
			}
			return failed == nil
		})
		if errors.Join(err, failed) != nil {
			panic(http.ErrAbortHandler) // so that half a file isn't taken for a whole one
		}
	}
	out.Flush()
}

func (a *admin) jsonl(w http.ResponseWriter, r *http.Request) {
	a.export(w, r, "application/jsonl", "jsonl", func(out io.Writer) func(record) error {
		namer := a.names.namer()
		return func(x record) error {
			return json.NewEncoder(out).Encode(struct {
				record
				Name string `json:"name,omitempty"`
				Note string `json:"note,omitempty"`
			}{x, namer(x.Address), a.names.note(x.ID)})
		}
	})
}

func (a *admin) csv(w http.ResponseWriter, r *http.Request) {
	a.export(w, r, "text/csv; charset=utf-8", "csv", func(out io.Writer) func(record) error {
		io.WriteString(out, "\uFEFF") // or Excel garbles accents
		c := csv.NewWriter(out)
		c.Write([]string{"id", "kind", "start_utc", "seconds", "ended", "address", "browser", "download_mbps", "upload_mbps",
			"ping_ms", "jitter_ms", "ping_spikes", "ping_count", "ping_while_downloading_ms", "ping_while_uploading_ms",
			"bytes_sent", "bytes_received", "websockets", "one_connection", "other_tests_running", "doubtful", "refused_because", "refused_times", "name", "note",
			"ping_usual_low_ms", "ping_usual_high_ms"}) // new ones go at the end, as spreadsheets may count columns
		namer := a.names.namer()
		c.Flush()
		return func(x record) error {
			row := []string{x.ID, x.Kind, x.Start.UTC().Format(time.RFC3339), num(x.Seconds), x.End, cell(x.Address), cell(x.Agent), "", "", "", "", "", "", "", ""}
			if m := x.Result; m != nil {
				copy(row[7:], []string{num(*m.Download), num(*m.Upload), num(m.Ping.Median), num(m.Ping.Jitter), num(m.Ping.Spikes), num(m.Ping.Count)})
				if m.DownloadPing != nil {
					row[13] = num(m.DownloadPing.Median)
				}
				if m.UploadPing != nil {
					row[14] = num(m.UploadPing.Median)
				}
			}
			yes := func(b bool) string {
				if b {
					return "yes"
				}
				return ""
			}
			row = append(row, strconv.FormatInt(x.Sent, 10), strconv.FormatInt(x.Received, 10), yes(x.Sockets), yes(x.Result != nil && x.Result.Shared),
				yes(x.Crowded), yes(x.Doubtful()), x.Reason, strconv.FormatInt(x.Count, 10), cell(namer(x.Address)), cell(a.names.note(x.ID)), "", "")
			if x.Result != nil && x.Result.Ping.Low != nil {
				copy(row[len(row)-2:], []string{num(*x.Result.Ping.Low), num(*x.Result.Ping.High)})
			}
			c.Write(row)
			c.Flush()
			return c.Error()
		}
	})
}

// Where a comma marks decimals, a spreadsheet may start a new cell at each semicolon. It takes
// quotes at the start of a cell for the file's own, and drops them.
var hiddenFormula = regexp.MustCompile(`([;,\t]"*)([=+@-])`)

// cell is text that a spreadsheet won't run as a formula.
func cell(s string) string {
	if s != "" && strings.ContainsRune("=+-@\t\r", rune(s[0])) {
		s = "'" + s
	}
	return hiddenFormula.ReplaceAllString(s, "$1'$2")
}

// target is what to delete: one record, or all from an address.
func target(get func(string) string) (match func(record) bool, id, address string) {
	id, address = get("id"), strings.TrimSpace(get("address"))
	if id != "" {
		return func(r record) bool { return r.ID == id }, id, ""
	}
	if address == "" {
		return nil, "", ""
	}
	network := readNetwork(address)
	return func(r record) bool { return from(r, address, network) }, "", address
}

func (a *admin) askDelete(w http.ResponseWriter, r *http.Request) {
	match, id, address := target(r.URL.Query().Get)
	if match == nil {
		a.problem(w, http.StatusBadRequest, "Nothing was chosen to delete.")
		return
	}
	done, ok := a.turn(w, r)
	if !ok {
		return
	}
	defer done()
	n := len(a.log.counting(match))
	days, err := a.log.between("", "9")
	if err != nil {
		a.problem(w, http.StatusInternalServerError, "The log couldn't be read: "+err.Error())
		return
	}
	if id != "" {
		_, ok, err := a.find(r, id)
		if err != nil {
			a.problem(w, http.StatusInternalServerError, "The log couldn't be read: "+err.Error())
			return
		}
		if days = nil; ok {
			n = 1
		}
	}
	for _, day := range days {
		if err := a.read(r, day, func(x record) bool {
			if match(x) {
				n++
			}
			return true
		}); err != nil {
			a.problem(w, http.StatusInternalServerError, "The log couldn't be read: "+err.Error())
			return
		}
	}
	done()
	if n == 0 {
		a.problem(w, http.StatusNotFound, "There are no such records.")
		return
	}
	a.show(w, http.StatusOK, "delete", map[string]any{"Count": n, "ID": id, "Address": address})
}

func (a *admin) delete(w http.ResponseWriter, r *http.Request) {
	match, id, address := target(r.PostFormValue)
	if match == nil {
		a.problem(w, http.StatusBadRequest, "Nothing was chosen to delete.")
		return
	}
	if id != "" {
		a.deleteOne(w, r, id)
		return
	}
	patient(w)
	gone := map[string]bool{}
	n, err := a.log.remove(func(x record) bool {
		if match(x) {
			gone[x.ID] = true
			return true
		}
		return false
	})
	if err != nil {
		address = "" // some of its records may still be there, and they need its name
	}
	// Notes on what is gone go too, even if a full disk kept some of the records.
	if err = errors.Join(err, a.names.forget(gone, address)); err != nil {
		a.problem(w, http.StatusInternalServerError, fmt.Sprintf("%d records were deleted, but not everything: %v", n, err))
		return
	}
	a.show(w, http.StatusOK, "deleted", map[string]any{"Count": n})
}

// deleteOne changes only the file that has the record, as going through a large log takes a while.
func (a *admin) deleteOne(w http.ResponseWriter, r *http.Request, id string) {
	done, ok := a.turn(w, r)
	if !ok {
		return
	}
	x, ok, err := a.find(r, id)
	done()
	n := 0
	if err == nil && ok {
		if n, err = a.log.removeOne(x); err == nil {
			err = a.names.forget(map[string]bool{id: true}, "")
		}
	}
	switch {
	case err != nil:
		a.problem(w, http.StatusInternalServerError, fmt.Sprintf("%d records were deleted, but not everything: %v", n, err))
	case n == 0:
		a.problem(w, http.StatusNotFound, "There is no such record. It may have been deleted already.")
	default:
		a.show(w, http.StatusOK, "deleted", map[string]any{"Count": n})
	}
}

// back answers a form. Reloading the page it leads to doesn't send the form again.
func (a *admin) back(w http.ResponseWriter, r *http.Request, to string, err error) {
	if err != nil {
		a.problem(w, http.StatusBadRequest, "That didn't work: "+err.Error()+".")
		return
	}
	http.Redirect(w, r, to, http.StatusSeeOther)
}

func (a *admin) saveNote(w http.ResponseWriter, r *http.Request) {
	// A form that was cut off on its way looks empty, and an empty note deletes the saved one.
	if err := r.ParseForm(); err != nil || !r.PostForm.Has("note") {
		a.problem(w, http.StatusBadRequest, "The note didn't arrive whole, so nothing was changed. Try again.")
		return
	}
	// Browsers send a new line as two characters, but count it as one of the 500.
	note, done := strings.ReplaceAll(r.PostFormValue("note"), "\r\n", "\n"), "note"
	free, ok := a.turn(w, r)
	if !ok {
		return
	}
	x, ok, err := a.find(r, r.PathValue("id"))
	free()
	if strings.TrimSpace(note) == "" {
		done = "no-note"
	}
	if err == nil && !ok {
		err = errors.New("there is no such record")
	}
	if err == nil {
		err = a.names.setNote(x, note)
	}
	a.back(w, r, "/tests/"+url.PathEscape(x.ID)+"?done="+done, err)
}

func (a *admin) saveName(w http.ResponseWriter, r *http.Request) {
	to := "/names"
	if id := r.PostFormValue("back"); id != "" {
		to = "/tests/" + url.PathEscape(id)
	}
	address, name, done := r.PostFormValue("address"), r.PostFormValue("name"), "name"
	var err error
	if strings.TrimSpace(name) == "" {
		done = "no-name"
	} else {
		err = a.unseen(strings.TrimSpace(address))
	}
	if err == nil {
		err = a.names.setName(address, name)
	}
	a.back(w, r, to+"?done="+done, err)
}

// unseen says why a name for an address would show nowhere, if so: the log keeps less of each
// address. It would also be more than the owner wanted to keep.
func (a *admin) unseen(address string) error {
	p := readNetwork(address)
	if !p.IsValid() || a.log.mayHoldOlder() || !fuller(plainRange(p), a.log.form) {
		return nil
	}
	if a.log.form == "none" {
		return errors.New("this log keeps no addresses, so a name for one would show nowhere")
	}
	return errors.New("this log keeps only the first part of an address. Give " + networkOf(address) + " a name instead")
}

func (a *admin) listNames(w http.ResponseWriter, r *http.Request) {
	rs := a.names.ranges()
	slices.SortFunc(rs, func(x, y namedRange) int {
		return cmp.Or(strings.Compare(strings.ToLower(x.Name), strings.ToLower(y.Name)), x.Range.Compare(y.Range))
	})
	a.show(w, http.StatusOK, "names", map[string]any{"Names": rs, "Done": doneText(r)})
}

func (a *admin) listBlocks(w http.ResponseWriter, r *http.Request) {
	type one struct {
		Range, Reason, From, Until, Named string
	}
	namer := func(string) string { return "" }
	if a.names != nil {
		namer = a.names.namer()
	}
	var all []one
	for p, x := range a.blocks.now() {
		all = append(all, one{p, x.Reason, x.From.Format(time.DateOnly), x.Until.Format(time.DateOnly), namer(p)})
	}
	slices.SortFunc(all, func(x, y one) int { return cmp.Or(strings.Compare(y.From, x.From), strings.Compare(x.Range, y.Range)) })
	a.show(w, http.StatusOK, "blocks", map[string]any{"Blocks": all, "Address": wholeHome(r.URL.Query().Get("address")), "Days": []int{1, 7, 30, 90, 365}, "Done": doneText(r)})
}

// wholeHome widens one IPv6 address to its /64, or its owner would come back with the next one.
func wholeHome(address string) string {
	if p := readNetwork(address); p.IsValid() && p.Addr().Is6() && p.IsSingleIP() {
		return netip.PrefixFrom(p.Addr(), 64).Masked().String()
	}
	return address
}

func (a *admin) addBlock(w http.ResponseWriter, r *http.Request) {
	days, _ := strconv.Atoi(r.PostFormValue("days"))
	_, err := a.blocks.add(r.PostFormValue("address"), r.PostFormValue("reason"), days, time.Now())
	a.back(w, r, "/blocks?done=block", err)
}

func (a *admin) endBlock(w http.ResponseWriter, r *http.Request) {
	a.back(w, r, "/blocks?done=no-block", a.blocks.remove(r.PostFormValue("range")))
}

func (a *admin) listLinks(w http.ResponseWriter, r *http.Request) {
	a.show(w, http.StatusOK, "links", map[string]any{"Count": len(a.links.now()), "Most": maxLinks, "Days": a.links.days, "Made": a.links.perDay(), "Done": doneText(r)})
}

func (a *admin) endLink(w http.ResponseWriter, r *http.Request) {
	given := strings.TrimSpace(r.PostFormValue("link"))
	code := strings.ToLower(given[strings.LastIndex(given, "/")+1:])
	if _, ok := a.links.now()[code]; !ok {
		a.problem(w, http.StatusNotFound, "There is no such short link. It may have been deleted already.")
		return
	}
	a.back(w, r, "/links?done=link", a.links.change(func(m map[string]link) error { delete(m, code); return nil }))
}

// endLinkDay asks first, as it can be many links of many visitors.
func (a *admin) endLinkDay(w http.ResponseWriter, r *http.Request) {
	day := r.PostFormValue("day")
	days := a.links.perDay()
	i := slices.IndexFunc(days, func(x linkDay) bool { return x.Day == day })
	if i < 0 || !r.PostForm.Has("day") { // an empty one stands for links without a day
		a.problem(w, http.StatusNotFound, "There are no short links of that day. They may have been deleted already.")
		return
	}
	if r.PostFormValue("sure") == "" {
		a.show(w, http.StatusOK, "linkday", map[string]any{"D": days[i], "Today": day == time.Now().UTC().Format(time.DateOnly)})
		return
	}
	a.back(w, r, "/links?done=links", a.links.removeDay(day))
}

func (a *admin) listHomes(w http.ResponseWriter, r *http.Request) { a.showHomes(w, "", doneText(r)) }

func (a *admin) showHomes(w http.ResponseWriter, code, done string) {
	h := a.homes
	a.show(w, http.StatusOK, "homes", map[string]any{"Homes": h.list(h.clock()), "Most": h.most, "Open": h.invited(h.clock()), "Code": code, "Done": done,
		"Damaged": h.damaged, "Messages": h.push != nil})
}

// inviteHome shows the code at once, and never again.
func (a *admin) inviteHome(w http.ResponseWriter, _ *http.Request) {
	code, err := a.homes.invite(a.homes.clock())
	if err != nil {
		a.problem(w, http.StatusBadRequest, "That didn't work: "+err.Error()+".")
		return
	}
	a.showHomes(w, code, "")
}

func (a *admin) uninvite(w http.ResponseWriter, r *http.Request) {
	a.back(w, r, "/homes?done=invite", a.homes.invites.change(func(m map[string]time.Time) error { clear(m); return nil }))
}

// endHome asks first. The number is in the form, so that no address has it.
func (a *admin) endHome(w http.ResponseWriter, r *http.Request) {
	id := r.PostFormValue("home")
	rows := a.homes.list(a.homes.clock())
	i := slices.IndexFunc(rows, func(x homeRow) bool { return x.ID == id })
	if i < 0 {
		a.problem(w, http.StatusNotFound, "There is no such home. It may have been deleted already.")
		return
	}
	if r.PostFormValue("sure") == "" {
		a.show(w, http.StatusOK, "home", map[string]any{"H": rows[i]})
		return
	}
	a.back(w, r, "/homes?done=home", a.homes.remove(id))
}

func median(v []float64) any {
	if len(v) == 0 {
		return nil
	}
	slices.Sort(v)
	m := len(v) / 2
	if len(v)%2 == 0 {
		return (v[m-1] + v[m]) / 2
	}
	return v[m]
}

// num writes a number the way the page does: fewer decimals for bigger ones.
func num(v any) string {
	var f float64
	switch x := v.(type) {
	case float64:
		f = x
	case *float64:
		if x == nil {
			return "–"
		}
		f = *x
	default:
		return "–"
	}
	return strconv.FormatFloat(math.Round(f*100)/100, 'f', -1, 64)
}

// smallSize doesn't call a little data none.
func smallSize(n int64) string {
	if n > 0 && n < 1e6 {
		return "<1 MB"
	}
	return size(n)
}

// lasted is a length of time in words.
func lasted(seconds float64) string {
	m := int(seconds / 60)
	switch {
	case m < 2:
		return num(seconds) + " s"
	case m < 60:
		return fmt.Sprintf("%d min", m)
	}
	return fmt.Sprintf("%d h %d min", m/60, m%60)
}

// curveSeconds is how long a chart of curves with so many points has to be. Slow answers make a
// test go on past the usual 10 seconds.
func curveSeconds(points int) float64 { return max(10, float64(points-1)*0.5) }

// curveLine is the points of a line in a chart of 720 by 120, over so many seconds.
func curveLine(points []float64, top, over float64) string {
	var b strings.Builder
	for i, v := range points {
		x := float64(i) * 0.5 / over * chartWidth
		fmt.Fprintf(&b, "%.1f,%.1f ", x, chartHeight*(1-v/max(top, 1e-9)))
	}
	return strings.TrimSpace(b.String())
}

// What browsers and systems call themselves, each followed by our name for it. The first one counts.
var (
	browserWords = []string{"Edg", "Edge", "OPR/", "Opera", "SamsungBrowser", "Samsung", "Firefox/", "Firefox", "FxiOS", "Firefox", "Chrome/", "Chrome", "CriOS", "Chrome", "Safari/", "Safari"}
	systemWords  = []string{"iPhone", "iPhone", "iPad", "iPad", "Android", "Android", "Windows", "Windows", "CrOS", "ChromeOS", "Mac OS", "Mac", "Linux", "Linux"}
)

// shownName says if it is a whole word of what browserName returns.
func shownName(s string) bool {
	for _, words := range [][]string{browserWords, systemWords, {"", "other"}} {
		for i := 1; i < len(words); i += 2 {
			if strings.EqualFold(words[i], s) {
				return true
			}
		}
	}
	return false
}

// browserName is a guess for reading at a glance; the record has the whole text.
func browserName(agent string) string {
	first := func(pairs []string) string {
		for i := 0; i < len(pairs); i += 2 {
			if strings.Contains(agent, pairs[i]) {
				return pairs[i+1]
			}
		}
		return ""
	}
	name, system := first(browserWords), first(systemWords)
	switch {
	case name == "" && system == "":
		return "other"
	case name == "":
		return system
	case system == "":
		return name
	}
	return name + ", " + system
}
