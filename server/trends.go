package main

import (
	"cmp"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Trends sum up the test log by hour, weekday, browser and network.

const (
	fewTests    = 5   // groups with fewer say nothing
	slower      = 0.8 // of the usual download: what is worth a sentence
	maxNetworks = 15
	maxBrowsers = 12
)

type group struct {
	Name           string
	down, up, ping []float64
	crowded        int
	// For the page.
	Count          int
	Down, Up, Ping any
	Width          float64 // of the bar, percent
	Few            bool
	Crowded        int // percent
	Link           string
}

func (g *group) add(r record) {
	g.Count++
	g.down, g.up, g.ping = append(g.down, *r.Result.Download), append(g.up, *r.Result.Upload), append(g.ping, r.Result.Ping.Median)
	if r.Crowded {
		g.crowded++
	}
}

type table struct {
	Title, First, Says string
	Groups             []*group
	Left               int // groups that didn't fit
}

// finish works out what a table shows, and says which group stands out.
func (t *table) finish(usual float64, says func(name string, percent int) string) {
	most := 0.0
	var slowest *group
	for _, g := range t.Groups {
		if g.Count == 0 {
			continue
		}
		g.Down, g.Up, g.Ping = median(g.down), median(g.up), median(g.ping)
		g.Crowded = int(math.Round(100 * float64(g.crowded) / float64(g.Count)))
		if g.Few = g.Count < fewTests; g.Few {
			continue
		}
		d := g.Down.(float64)
		most = max(most, d)
		if slowest == nil || d < slowest.Down.(float64) {
			slowest = g
		}
	}
	for _, g := range t.Groups {
		if g.Count >= fewTests && most > 0 {
			g.Width = 100 * g.Down.(float64) / most
		}
	}
	if says != nil && slowest != nil && usual > 0 && slowest.Down.(float64) <= slower*usual {
		t.Says = says(slowest.Name, int(math.Round(100*(1-slowest.Down.(float64)/usual))))
	}
}

// networkOf puts one home's or provider's neighbours together.
func networkOf(address string) string {
	p := readNetwork(address)
	if !p.IsValid() {
		return address
	}
	bits := 24
	if p.Addr().Is6() {
		bits = 48
	}
	if p.Bits() <= bits {
		return p.String()
	}
	return netip.PrefixFrom(p.Addr(), bits).Masked().String()
}

// readZone understands 5.5, 5,5 and 5:30.
func readZone(s string) (hours float64, err error) {
	if s = strings.TrimSpace(s); s == "" {
		return 0, nil
	}
	whole, rest, clock := strings.Cut(s, ":")
	hours, err = decimal(whole)
	if clock && err == nil {
		m, bad := strconv.ParseUint(rest, 10, 8)
		if bad != nil || len(rest) != 2 || m > 59 || hours != math.Trunc(hours) {
			err = errors.New("not a time")
		}
		hours += math.Copysign(float64(m)/60, hours) // -0:30 is behind too
	}
	if err != nil || !(hours >= -12 && hours <= 14) {
		return 0, errors.New("the time difference must be from -12 to 14 hours")
	}
	return hours, nil
}

// readTimeZone takes a name such as America/New_York. Go's own list of them is built in: see main.go.
func readTimeZone(name string) (*time.Location, error) {
	if name = strings.TrimSpace(name); name == "" {
		return nil, nil
	}
	zone, err := time.LoadLocation(name)
	if err != nil || name == "Local" { // which in Docker is UTC, whatever the computer's own is
		return nil, fmt.Errorf("%q isn't the name of a time zone, such as America/New_York", name)
	}
	return zone, nil
}

func (a *admin) trends(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	for _, k := range []string{"kind", "end", "browser", "slower"} {
		q.Del(k) // the list's; this page couldn't show that they are on
	}
	if q.Get("from") == "" { // a month, not the list's week
		to, err := time.Parse(time.DateOnly, q.Get("to"))
		if err != nil {
			to = time.Now().UTC()
		}
		q.Set("from", to.AddDate(0, 0, -29).Format(time.DateOnly))
	}
	f, err := readFilter(q, time.Now())
	zone, bad := readZone(q.Get("zone"))
	if err = cmp.Or(err, bad); err != nil {
		a.problem(w, http.StatusBadRequest, "That doesn't work: "+err.Error()+".")
		return
	}
	f = a.byName(f)
	done, ok := a.turn(w, r)
	if !ok {
		return
	}
	defer done()

	hours := table{Title: "By hour", First: "Hour"}
	for h := range 24 {
		hours.Groups = append(hours.Groups, &group{Name: fmt.Sprintf("%02d:00", h)})
	}
	days := table{Title: "By weekday", First: "Day"}
	for d := range 7 {
		days.Groups = append(days.Groups, &group{Name: time.Weekday((d + 1) % 7).String()})
	}
	browsers, networks := map[string]*group{}, map[string]*group{}
	into := func(m map[string]*group, name string) *group {
		if m[name] == nil {
			m[name] = &group{Name: name}
		}
		return m[name]
	}
	namer := a.names.namer()
	all, doubtful := &group{}, 0
	where, local := time.FixedZone("", int(math.Round(zone*3600))), ""
	if a.zone != nil && strings.TrimSpace(q.Get("zone")) == "" {
		where, local = a.zone, a.zone.String() // knows when the clocks change
	}
	kept, err := a.log.between(f.From, f.To)
	if err != nil {
		a.problem(w, http.StatusInternalServerError, "The log couldn't be read: "+err.Error())
		return
	}
	for _, day := range kept {
		if err := a.read(r, day, func(x record) bool {
			if !f.match(x) || x.Result == nil {
				return true
			}
			if x.Doubtful() {
				doubtful++
				return true
			}
			at := x.Start.In(where)
			all.add(x)
			hours.Groups[at.Hour()].add(x)
			days.Groups[(int(at.Weekday())+6)%7].add(x)
			into(browsers, browserName(x.Agent)).add(x)
			if x.Address != "" {
				name, network := namer(x.Address), networkOf(x.Address)
				g := into(networks, cmp.Or(name, network))
				g.Link = cmp.Or(name, network)
				g.add(x)
			}
			return true
		}); err != nil {
			a.problem(w, http.StatusInternalServerError, "The log couldn't be read: "+err.Error())
			return
		}
	}
	done()
	usual := 0.0
	if all.Count > 0 {
		usual = median(all.down).(float64)
	}
	hours.finish(usual, func(name string, p int) string {
		return fmt.Sprintf("Tests that start between %s and %s:59 are the slowest: %d%% below the usual download.", name, name[:2], p)
	})
	days.finish(usual, func(name string, p int) string {
		return fmt.Sprintf("%s is the slowest day: %d%% below the usual download.", name, p)
	})
	tables := []table{hours, days}
	for _, x := range []struct {
		title, first string
		groups       map[string]*group
		most         int
	}{{"By browser", "Browser", browsers, maxBrowsers}, {"By network", "Network", networks, maxNetworks}} {
		if len(x.groups) == 0 {
			continue
		}
		t := table{Title: x.title, First: x.first}
		for _, g := range x.groups {
			t.Groups = append(t.Groups, g)
		}
		slices.SortFunc(t.Groups, func(a, b *group) int { return cmp.Or(b.Count-a.Count, cmp.Compare(a.Name, b.Name)) })
		if t.Left = max(0, len(t.Groups)-x.most); t.Left > 0 {
			t.Groups = t.Groups[:x.most]
		}
		t.finish(usual, nil)
		tables = append(tables, t)
	}
	v := map[string]any{"F": f, "Hint": a.hint(f), "Zone": q.Get("zone"), "TimeZone": a.zone, "Local": local, "Spans": a.spans("/trends", url.Values{"address": {f.Address}, "zone": {q.Get("zone")}}, f, time.Now()), "Count": all.Count, "Doubtful": doubtful, "Down": median(all.down), "Up": median(all.up), "Ping": median(all.ping)}
	if all.Count > 0 {
		v["Tables"] = tables
	}
	a.show(w, http.StatusOK, "trends", v)
}
