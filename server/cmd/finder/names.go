package main

import (
	"fmt"
	"math"
	"slices"
	"time"
)

// These are asked at the usual name service and at a public one, to compare their speed.
// Everyone looks them up, so both have them at hand, as they do for most of what people
// visit. No other names are sent to the public services.
var wellKnown = [3]string{"www.google.com.", "www.wikipedia.org.", "www.apple.com."}

var publicNames = [len(publicServices)]string{"Cloudflare", "Google", "Quad9"}

const (
	compareEvery = 5 * time.Minute
	slowerBy     = 30 // ms that can be felt
	adviceAfter  = 24 // hours compared
)

// nameTimer is a prober that can time lookups. `service` is 0 for the usual one, or
// one more than the number of a public one.
type nameTimer interface {
	name(service int, name string) (time.Duration, bool)
}

var _ nameTimer = realProber{}

// nameTimes is for one service: lookups asked and failed, and the typical and the slow
// time (one in ten takes longer) in ms.
type nameTimes [4]float64

func (n nameTimes) answered() float64 { return n[0] - n[1] }

// nameHour sums up an hour of comparing. web/finder.ts reads it too.
type nameHour struct {
	// Skipped counts the times nothing was asked, because of a VPN.
	Skipped  int                                `json:"skipped,omitempty"`
	Services [1 + len(publicServices)]nameTimes `json:"services"`
}

func joinNames(a, b nameHour) nameHour {
	a.Skipped += b.Skipped
	for i := range a.Services {
		x, y := &a.Services[i], b.Services[i]
		n, m := x.answered(), y.answered()
		for j := 2; j < 4 && n+m > 0; j++ {
			x[j] = (x[j]*n + y[j]*m) / (n + m)
		}
		x[0] += y[0]
		x[1] += y[1]
	}
	return a
}

// naming compares the name services, beside everything else: nothing here can start or
// end an outage.
type naming struct {
	next    time.Time
	turn    int
	vpn     bool
	answers chan []nameAnswer // of the lookups under way
	skipped int
	asked   [1 + len(publicServices)]int
	times   [1 + len(publicServices)][]float64
}

type nameAnswer struct {
	service int
	rtt     time.Duration
	ok      bool
}

// compareNames is called while the internet works.
func (w *watcher) compareNames(now time.Time, vpn bool) {
	p, ok := w.p.(nameTimer)
	if !ok {
		return
	}
	n := &w.names
	if n.vpn != vpn {
		n.answers, n.vpn = nil, vpn // these went half one way, half the other
	}
	select {
	case got := <-n.answers:
		n.answers = nil
		for _, a := range got {
			n.asked[a.service]++
			if a.ok {
				n.times[a.service] = append(n.times[a.service], millis(a.rtt))
			}
		}
	default:
	}
	// While lookups fail there is no speed to compare.
	if n.answers != nil || now.Before(n.next) || !w.slow[0].failed.IsZero() {
		return
	}
	n.next = now.Add(compareEvery)
	if vpn {
		n.skipped++
		return
	}
	public := 1 + n.turn%len(publicServices)
	n.turn++
	answers := make(chan []nameAnswer, 1)
	n.answers = answers
	go func() {
		var got []nameAnswer
		for i, name := range wellKnown {
			both := []int{0, public}
			if i%2 == 1 { // the first may have to wake up the Wi-Fi
				slices.Reverse(both)
			}
			for _, service := range both {
				rtt, ok := p.name(service, name)
				got = append(got, nameAnswer{service, rtt, ok})
			}
		}
		answers <- got
	}()
}

// forget drops lookups under way, which an outage or another network has spoiled.
func (n *naming) forget() { n.answers = nil }

func (n *naming) summary() (h nameHour) {
	h.Skipped = n.skipped
	for i, v := range n.times {
		h.Services[i] = nameTimes{float64(n.asked[i]), float64(n.asked[i] - len(v)), median(v), slowest(v)}
	}
	return h
}

func (n *naming) endHour() {
	*n = naming{next: n.next, turn: n.turn, vpn: n.vpn, answers: n.answers}
}

// slowest is what one in ten takes longer than.
func slowest(v []float64) float64 {
	if len(v) == 0 {
		return 0
	}
	return slices.Sorted(slices.Values(v))[len(v)*9/10]
}

// askElsewhere finds out if a public service still answers while the usual one doesn't.
func (w *watcher) askElsewhere(o *open) {
	p, ok := w.p.(nameTimer)
	if !ok || w.names.vpn {
		return
	}
	found := make(chan bool, 1)
	o.elsewhere = found
	go func() {
		each := make(chan bool, len(publicServices))
		for i := range publicServices {
			go func() {
				_, ok := p.name(1+i, wellKnown[0])
				each <- ok
			}()
		}
		for range publicServices {
			if <-each {
				found <- true
				return
			}
		}
		found <- false
	}()
}

// heard is "yes" or "no" once it is known if a public service still answered.
func (o *open) heard() string {
	select {
	case ok := <-o.elsewhere:
		o.helped = "no"
		if ok {
			o.helped = "yes"
		}
	default:
	}
	return o.helped
}

const (
	namesVPN     = "The speed of name lookups can't be compared: this computer used a VPN, which often has a name service of its own."
	namesFaster  = " A faster one can make pages start sooner. You can change it in the router's settings."
	namesCaution = "Changing the name service isn't free: ad blockers, parental controls and company networks often work through the usual one."
)

// namesText compares the name services in words. web/finder.ts says the same;
// testdata/naming.json checks both.
func namesText(hours []hour, outages []outage) []string {
	var out []string
	speed, advice := speedText(hours)
	if speed != "" {
		out = append(out, speed)
	}
	known, helped := 0, 0
	for _, o := range outages {
		if o.Fault == lookups && o.Elsewhere != "" {
			known++
			if o.Elsewhere == "yes" {
				helped++
			}
		}
	}
	switch {
	case helped > 0:
		out = append(out, fmt.Sprintf("When name lookups failed, a public service still answered in %d of %d %s. Changing the name service in the router's settings would have helped then.", helped, known, plural(known, "case")))
		advice = true
	case known > 0:
		out = append(out, "When name lookups failed, the public services didn't answer either, so changing the name service wouldn't have helped.")
	}
	if advice {
		out = append(out, namesCaution)
	}
	return out
}

func plural(n int, what string) string {
	if n == 1 {
		return what
	}
	return what + "s"
}

// speedText also says if it advises a change.
func speedText(hours []hour) (text string, advice bool) {
	const services = 1 + len(publicServices)
	var sum nameHour
	var typical, slow [services][]float64
	for _, h := range hours {
		sum = joinNames(sum, h.Names)
		for i, s := range h.Names.Services {
			if s.answered() > 0 {
				typical[i], slow[i] = append(typical[i], s[2]), append(slow[i], s[3])
			}
		}
	}
	usual := sum.Services[0]
	if float64(sum.Skipped*len(wellKnown)) > usual[0] {
		return namesVPN, false
	}
	if usual.answered() <= 0 {
		return "", false // if it is dead, that is an outage
	}
	best, unasked := 0, false
	for i := 1; i < services; i++ {
		s := sum.Services[i]
		unasked = unasked || s[0] == 0
		if s[0] > 0 && s.answered() >= s[1] && (best == 0 || median(typical[i]) < median(typical[best])) {
			best = i
		}
	}
	start := fmt.Sprintf("Looking up website names usually takes %s ms at your usual service", briefly(median(typical[0])))
	if best == 0 {
		if unasked {
			return "", false // too early to say that they are all blocked
		}
		return start + ". That can't be compared: the public services don't answer name lookups here, perhaps because they are blocked.", false
	}
	name := publicNames[best-1]
	text = fmt.Sprintf("%s and %s ms at %s. One in ten takes longer than %s ms at your usual service and %s ms at %s.",
		start, briefly(median(typical[best])), name, briefly(median(slow[0])), briefly(median(slow[best])), name)
	compared, slower := 0, 0
	for _, h := range hours {
		if a, b := h.Names.Services[0], h.Names.Services[best]; a.answered() > 0 && b.answered() > 0 {
			compared++
			if a[2]-b[2] >= slowerBy {
				slower++
			}
		}
	}
	if compared >= adviceAfter && slower*2 > compared {
		return text + namesFaster, true
	}
	return text, false
}

// briefly rounds as the page does.
func briefly(n float64) string {
	if n < 10 {
		return fmt.Sprintf("%.1f", math.Floor(n*10+0.5)/10)
	}
	return fmt.Sprintf("%.0f", math.Floor(n+0.5))
}
