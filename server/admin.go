package main

import (
	"bufio"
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
	"math"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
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
	"size": size, "browser": browserName, "num": num, "when": func(t time.Time) string { return t.UTC().Format("2006-01-02 15:04:05") },
	"curve": curveLine, "reason": func(s string) string { return refusalNames[s] },
}).Parse(adminHTML))

type admin struct {
	log      *testLog // nil if tests aren't logged; then there are no names either
	names    *names
	blocks   *blocks
	links    *links
	homes    *homes
	name     string
	open     bool // no password; see Config.OpenAdmin
	password [sha256.Size]byte
	wrong    chan struct{} // wrong passwords being answered
	pause    time.Duration
	search   chan struct{} // one at a time: they read a lot
}

func newAdmin(c Config, password string) *admin {
	return &admin{log: c.Log, names: c.Names, blocks: c.Blocks, links: c.Links, homes: c.Homes, name: c.SiteName, open: c.OpenAdmin, password: sha256.Sum256([]byte(password)), wrong: make(chan struct{}, 5), pause: time.Second, search: make(chan struct{}, 1)}
}

func (a *admin) handler() http.Handler {
	mux := http.NewServeMux()
	if a.log != nil {
		mux.HandleFunc("GET /tests", a.list)
		mux.HandleFunc("GET /tests/{id}", a.one)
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
}

func readFilter(q url.Values, now time.Time) (filter, error) {
	f := filter{Kind: q.Get("kind"), From: q.Get("from"), To: q.Get("to"), Address: strings.TrimSpace(q.Get("address")),
		End: q.Get("end"), Browser: strings.TrimSpace(q.Get("browser")), Slower: strings.TrimSpace(q.Get("slower"))}
	if f.Kind == "" {
		f.Kind = kindTest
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
		if f.slower, err = strconv.ParseFloat(f.Slower, 64); err != nil || !(f.slower > 0) {
			return f, errors.New("“slower than” must be a speed in Mbps")
		}
	}
	if f.Kind != kindTest {
		f.End, f.Slower, f.slower = "", "", 0 // only tests have these
	}
	f.network = readNetwork(f.Address)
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

func (f filter) match(r record) bool {
	day := r.Start.UTC().Format(time.DateOnly)
	return r.Kind == f.Kind && day >= f.From && day <= f.To &&
		(f.Address == "" || from(r, f.Address, f.network) || slices.ContainsFunc(f.named, func(p netip.Prefix) bool { return from(r, "", p) })) &&
		(f.End == "" || r.End == f.End) &&
		(f.Browser == "" || strings.Contains(strings.ToLower(r.Agent+" "+browserName(r.Agent)), strings.ToLower(f.Browser))) &&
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
	if !f.network.IsValid() && f.Address != "" {
		for _, n := range a.names.ranges() {
			if strings.EqualFold(n.Name, f.Address) {
				f.named = append(f.named, n.Range)
			}
		}
	}
	return f, err == nil
}

// patient allows for a large log. The port's own limit is meant for small pages.
func patient(w http.ResponseWriter) {
	http.NewResponseController(w).SetWriteDeadline(time.Now().Add(5 * time.Minute))
}

func (a *admin) list(w http.ResponseWriter, r *http.Request) {
	f, ok := a.filter(w, r)
	if !ok {
		return
	}
	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	page = min(max(page, 1), maxPages)
	patient(w)
	a.search <- struct{}{}
	defer func() { <-a.search }()

	total, finished := 0, 0
	visitors := map[string]struct{}{}
	var down, up, ping []float64
	var rows []record // newest first
	counts := map[string]int{}
	for _, day := range a.log.between(f.From, f.To) {
		want := max(0, page*perPage-len(rows))
		var last []record // the day's newest, oldest first
		err := a.log.read(day, func(x record) bool {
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
		rows = append(rows, last...)
	}
	rows = rows[min(len(rows), (page-1)*perPage):]

	namer, shown := a.names.namer(), make([]row, len(rows))
	for i, x := range rows {
		shown[i] = row{x, namer(x.Address), a.names.note(x.ID)}
	}

	link := func(path string, p int) string {
		q := f.query()
		if p > 1 {
			q.Set("page", strconv.Itoa(p))
		}
		return path + "?" + q.Encode()
	}
	v := map[string]any{
		"F": f, "Rows": shown, "Total": total, "Finished": finished, "Visitors": len(visitors), "Addresses": a.log.form,
		"Down": median(down), "Up": median(up), "Ping": median(ping), "Page": page,
		"Csv": link("/tests.csv", 1), "Jsonl": link("/tests.jsonl", 1),
		"Ends": []string{endFinished, endNoResult, endCompared, endStopped, endFailed, endLost, endRestart},
	}
	if page > 1 {
		v["Newer"] = link("/tests", page-1)
	}
	if total > page*perPage && page < maxPages {
		v["Older"] = link("/tests", page+1)
	}
	if bars, most := dayBars(f, counts); most > 0 && len(bars) > 1 {
		v["Bars"], v["Most"], v["Middle"] = bars, most, bars[len(bars)/2].Day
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

func (a *admin) find(id string) (found record, ok bool, err error) {
	for _, day := range a.log.between("", "9") {
		err = errors.Join(err, a.log.read(day, func(r record) bool {
			if r.ID == id {
				found, ok = r, true
			}
			return !ok
		}))
		if ok {
			return found, true, nil
		}
	}
	return found, false, err
}

func (a *admin) one(w http.ResponseWriter, r *http.Request) {
	patient(w)
	a.search <- struct{}{}
	x, ok, err := a.find(r.PathValue("id"))
	<-a.search
	switch {
	case err != nil:
		a.problem(w, http.StatusInternalServerError, "The log couldn't be read: "+err.Error())
	case !ok:
		a.problem(w, http.StatusNotFound, "There is no such record. It may have been deleted.")
	default:
		top := 0.0
		if x.Result != nil {
			for _, c := range [][]float64{x.Result.DownloadCurve, x.Result.UploadCurve} {
				for _, v := range c {
					top = max(top, v)
				}
			}
		}
		a.show(w, http.StatusOK, "one", map[string]any{"R": x, "Top": top, "Doubtful": x.Doubtful(), "Named": a.names.namer()(x.Address), "Note": a.names.note(x.ID)})
	}
}

// export passes on every match, oldest first.
func (a *admin) export(w http.ResponseWriter, r *http.Request, kind, name string, each func(io.Writer) func(record) error) {
	f, ok := a.filter(w, r)
	if !ok {
		return
	}
	patient(w)
	w.Header().Set("Content-Type", kind)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="tests-%s-to-%s.%s"`, f.From, f.To, name))
	out := bufio.NewWriter(w)
	put := each(out)
	days := a.log.between(f.From, f.To)
	slices.Reverse(days)
	for _, day := range days {
		var failed error
		err := a.log.read(day, func(x record) bool {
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
		return func(x record) error { return json.NewEncoder(out).Encode(x) }
	})
}

func (a *admin) csv(w http.ResponseWriter, r *http.Request) {
	a.export(w, r, "text/csv; charset=utf-8", "csv", func(out io.Writer) func(record) error {
		c := csv.NewWriter(out)
		c.Write([]string{"id", "kind", "start_utc", "seconds", "ended", "address", "browser", "download_mbps", "upload_mbps",
			"ping_ms", "jitter_ms", "ping_spikes", "ping_count", "ping_while_downloading_ms", "ping_while_uploading_ms",
			"bytes_sent", "bytes_received", "websockets", "one_connection", "other_tests_running", "doubtful", "refused_because", "refused_times", "name", "note"})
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
				yes(x.Crowded), yes(x.Doubtful()), x.Reason, strconv.FormatInt(x.Count, 10), cell(namer(x.Address)), cell(a.names.note(x.ID)))
			c.Write(row)
			c.Flush()
			return c.Error()
		}
	})
}

// cell is text that a spreadsheet won't run as a formula.
func cell(s string) string {
	if s != "" && strings.ContainsRune("=+-@\t\r", rune(s[0])) {
		return "'" + s
	}
	return s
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
	patient(w)
	a.search <- struct{}{}
	defer func() { <-a.search }()
	n := 0
	for _, day := range a.log.between("", "9") {
		if err := a.log.read(day, func(x record) bool {
			if match(x) {
				n++
			}
			return true
		}); err != nil {
			a.problem(w, http.StatusInternalServerError, "The log couldn't be read: "+err.Error())
			return
		}
	}
	if n == 0 {
		a.problem(w, http.StatusNotFound, "There are no such records.")
		return
	}
	a.show(w, http.StatusOK, "delete", map[string]any{"Count": n, "ID": id, "Address": address})
}

func (a *admin) delete(w http.ResponseWriter, r *http.Request) {
	match, _, address := target(r.PostFormValue)
	if match == nil {
		a.problem(w, http.StatusBadRequest, "Nothing was chosen to delete.")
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
	if err == nil {
		err = a.names.forget(gone, address)
	}
	if err != nil {
		a.problem(w, http.StatusInternalServerError, fmt.Sprintf("%d records were deleted, but not everything: %v", n, err))
		return
	}
	a.show(w, http.StatusOK, "deleted", map[string]any{"Count": n})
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
	x, ok, err := a.find(r.PathValue("id"))
	if err == nil && !ok {
		err = errors.New("there is no such record")
	}
	if err == nil {
		err = a.names.setNote(x, r.PostFormValue("note"))
	}
	a.back(w, r, "/tests/"+url.PathEscape(x.ID), err)
}

func (a *admin) saveName(w http.ResponseWriter, r *http.Request) {
	to := "/names"
	if id := r.PostFormValue("back"); id != "" {
		to = "/tests/" + url.PathEscape(id)
	}
	a.back(w, r, to, a.names.setName(r.PostFormValue("address"), r.PostFormValue("name")))
}

func (a *admin) listNames(w http.ResponseWriter, _ *http.Request) {
	rs := a.names.ranges()
	slices.SortFunc(rs, func(x, y namedRange) int {
		return cmp.Or(strings.Compare(strings.ToLower(x.Name), strings.ToLower(y.Name)), x.Range.Compare(y.Range))
	})
	a.show(w, http.StatusOK, "names", map[string]any{"Names": rs})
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
	a.show(w, http.StatusOK, "blocks", map[string]any{"Blocks": all, "Address": r.URL.Query().Get("address"), "Days": []int{1, 7, 30, 90, 365}})
}

func (a *admin) addBlock(w http.ResponseWriter, r *http.Request) {
	days, _ := strconv.Atoi(r.PostFormValue("days"))
	_, err := a.blocks.add(r.PostFormValue("address"), r.PostFormValue("reason"), days, time.Now())
	a.back(w, r, "/blocks", err)
}

func (a *admin) endBlock(w http.ResponseWriter, r *http.Request) {
	a.back(w, r, "/blocks", a.blocks.remove(r.PostFormValue("range")))
}

func (a *admin) listLinks(w http.ResponseWriter, _ *http.Request) {
	a.show(w, http.StatusOK, "links", map[string]any{"Count": len(a.links.now()), "Most": maxLinks, "Days": a.links.days})
}

func (a *admin) endLink(w http.ResponseWriter, r *http.Request) {
	given := strings.TrimSpace(r.PostFormValue("link"))
	code := strings.ToLower(given[strings.LastIndex(given, "/")+1:])
	if _, ok := a.links.now()[code]; !ok {
		a.problem(w, http.StatusNotFound, "There is no such short link. It may have been deleted already.")
		return
	}
	a.back(w, r, "/links", a.links.change(func(m map[string]link) error { delete(m, code); return nil }))
}

func (a *admin) listHomes(w http.ResponseWriter, _ *http.Request) { a.showHomes(w, "") }

func (a *admin) showHomes(w http.ResponseWriter, code string) {
	h := a.homes
	a.show(w, http.StatusOK, "homes", map[string]any{"Homes": h.list(h.clock()), "Most": h.most, "Open": len(h.invites.now()), "Code": code,
		"Damaged": h.damaged, "Messages": h.push != nil})
}

// inviteHome shows the code at once, and never again.
func (a *admin) inviteHome(w http.ResponseWriter, _ *http.Request) {
	code, err := a.homes.invite(a.homes.clock())
	if err != nil {
		a.problem(w, http.StatusBadRequest, "That didn't work: "+err.Error()+".")
		return
	}
	a.showHomes(w, code)
}

func (a *admin) uninvite(w http.ResponseWriter, r *http.Request) {
	a.back(w, r, "/homes", a.homes.invites.change(func(m map[string]time.Time) error { clear(m); return nil }))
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
	a.back(w, r, "/homes", a.homes.remove(id))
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

// curveLine is the points of a line in a chart of 720 by 120, over 10 seconds.
func curveLine(points []float64, top float64) string {
	var b strings.Builder
	for i, v := range points {
		x := min(float64(i)*0.5/10, 1) * chartWidth
		fmt.Fprintf(&b, "%.1f,%.1f ", x, chartHeight*(1-v/max(top, 1e-9)))
	}
	return strings.TrimSpace(b.String())
}

// browserName is a guess for reading at a glance; the record has the whole text.
func browserName(agent string) string {
	first := func(pairs ...string) string {
		for i := 0; i < len(pairs); i += 2 {
			if strings.Contains(agent, pairs[i]) {
				return pairs[i+1]
			}
		}
		return ""
	}
	name := first("Edg", "Edge", "OPR/", "Opera", "SamsungBrowser", "Samsung", "Firefox/", "Firefox", "FxiOS", "Firefox", "Chrome/", "Chrome", "CriOS", "Chrome", "Safari/", "Safari")
	system := first("iPhone", "iPhone", "iPad", "iPad", "Android", "Android", "Windows", "Windows", "CrOS", "ChromeOS", "Mac OS", "Mac", "Linux", "Linux")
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
