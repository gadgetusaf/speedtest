package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

// "finder home" opens the page for tests inside the home. If a finder already runs here,
// that one opens it, so that all tests are counted together and never meet. The two talk
// through files in the results folder, which only its owner can read.
const (
	homeName    = "home.json"     // how to reach the page
	homeAskName = "home-ask.json" // a wish to open it
	homePort    = 7575
	homeOpen    = 15 * time.Minute
	homeAsk     = time.Second // how often to look for a wish
	homeReply   = 10 * time.Second
	homeRetry   = time.Minute // for a port that is taken
)

// homeNote is what home.json holds.
type homeNote struct {
	Key  string `json:"key,omitempty"`
	Port int    `json:"port,omitempty"` // 0 while it isn't open
	// Always means that it stays open, and so the key stays the same too.
	Always bool   `json:"always,omitempty"`
	Until  ms     `json:"until,omitempty"`
	Ask    string `json:"ask,omitempty"` // the wish that this answers
	Error  string `json:"error,omitempty"`
}

type homeWish struct {
	Ask string `json:"ask"`
	At  ms     `json:"at"`
}

var homeKey = regexp.MustCompile(`^[A-Z2-7]{26}$`) // as rand.Text makes them: 130 random bits

func loadHome(dir string) (n homeNote) {
	b, err := readSmall(filepath.Join(dir, homeName))
	if err != nil || json.Unmarshal(b, &n) != nil || n.Key != "" && !homeKey.MatchString(n.Key) || n.Port < 0 || n.Port > 65535 {
		return homeNote{}
	}
	return n
}

func saveHome(dir string, n homeNote) error {
	b, err := json.Marshal(n)
	if err == nil {
		err = savePrivately(dir, homeName, b)
	}
	return err
}

func listenHome(port int) (net.Listener, error) {
	ln, err := net.Listen("tcp4", fmt.Sprintf(":%d", port))
	if err != nil {
		return nil, fmt.Errorf("port %d is taken by another program, or not allowed; -port=%d would use another", port, otherPort(port))
	}
	return ln, nil
}

func otherPort(port int) int {
	if port >= 65535 {
		return port - 1
	}
	return port + 1
}

// homeKeeper opens the page in a finder that runs all the time.
type homeKeeper struct {
	dir    string
	always bool
	port   int
	site   string
	t      *tester
	say    func(format string, args ...any)
	files  func() (map[string][]byte, error)
	listen func(port int) (net.Listener, error)
	adjust func(*homeServer) // for tests
}

func (k *homeKeeper) run(ctx context.Context) {
	old := loadHome(k.dir)
	if k.always {
		os.Remove(filepath.Join(k.dir, homeAskName))
		k.stay(ctx, old)
		return
	}
	// Turning it off also makes the old link worthless.
	os.Remove(filepath.Join(k.dir, homeName))
	// A wish may be here already, from someone who asked while this was starting.
	for ask := k.wish(ctx); ask != ""; {
		ask = k.open(ctx, ask)
	}
}

// stay keeps it open.
func (k *homeKeeper) stay(ctx context.Context, old homeNote) {
	note := homeNote{Key: old.Key, Always: true}
	if !old.Always || note.Key == "" {
		note.Key = rand.Text()
	}
	files, err := k.files()
	if err != nil {
		k.say("Tests inside the home don't work: %v.", err)
		saveHome(k.dir, homeNote{Always: true, Error: err.Error()})
		return
	}
	defer func() { // the key is needed again, but it isn't open
		note.Port = 0
		saveHome(k.dir, note)
	}()
	said := ""
	for ctx.Err() == nil {
		ln, err := k.listen(k.port)
		if err == nil {
			note.Port, note.Error = k.port, ""
			if err = saveHome(k.dir, note); err != nil {
				ln.Close()
				err = fmt.Errorf("couldn't save the link: %w", err)
			}
		}
		if err != nil {
			if said != err.Error() {
				said = err.Error()
				k.say("Tests inside the home don't work yet: %v. Trying again every minute.", err)
			}
			note.Port, note.Error = 0, said
			saveHome(k.dir, note)
			rest(ctx, homeRetry)
			continue
		}
		said = ""
		k.say("Tests inside the home are open on port %d. \"finder home\" shows the link.", k.port)
		k.server(note.Key, files).serve(ctx, ln, time.Time{})
		rest(ctx, time.Second) // it only ends by itself if something broke
	}
}

func (k *homeKeeper) server(key string, files map[string][]byte) *homeServer {
	h := newHomeServer(key, uint16(k.port), homeSite(k.site), k.t, files)
	if k.adjust != nil {
		k.adjust(h)
	}
	return h
}

// open opens it for a while. It returns the next wish, which may come before that is over
// and gets a new key.
func (k *homeKeeper) open(ctx context.Context, ask string) (next string) {
	files, err := k.files()
	var ln net.Listener
	if err == nil {
		ln, err = k.listen(k.port)
	}
	if err != nil {
		saveHome(k.dir, homeNote{Ask: ask, Error: err.Error()})
		return k.wish(ctx)
	}
	until := time.Now().Add(homeOpen)
	note := homeNote{Key: rand.Text(), Port: k.port, Until: at(until), Ask: ask}
	if err := saveHome(k.dir, note); err != nil {
		ln.Close()
		k.say("Couldn't save the link for tests inside the home: %v", err)
		return k.wish(ctx)
	}
	k.say("Tests inside the home are open for %.0f minutes.", homeOpen.Minutes())
	serving, stop := context.WithCancel(ctx)
	defer stop()
	var asked sync.WaitGroup
	asked.Go(func() {
		if next = k.wish(serving); next != "" {
			stop()
		}
	})
	k.server(note.Key, files).serve(serving, ln, until)
	os.Remove(filepath.Join(k.dir, homeName))
	stop()
	asked.Wait()
	if next == "" {
		k.say("Tests inside the home are closed again.")
		next = k.wish(ctx)
	}
	return next
}

// wish waits for "finder home". It is empty if ctx is over.
func (k *homeKeeper) wish(ctx context.Context) string {
	path := filepath.Join(k.dir, homeAskName)
	for ctx.Err() == nil {
		if _, err := os.Lstat(path); err == nil {
			var w homeWish
			b, err := readSmall(path)
			os.Remove(path)
			if err == nil && json.Unmarshal(b, &w) == nil && w.Ask != "" && len(w.Ask) < 100 && (at(clock())-w.At).dur().Abs() < time.Minute {
				return w.Ask
			}
		}
		rest(ctx, homeAsk)
	}
	return ""
}

// homeCommand is "finder home".
type homeCommand struct {
	dir     string
	port    int
	site    string
	monthly int64
	out     io.Writer
	colors  bool
	address func() (netip.Prefix, bool)
	open    time.Duration
	files   func() (map[string][]byte, error)
}

func openHome(ctx context.Context, dir, site string, port int, monthly int64) error {
	c := homeCommand{
		dir: dir, port: port, site: site, monthly: monthly, out: os.Stdout, colors: colorful(os.Stdout), open: homeOpen, files: homeFiles,
		address: func() (netip.Prefix, bool) {
			router, _ := defaultRoute()
			return homeAddress(ownNetworks(), router)
		},
	}
	return c.run(ctx)
}

// colorful says if a terminal shows colors, rather than codes.
func colorful(f *os.File) bool {
	info, err := f.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice == 0 {
		return false
	}
	if runtime.GOOS == "windows" {
		return os.Getenv("WT_SESSION") != ""
	}
	term := os.Getenv("TERM")
	return term != "" && term != "dumb"
}

// homeAddress is where a phone finds this computer: in the router's network if possible.
func homeAddress(own []netip.Prefix, router netip.Addr) (best netip.Prefix, ok bool) {
	for _, p := range own {
		if p.Addr().IsLoopback() {
			continue
		}
		if router.IsValid() && p.Contains(router) {
			return p, true
		}
		if !ok && p.Addr().IsPrivate() {
			best, ok = p, true
		}
	}
	return best, ok
}

func (c homeCommand) run(ctx context.Context) error {
	own, ok := c.address()
	if !ok {
		return errors.New("this computer has no address inside a home network")
	}
	if running(c.dir) {
		return c.ask(ctx, own)
	}
	files, err := c.files()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(c.dir, 0o700); err != nil {
		return err
	}
	unlock, err := lock(filepath.Join(c.dir, "lock"))
	if err != nil {
		return fmt.Errorf("a finder is just starting here, or %s belongs to someone else: %w", c.dir, err)
	}
	defer unlock()
	// A finder with -home may have left its link, which another "finder home" would show
	// instead of saying that this one is open. It is put back for when that finder runs again.
	old := loadHome(c.dir)
	os.Remove(filepath.Join(c.dir, homeName))
	if old.Always {
		defer saveHome(c.dir, homeNote{Key: old.Key, Always: true})
	}
	ln, err := listenHome(c.port)
	if err != nil {
		return err
	}
	b := &beside{}
	var lines []time.Time
	if r, err := load(c.dir, time.Now()); err == nil {
		b.past.add(r.Tests...)
		lines = lately(r.Tests, time.Now())
	}
	t := &tester{most: c.monthly, lines: lines, dir: c.dir, b: b, say: func(string, ...any) {}, save: func(r speedTest) { addTest(c.dir, r) }, how: ownConnection, test: func(ctx context.Context, most int64) (speedTest, int64, int64, error) {
		return measure(ctx, c.site, most, nil)
	}}
	until := time.Now().Add(c.open)
	h := newHomeServer(rand.Text(), uint16(ln.Addr().(*net.TCPAddr).Port), homeSite(c.site), t, files)
	c.show(own, homeNote{Key: h.key, Port: int(h.port), Until: at(until)}, "Stop with Ctrl+C.")
	if c.site == "" {
		fmt.Fprintln(c.out, "Without -site it can't test your internet line. Add it, such as: finder home -site=https://speedtest.example.com")
	}
	h.serve(ctx, ln, until)
	fmt.Fprintln(c.out, "Closed. The link doesn't work any more.")
	return nil
}

// addTest adds a test to the log of a finder that isn't running. The folder may be someone
// else's than root's, so a new log is given to its owner, and a link isn't written through.
func addTest(dir string, r speedTest) {
	info, err := os.Lstat(filepath.Join(dir, logName))
	if errors.Is(err, fs.ErrNotExist) {
		err = savePrivately(dir, logName, nil)
	} else if err == nil && !info.Mode().IsRegular() {
		return
	}
	if err == nil {
		(&store{dir: dir, shown: func(string) {}}).speed(r)
	}
}

// ask lets the finder that runs here open it.
func (c homeCommand) ask(ctx context.Context, own netip.Prefix) error {
	n := loadHome(c.dir)
	if !n.Always {
		w := homeWish{Ask: rand.Text(), At: at(clock())}
		b, err := json.Marshal(w)
		if err == nil {
			err = savePrivately(c.dir, homeAskName, b)
		}
		if err != nil {
			return fmt.Errorf("couldn't ask the finder that runs here: %w", err)
		}
		for waited := time.Duration(0); n.Ask != w.Ask && !n.Always; waited += homeAsk / 4 {
			if waited > homeReply || ctx.Err() != nil {
				if err := os.Remove(filepath.Join(c.dir, homeAskName)); err != nil && !errors.Is(err, fs.ErrNotExist) {
					return err
				}
				return errors.New("the finder that runs here doesn't answer. If \"finder home\" is already open in another window, use its link. If an older finder is installed, install this one")
			}
			rest(ctx, homeAsk/4)
			n = loadHome(c.dir)
		}
	}
	if n.Error != "" || n.Port == 0 || n.Key == "" {
		if n.Error == "" {
			n.Error = "it isn't open yet; try again in a minute"
		} else if strings.Contains(n.Error, "-port=") {
			// That one doesn't hear what "finder home" is told.
			n.Error += ". The finder that runs here needs to be told: add that to its \"finder install\" or \"finder run\""
		}
		return errors.New(n.Error)
	}
	c.show(own, n, "")
	if c.site != "" || c.port != homePort && c.port != n.Port {
		fmt.Fprintln(c.out, "The finder that runs here uses its own -site, -monthly-gb and -port, not the ones given now.")
	}
	return nil
}

func (c homeCommand) show(own netip.Prefix, n homeNote, stop string) {
	link := fmt.Sprintf("http://%s/#%s", netip.AddrPortFrom(own.Addr(), uint16(n.Port)), n.Key)
	when := "It stays open"
	if n.Until > 0 {
		when = fmt.Sprintf("It is open until %s", n.Until.time().Format("15:04"))
	}
	fmt.Fprintf(c.out, "Open this on a phone in your Wi-Fi:\n\n  %s\n\n%s\n", link, qrText(qrCode(link), c.colors))
	fmt.Fprintln(c.out, strings.TrimSpace(when+", for everybody at home who has the link. "+stop))
	fmt.Fprintln(c.out, homeWall(runtime.GOOS, own, n.Port))
}

// homeWall is what a firewall may want.
func homeWall(system string, own netip.Prefix, port int) string {
	switch system {
	case "darwin":
		return "If macOS asks whether the finder may accept connections, choose Allow."
	case "windows":
		return "If Windows asks about its firewall, allow private networks."
	}
	return fmt.Sprintf("If the phone can't open it, a firewall may be in the way: sudo ufw allow from %s to any port %d proto tcp", own.Masked(), port)
}
