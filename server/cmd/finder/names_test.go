package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// namesNet is a home connection whose name services can be timed too.
type namesNet struct {
	fakeNet
	usual, others time.Duration
	blocked       bool
	mu            sync.Mutex
	asked         []string // "2 www.google.com. 5m0s"
}

func (f *namesNet) name(service int, name string) (time.Duration, bool) {
	f.mu.Lock()
	f.asked = append(f.asked, fmt.Sprintf("%d %s %s", service, name, time.Since(f.start).Round(time.Minute)))
	f.mu.Unlock()
	if f.cut("home", "line", "beyond", "unplugged") || service == 0 && f.cut("dns") || service > 0 && f.blocked {
		time.Sleep(slowWait)
		return slowWait, false
	}
	took := f.usual
	if service > 0 {
		took = f.others + time.Duration(service)*time.Millisecond
	}
	time.Sleep(took)
	return took, true
}

func namesWatch(t *testing.T, p prober, start *time.Time, length time.Duration) (n notes) {
	synctest.Test(t, func(t *testing.T) {
		*start = time.Now()
		ctx, cancel := context.WithTimeout(t.Context(), length)
		defer cancel()
		newWatcher(p, &n, true).run(ctx)
		time.Sleep(time.Minute)
	})
	return n
}

func TestNamesInWords(t *testing.T) {
	b, err := os.ReadFile("testdata/naming.json")
	if err != nil {
		t.Fatal(err)
	}
	var all struct {
		Cases []struct {
			Name  string
			Hours []struct {
				Count int
				Names nameHour
			}
			Lookups, Want []string
		}
	}
	if err := json.Unmarshal(b, &all); err != nil || len(all.Cases) < 10 {
		t.Fatal(err, len(all.Cases))
	}
	for _, c := range all.Cases {
		var hours []hour
		for _, h := range c.Hours {
			for range h.Count {
				hours = append(hours, hour{At: ms(1+len(hours)) * 3_600_000, Rounds: 1800, Names: h.Names})
			}
		}
		outages := []outage{{Fault: siteDown, Elsewhere: "yes"}} // of no interest
		for _, e := range c.Lookups {
			outages = append(outages, outage{Fault: lookups, Elsewhere: e})
		}
		if got := namesText(hours, outages); !slices.Equal(got, c.Want) {
			t.Errorf("%s:\n%s\nwant\n%s", c.Name, strings.Join(got, "\n"), strings.Join(c.Want, "\n"))
		}
	}
}

func TestNamesAskedOnlyTheFixedOnesInTurn(t *testing.T) {
	f := &namesNet{usual: 48 * time.Millisecond, others: 10 * time.Millisecond}
	n := namesWatch(t, f, &f.start, 59*time.Minute)
	if len(f.asked) != 12*6 {
		t.Fatalf("asked %d times in an hour: %v", len(f.asked), f.asked)
	}
	for i, got := range f.asked {
		batch, nth := i/6, i%6
		service := 0
		if nth == 1 || nth == 2 || nth == 5 { // usual, public; public, usual; usual, public
			service = 1 + batch%3
		}
		if want := fmt.Sprintf("%d %s %s", service, wellKnown[nth/2], (time.Duration(batch) * 5 * time.Minute).Round(time.Minute)); got != want {
			t.Fatalf("%d: %s, want %s", i, got, want)
		}
	}
	var sum hour
	for _, h := range n.hours {
		sum = join(sum, h)
	}
	want := nameHour{Services: [4]nameTimes{{36, 0, 48, 48}, {12, 0, 11, 11}, {12, 0, 12, 12}, {12, 0, 13, 13}}}
	if !reflect.DeepEqual(sum.Names, want) {
		t.Errorf("%+v, want %+v", sum.Names, want)
	}
	if len(n.outages) > 0 {
		t.Errorf("%+v", n.outages)
	}
}

func TestNamesLeaveOutagesAlone(t *testing.T) {
	cuts := []cut{
		{"dns", seconds(600), seconds(900)}, {"line", seconds(1200.3), seconds(1203.3)}, {"home", seconds(1500), seconds(1620)},
		{"site", seconds(1800), seconds(2000)}, {"dns", seconds(2100), seconds(2400)}, {"unplugged", seconds(2200), seconds(2210)},
	}
	for _, blocked := range []bool{false, true} {
		plain := &fakeNet{cuts: cuts}
		named := &namesNet{fakeNet: fakeNet{cuts: cuts}, usual: 2 * time.Second, others: 5 * time.Millisecond, blocked: blocked}
		a, b := namesWatch(t, plain, &plain.start, seconds(3500.5)), namesWatch(t, named, &named.start, seconds(3500.5))
		want := "yes"
		if blocked {
			want = "no"
		}
		if len(a.outages) < 6 {
			t.Fatalf("only %d outages", len(a.outages))
		}
		for i := range b.outages {
			if o := &b.outages[i]; o.Fault == lookups && o.Elsewhere != want || o.Fault != lookups && o.Elsewhere != "" {
				t.Errorf("blocked %t: %+v", blocked, *o)
			}
			b.outages[i].Elsewhere = ""
		}
		if !slices.Equal(a.outages, b.outages) {
			t.Errorf("blocked %t:\n%+v, want\n%+v", blocked, b.outages, a.outages)
		}
		for i := range b.hours {
			b.hours[i].Names = nameHour{}
		}
		if !reflect.DeepEqual(a.hours, b.hours) {
			t.Errorf("blocked %t: the hours differ", blocked)
		}
	}
}

func TestNamesNotTimedDuringAnOutage(t *testing.T) {
	// The line goes while the first lookups are under way, and is back before the next.
	f := &namesNet{fakeNet: fakeNet{cuts: []cut{{"line", seconds(1), seconds(200)}}}, usual: time.Second, others: time.Second}
	n := namesWatch(t, f, &f.start, 250*time.Second)
	for _, h := range n.hours {
		if h.Names != (nameHour{}) {
			t.Errorf("%+v", h.Names)
		}
	}
}

func TestNamesOnAVPN(t *testing.T) {
	f := &namesNet{fakeNet: fakeNet{vpn: true, cuts: []cut{{"dns", seconds(600), seconds(900)}}}, usual: 48 * time.Millisecond}
	n := namesWatch(t, f, &f.start, 31*time.Minute)
	if len(f.asked) > 0 {
		t.Errorf("asked %v", f.asked)
	}
	if len(n.outages) != 1 || n.outages[0].Elsewhere != "" {
		t.Errorf("%+v", n.outages)
	}
	if got := namesText(n.hours, n.outages); !slices.Equal(got, []string{namesVPN}) {
		t.Errorf("%q", got)
	}
}

func TestNamesJoinedAndKept(t *testing.T) {
	a := hour{At: at(time.Now()), Rounds: 10, Names: nameHour{Skipped: 1, Services: [4]nameTimes{{4, 1, 10, 20}, {}, {2, 2, 0, 0}, {3, 0, 5, 6}}}}
	b := hour{At: a.At, Rounds: 90, Names: nameHour{Skipped: 2, Services: [4]nameTimes{{1, 0, 50, 60}, {3, 0, 7, 9}, {2, 1, 8, 8}, {}}}}
	want := nameHour{Skipped: 3, Services: [4]nameTimes{{5, 1, 20, 30}, {3, 0, 7, 9}, {4, 3, 8, 8}, {3, 0, 5, 6}}}
	dir := t.TempDir()
	s, unlock, err := openStore(dir, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	s.hour(a)
	s.now(b)
	s.outage(outage{Start: a.At, End: a.At + 5, Fault: lookups, Elsewhere: "yes"})
	unlock()
	r, err := load(dir, time.Now())
	if err != nil || len(r.Hours) != 1 || r.Hours[0].Names != want {
		t.Errorf("%v %+v, want %+v", err, r.Hours, want)
	}
	if len(r.Outages) != 1 || r.Outages[0].Elsewhere != "yes" {
		t.Errorf("%+v", r.Outages)
	}
	// What an older page or finder reads is as it always was.
	old, _ := json.Marshal(hour{At: 5, Rounds: 1})
	if strings.Contains(string(old), "names") {
		t.Errorf("%s", old)
	}
	old, _ = json.Marshal(outage{Fault: lookups})
	if strings.Contains(string(old), "elsewhere") {
		t.Errorf("%s", old)
	}
}

func TestNamesInTheReport(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	var r results
	for i := range 30 {
		r.Hours = append(r.Hours, hour{At: at(now.Add(-time.Duration(30-i) * time.Hour)), Watched: 3_600_000, Rounds: 1800,
			Names: nameHour{Services: [4]nameTimes{{36, 0, 48, 99}, {12, 0, 11, 20}, {12, 0, 14, 22}, {12, 0, 19, 40}}}})
	}
	var b bytes.Buffer
	report(&b, r, 30, now)
	for _, want := range []string{"\nLooking up website names usually takes 48 ms at your usual service and 11 ms at Cloudflare. ", namesFaster + "\n" + namesCaution + "\n"} {
		if !strings.Contains(b.String(), want) {
			t.Errorf("no %q in\n%s", want, b.String())
		}
	}
}

func TestSlowest(t *testing.T) {
	for _, c := range []struct {
		n    int
		want float64
	}{{0, 0}, {1, 1}, {9, 9}, {10, 10}, {20, 19}} {
		var v []float64
		for i := c.n; i > 0; i-- {
			v = append(v, float64(i))
		}
		if got := slowest(v); got != c.want {
			t.Errorf("of %d: %g, want %g", c.n, got, c.want)
		}
	}
}

// A public service must be asked itself, whatever name server the computer is set to.
func TestPublicResolversAskTheirOwn(t *testing.T) {
	for i, a := range publicServices {
		ctx, cancel := context.WithCancel(t.Context())
		cancel() // nothing is sent
		_, err := publicResolvers[i].Dial(ctx, "udp", "192.0.2.1:53")
		op, ok := err.(*net.OpError)
		if !ok {
			t.Fatalf("%s: %v", a, err)
		}
		if op.Addr == nil || op.Addr.String() != netip.AddrPortFrom(a, 53).String() {
			t.Errorf("asks %s, not %s", op.Addr, a)
		}
	}
}

func TestResolves(t *testing.T) {
	for _, c := range []struct {
		name  string
		rcode byte
		want  bool
	}{{"an answer", 0, true}, {"no such name", 3, true}, {"refused", 5, false}} {
		s, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		go func() {
			b := make([]byte, 1500)
			for {
				n, from, err := s.ReadFromUDP(b)
				if err != nil {
					return
				}
				end := 12 + bytes.IndexByte(b[12:n], 0) + 5
				out := append([]byte{}, b[:end]...)
				out[2], out[3] = 0x81, 0x80|c.rcode
				copy(out[6:12], make([]byte, 6))
				if c.rcode == 0 {
					binary.BigEndian.PutUint16(out[6:], 1)
					out = append(out, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 1)
				}
				s.WriteToUDP(out, from)
			}
		}()
		r := newResolver(func(context.Context, string, string) (net.Conn, error) {
			return net.DialUDP("udp4", nil, s.LocalAddr().(*net.UDPAddr))
		})
		if got := resolves(r, wellKnown[0]); got != c.want {
			t.Errorf("%s: %t", c.name, got)
		}
	}
}
