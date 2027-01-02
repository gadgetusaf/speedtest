package main

import (
	"bufio"
	"bytes"
	"encoding/csv"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// A phone that was locked when the hour ended comes back to a room that was swept meanwhile.
func TestAHelpedPageLearnsLaterThatTheHourIsOver(t *testing.T) {
	v, made := newHelpers(), time.Now()
	join := func(side int, secret string, after time.Duration) int {
		_, why := v.join("r", "a", side, secret, newHelpLine(nil), made.Add(after))
		return why
	}
	join(helperSide, helpSecretA, 0)
	join(helpedSide, helpSecretB, 59*time.Minute)
	v.sweep(made.Add(helpLife))
	if v.rooms["r"] == nil || v.rooms["r"].client != "" {
		t.Errorf("after the hour: %+v; the room should stay, without an address", v.rooms["r"])
	}
	// Its own hour began when it agreed.
	for _, after := range []time.Duration{helpLife, 65 * time.Minute, 118 * time.Minute} {
		v.sweep(made.Add(after))
		if why := join(helpedSide, helpSecretB, after); why != helpExpired {
			t.Errorf("after %v: %d, want %d", after, why, helpExpired)
		}
	}
	if v.sweep(made.Add(2 * helpLife)); len(v.rooms) != 0 {
		t.Error("the room is never forgotten")
	}
}

// Rooms whose hour is over are only kept to say so, and take nobody's place.
func TestOldHelpRoomsTakeNoPlace(t *testing.T) {
	v, now := newHelpers(), time.Now()
	for i := range maxHelpRooms {
		v.rooms[fmt.Sprint("old", i)] = &helpRoom{made: now.Add(-helpLife)}
	}
	if _, why := v.join("new", "a", helperSide, helpSecretA, newHelpLine(nil), now); why != 0 {
		t.Errorf("refused with %d", why)
	}
}

// Coming back from another address moves a room to that one's share. Two addresses could
// take every place that way, each time with an empty share again.
func TestRoomsThatMoveCountForTheirNewAddress(t *testing.T) {
	now := time.Now()
	const first, second = "203.0.113.7", "2001:db8:1:1::/64"
	wide := func(i int) string { return fmt.Sprintf("2001:db8:1:%x::/64", 16+i) }

	t.Run("help", func(t *testing.T) {
		v := newHelpers()
		join := func(name, client string) int {
			_, why := v.join(name, client, helperSide, helpSecretA, newHelpLine(nil), now)
			return why
		}
		for i := range maxHelpsEach {
			name := fmt.Sprint("a", i)
			if join(name, first) != 0 || join(name, second) != 0 { // a change of network
				t.Fatalf("room %d couldn't move", i)
			}
		}
		join("more", first)
		before := v.rooms["more"].seats[helperSide].line
		if why := join("more", second); why != helpBusy {
			t.Errorf("one more than its share: %d", why)
		}
		if before.ended() || v.rooms["more"].client != first {
			t.Error("the refusal ended the connection that works")
		}
		if why := join("a0", second); why != 0 { // it has this one already
			t.Errorf("one of its own: %d", why)
		}
		if why := join("more", first); why != 0 {
			t.Errorf("back at its old address: %d", why)
		}
		for i := maxHelpsEach; i < wideTimes*maxHelpsEach; i++ {
			if why := join(fmt.Sprint("b", i), wide(i)); why != 0 {
				t.Fatalf("room %d of the /48: %d", i, why)
			}
		}
		if why := join("more", wide(99)); why != helpBusy {
			t.Errorf("one more than the /48's share: %d", why)
		}
		if why := join("more", "2001:db8:2:1::/64"); why != 0 {
			t.Errorf("someone else's address: %d", why)
		}
	})

	t.Run("moves", func(t *testing.T) {
		v := newMovers()
		enter := func(name, client string) int {
			_, status, _ := v.enter(name, client, now)
			return status
		}
		for i := range maxMovesEach {
			name := fmt.Sprint("a", i)
			if enter(name, first) != 0 || enter(name, second) != 0 {
				t.Fatalf("room %d couldn't move", i)
			}
		}
		enter("more", first)
		if got := enter("more", second); got != http.StatusTooManyRequests || v.rooms["more"].client != first {
			t.Errorf("one more than its share: %d", got)
		}
		if got := enter("a0", second); got != 0 {
			t.Errorf("one of its own: %d", got)
		}
		for i := maxMovesEach; i < wideTimes*maxMovesEach; i++ {
			if got := enter(fmt.Sprint("b", i), wide(i)); got != 0 {
				t.Fatalf("room %d of the /48: %d", i, got)
			}
		}
		if got := enter("more", wide(99)); got != http.StatusTooManyRequests {
			t.Errorf("one more than the /48's share: %d", got)
		}
		if got := enter("more", "2001:db8:2:1::/64"); got != 0 {
			t.Errorf("someone else's address: %d", got)
		}
	})
}

// The browser's goodbye may come while the server waits for its next message, not only after.
func TestHelpHangsUpAtOnceOnAnyGoodbye(t *testing.T) {
	goodbye := func(mask byte) []byte { return []byte{0x80 | opClose, 0x82, 1, mask, 3, 4, 0x0f ^ 1, 0xa6 ^ mask} }
	hungUp := func(t *testing.T, p helpPage) {
		t.Helper()
		start := time.Now()
		for {
			if _, err := p.r.ReadByte(); err == io.EOF {
				break
			} else if err != nil {
				t.Errorf("cut off: %v", err)
				break
			}
		}
		if took := time.Since(start); took > 500*time.Millisecond {
			t.Errorf("after %v", took)
		}
	}
	// What is left unread passes for a frame only with some masks, which browsers pick at random.
	for _, mask := range []byte{0x02, 0xfe} {
		t.Run(fmt.Sprintf("the answer to ours, mask %x", mask), func(t *testing.T) {
			helper, helped := serve(t, Config{}, nil).pair()
			helper.text("bye")
			helped.wants("close:4006")
			helped.conn.Write(goodbye(mask))
			hungUp(t, helped)
		})
		t.Run(fmt.Sprintf("its own, mask %x", mask), func(t *testing.T) {
			_, helped := serve(t, Config{}, nil).pair()
			helped.conn.Write(goodbye(mask))
			hungUp(t, helped)
		})
	}
}

// A message that is on its way when the line ends is read whole, or the rest of it would pass for
// the start of the browser's goodbye.
func TestHelpFindsTheGoodbyeBehindALateMessage(t *testing.T) {
	l := newHelpLine(nil)
	l.end(helpLeft)
	in := bufio.NewReader(bytes.NewReader(append(helpFrame(0x80|opText, "tick"), helpFrame(0x80|opClose, "\x0f\xa6")...)))
	if op, _ := l.next(in, newAllowance(time.Now())); op != 0 || l.goodbye {
		t.Errorf("took the message for %x", op)
	}
	if h, ok := readHead(in); !ok || h.op != opClose {
		t.Errorf("next comes %+v", h)
	}
}

// A computer that slept has a clock on the wall that went on, and Go's other one, which didn't.
func TestPushTokensEndWhileTheComputerSleeps(t *testing.T) {
	s := newHomeSite(t, 1)
	began := time.Now()
	token := func(now time.Time) string {
		text, err := s.h.push.token("https://push.example", now)
		if err != nil {
			t.Fatal(err)
		}
		return text
	}
	first := token(began)
	if token(began.Add(5*time.Hour)) != first {
		t.Error("made a new one too soon")
	}
	// As after 13 hours of sleep: this clock's other reading still says that no time went by.
	if kept := s.h.push.tokens["https://push.example"].made; kept != kept.Round(0) {
		t.Error("the time it was made isn't the wall's, so sleep doesn't count")
	}
	if token(began.Round(0).Add(13*time.Hour)) == first {
		t.Error("sent one that is over")
	}
}

// What a push service answers can come after the device has turned the messages off.
func TestTurningMessagesOffWhileOneIsSent(t *testing.T) {
	for name, other := range map[string]int{"the other got it": http.StatusCreated, "the other waits": http.StatusServiceUnavailable} {
		t.Run(name, func(t *testing.T) {
			s := newHomeSite(t, 1)
			f := s.paired()
			f.messages(aPhone, true)
			f.messages(aLaptop, true)
			s.steady(f)
			off := false
			s.answer = func(e string) (int, error) {
				if e != aPhone {
					return other, nil
				}
				if !off {
					off = true
					if status := f.messages(aPhone, false); status != http.StatusNoContent {
						t.Errorf("turning it off: %d", status)
					}
				}
				return http.StatusServiceUnavailable, nil
			}
			s.pass(silentAfter + homeTick)
			if !off {
				t.Fatal("nothing was sent")
			}
			b, _ := os.ReadFile(s.h.path(f.id))
			if strings.Contains(string(b), aPhone) {
				t.Errorf("its address is stored again: %s", b)
			}
			if waits := strings.Contains(string(b), `"waiting"`); waits != (other != http.StatusCreated) {
				t.Errorf("the file says that someone waits: %v", waits)
			}
		})
	}
}

// Nearly every browser calls itself Safari somewhere in its whole text, and phones call themselves computers.
func TestSearchForABrowserByItsShownName(t *testing.T) {
	var rs []record
	for id, agent := range map[string]string{
		"safari":  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15",
		"iphone":  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1",
		"chrome":  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
		"edge":    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0",
		"android": "Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36",
		"bot":     "curl/8.9",
	} {
		r := measured(at(today(0), id, "203.0.113.1"), 50)
		r.Agent = agent
		rs = append(rs, r)
	}
	o := newOwner(t, rs...)
	for typed, want := range map[string]string{
		"Safari": "safari iphone", " safari ": "safari iphone", "Chrome": "chrome android", "mac": "safari", "LINUX": "chrome", "other": "bot", "Windows": "edge", "Safari, iPhone": "iphone", "chrome, android": "android",
		// Anything else is still looked for in the whole text.
		"Chrome/14": "chrome edge android", "x86_64": "chrome", "curl": "bot", "saf": "safari iphone chrome edge android",
	} {
		body := o.ask("GET", "/tests?browser="+url.QueryEscape(typed), "").Body.String()
		saved := o.ask("GET", "/tests.jsonl?browser="+url.QueryEscape(typed), "").Body.String()
		for _, r := range rs {
			wanted := strings.Contains(" "+want+" ", " "+r.ID+" ")
			if strings.Contains(body, `"/tests/`+r.ID+`"`) != wanted || strings.Contains(saved, `"id":"`+r.ID+`"`) != wanted {
				t.Errorf("%q: %s should be found: %v", typed, r.ID, wanted)
			}
		}
	}
	// Each name that is shown finds its own.
	for _, r := range rs {
		for _, word := range strings.Split(browserName(r.Agent), ", ") {
			if !shownName(word) {
				t.Errorf("%q is shown, but isn't known as a name", word)
			}
		}
	}
}

func TestExportsHaveNamesAndNotes(t *testing.T) {
	o := newOwner(t, measured(at(today(0), "one", "203.0.113.7"), 40), at(today(0), "two", "198.51.100.1"))
	o.n.setName("203.0.113.0/24", "Büro")
	o.n.setNote(at(today(0), "one"), "my note")
	lines := strings.Split(strings.TrimSpace(o.ask("GET", "/tests.jsonl", "").Body.String()), "\n")
	if len(lines) != 2 || !strings.Contains(lines[0], `"id":"one"`) || !strings.Contains(lines[0], `"result":{`) || !strings.Contains(lines[0], `"name":"Büro","note":"my note"`) {
		t.Errorf("the lines: %q", lines)
	}
	if strings.Contains(lines[1], `"name"`) || strings.Contains(lines[1], `"note"`) {
		t.Errorf("one without either: %s", lines[1])
	}
	if strings.Contains(o.l.raw(t), "Büro") {
		t.Error("the name is in the log itself")
	}
	table := o.ask("GET", "/tests.csv", "").Body.String()
	if !strings.HasPrefix(table, "\uFEFFid,kind,") || strings.Count(table, "\uFEFF") != 1 || !strings.Contains(table, "Büro") {
		t.Errorf("Excel would garble its accents: %.40q", table)
	}
}

// A spreadsheet that starts a new cell at the semicolon drops the quotes in front of the sign.
func TestNoFormulaBehindAQuote(t *testing.T) {
	formula := regexp.MustCompile(`[;,\t]"*[=+@-]`)
	for _, sign := range []string{"=", "+", "-", "@"} {
		for _, quotes := range []string{"", `"`, `""`} {
			var b strings.Builder
			c := csv.NewWriter(&b)
			c.Write([]string{"id", cell("Mozilla/5.0;" + quotes + sign + "1+1;x"), "40"})
			if c.Flush(); formula.MatchString(b.String()) {
				t.Errorf("a spreadsheet would run %s", &b)
			}
		}
	}
	if got := cell(`x;"=1+1;y`); got != `x;"'=1+1;y` {
		t.Error(got)
	}
}

func TestANoteThatIsCutOffDeletesNothing(t *testing.T) {
	o := newOwner(t, at(today(0), "one", "203.0.113.7"))
	o.n.setNote(at(today(0), "one"), "precious")
	send := func(body io.Reader) int {
		r := httptest.NewRequest("POST", "/tests/one/note", body)
		r.SetBasicAuth("me", testPassword)
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		w := httptest.NewRecorder()
		o.h.ServeHTTP(w, r)
		return w.Code
	}
	for name, body := range map[string]io.Reader{
		"cut off":  io.MultiReader(strings.NewReader("note=new+te"), brokenReader{}),
		"no note":  strings.NewReader("other=x"),
		"too long": strings.NewReader("note=" + strings.Repeat("x", 9<<10)),
	} {
		if code := send(body); code != http.StatusBadRequest || o.n.note("one") != "precious" {
			t.Errorf("%s: %d, and the note is %q", name, code, o.n.note("one"))
		}
	}
	if code := send(strings.NewReader("note=")); code != http.StatusSeeOther || o.n.note("one") != "" {
		t.Errorf("emptied on purpose: %d %q", code, o.n.note("one"))
	}
}

type brokenReader struct{}

func (brokenReader) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

// One person can have all 65,536 networks of an IPv6 /48.
func TestOneWideNetworkHasOneShareOfTheLog(t *testing.T) {
	l := newLog(t, "full")
	now := time.Now()
	monitor := func(key string) {
		l.monitorClosed(l.monitorOpened(visitor{key: key, address: "x"}, now.Add(-time.Minute)), now)
	}
	for i := range maxMonitorLogs {
		monitor(fmt.Sprintf("2001:db8:1:%x::/64", i/maxMonitorsBy))
	}
	if l.monitorCount != maxMonitorsBy {
		t.Errorf("logged %d monitors of one /48", l.monitorCount)
	}
	for _, other := range []string{"2001:db8:2:1::/64", "203.0.113.7", "203.0.113.8", "fd00:1:2:3::/64", "fd00:1:2:4::/64"} {
		before := l.monitorCount
		if monitor(other); l.monitorCount != before+1 {
			t.Errorf("%s has no room", other)
		}
	}

	g := newRegistry(Limits{})
	g.log = newLog(t, "full")
	for _, key := range []string{"2001:db8:1:1::/64", "2001:db8:1:2::/64", "203.0.113.7"} {
		id, no := g.beginFor(visitor{key: key, address: key}, now)
		if no != nil {
			t.Fatal(no)
		}
		g.finish(id)
	}
	g.log.logged(t)
	if n := len(g.log.took); n != 2 {
		t.Errorf("the tests took %d visitors' shares, want 2", n)
	}
}

// A folder that can't be read isn't an empty log.
func TestAFolderThatCantBeListed(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can read everything")
	}
	o := newOwner(t, at(today(0), "one", "203.0.113.7"))
	o.n.setName("203.0.113.7", "Home")
	for name, mode := range map[string]os.FileMode{"its list": 0o300, "its files": 0o600} {
		t.Run(name, func(t *testing.T) {
			os.Chmod(o.l.dir, mode)
			defer os.Chmod(o.l.dir, 0o700)
			_, list := os.ReadDir(o.l.dir)
			if _, file := os.Stat(o.l.path(today(0))); list == nil && file == nil {
				t.Skip("this system doesn't keep anyone out")
			}
			for _, path := range []string{"/tests", "/tests/one", "/tests.csv", "/tests.jsonl", "/trends", "/tests/delete?address=203.0.113.7", "/tests/delete?id=one"} {
				if w := o.ask("GET", path, ""); w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "The log couldn&#39;t be read") && !strings.Contains(w.Body.String(), "The log couldn't be read") {
					t.Errorf("%s: %d", path, w.Code)
				}
			}
			for _, form := range []string{"address=203.0.113.7", "id=one"} {
				if w := o.ask("POST", "/tests/delete", form); w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "but not everything") {
					t.Errorf("deleting %s: %d", form, w.Code)
				}
			}
			if o.n.namer()("203.0.113.7") != "Home" {
				t.Error("the name went, though the records are still there")
			}
			o.l.form = "short" // what is there has more
			if day, err := o.l.olderUntil("9"); err == nil {
				t.Errorf("found out that the last day with more is %q", day)
			}
			o.l.form = "full"
		})
	}
	if w := o.ask("POST", "/tests/delete", "address=203.0.113.7"); w.Code != http.StatusOK || o.n.namer()("203.0.113.7") != "" || o.l.raw(t) != "" {
		t.Errorf("deleting once it can be read: %d", w.Code)
	}
}

// The policy promises that records go in time. Nothing else deletes them while the server runs.
func TestTheLogTidiesUpWhileItRuns(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l, err := openLog(t.TempDir(), 2, 1e8, "full")
		if err != nil {
			t.Fatal(err)
		}
		defer l.close(time.Second)
		add := func(id string) (file string) {
			l.add(record{Kind: kindTest, Start: time.Now(), Address: id, who: "someone"})
			synctest.Wait()
			file = l.path(time.Now().UTC().Format(time.DateOnly))
			if _, err := os.Stat(file); err != nil {
				t.Fatalf("not written: %v", err)
			}
			return file
		}
		held := func() (refusals int, shares bool) {
			l.files.Lock()
			defer l.files.Unlock()
			return len(l.counting(func(record) bool { return true })), l.took != nil
		}
		first := add("203.0.113.1")
		l.addRefused(visitor{key: "203.0.113.2", address: "203.0.113.2"}, "busy", time.Now())
		time.Sleep(62 * time.Minute)
		synctest.Wait()
		if b, _ := os.ReadFile(first); !strings.Contains(string(b), "203.0.113.2") {
			t.Error("a refusal isn't written once its hour is over")
		}
		if n, shares := held(); n != 0 || !shares {
			t.Errorf("%d refusals are still counted, and today's shares are known: %v", n, shares)
		}
		time.Sleep(25 * time.Hour)
		synctest.Wait()
		if _, shares := held(); shares {
			t.Error("still knows who took how much yesterday")
		}
		if _, err := os.Stat(first); err != nil {
			t.Error("deleted too soon")
		}
		time.Sleep(3 * 24 * time.Hour)
		last := add("203.0.113.3")
		if _, err := os.Stat(first); err == nil {
			t.Error("the first day is still there")
		}
		time.Sleep(2 * time.Minute)
		if _, err := os.Stat(last); err != nil {
			t.Error("the last day is gone")
		}
	})
}

func TestTrendsSayWhereTheirDaysBegin(t *testing.T) {
	zone, err := readTimeZone("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	o := newOwner(t, measured(at(today(0), "one", "203.0.113.7"), 40))
	page := func(c Config, query string) string {
		c.Log, c.Names = o.l, o.n
		p := owner{t: t, h: newAdmin(c, testPassword).handler()}
		return p.ask("GET", "/trends"+query, "").Body.String()
	}
	const note = "The days chosen above begin at midnight UTC."
	for name, body := range map[string]string{"a time zone": page(Config{Zone: zone}, ""), "a typed difference": page(Config{}, "?zone=-5")} {
		if !strings.Contains(body, note) || !strings.Contains(body, "<label>From (UTC) <input") || !strings.Contains(body, "<label>To (UTC) <input") {
			t.Errorf("with %s, nothing says so", name)
		}
	}
	if strings.Contains(page(Config{}, ""), note) {
		t.Error("says so where the hours are in UTC as well")
	}
}
