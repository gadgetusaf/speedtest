package main

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Three tests cut off by a lost connection must not lock the visitor out until testLife ends.
func TestLostConnectionsFreeTheirPlaces(t *testing.T) {
	g := newRegistry(Limits{MaxTests: 10, PerHour: 30})
	now := time.Now()
	var ids []string
	for range maxPerClient {
		id, no := g.begin("a", now)
		if no != nil {
			t.Fatal(no)
		}
		g.transfer(g.find(id, now))
		ids = append(ids, id)
	}
	lost := g.tests[ids[0]]
	if _, no := g.begin("a", now.Add(quietAfter-time.Second)); no == nil {
		t.Error("tests lost their places too soon")
	}
	later := now.Add(quietAfter)
	if _, no := g.begin("a", later); no != nil {
		t.Errorf("still refused %v after the connections were lost: %v", quietAfter, no)
	}
	if lost.over.Err() == nil {
		t.Error("the transfers of a lost test weren't ended")
	}
	if g.find(ids[0], later) != nil {
		t.Error("a lost test came back without a place")
	}
}

// Slow isn't lost: any data or question keeps a test going.
func TestSlowTestsKeepTheirPlaces(t *testing.T) {
	g := newRegistry(Limits{MaxTests: 2, PerHour: 30})
	now := time.Now()
	moving, _ := g.begin("a", now)
	asking, _ := g.begin("a", now)
	for _, id := range []string{moving, asking} {
		g.transfer(g.find(id, now))
	}
	g.tests[moving].moved.Store(int64(20 * time.Second))
	g.find(asking, now.Add(20*time.Second))
	if _, no := g.begin("b", now.Add(quietAfter+10*time.Second)); no == nil || no.Reason != "busy" {
		t.Errorf("a slow test lost its place: %v", no)
	}
	if len(g.tests) != 2 {
		t.Errorf("%d tests left", len(g.tests))
	}
}

func TestDataCountsAsMoving(t *testing.T) {
	c := serve(t, Config{}, nil)
	for _, what := range []string{"download?bytes=1000", "upload", "socket/download", "socket/upload"} {
		path := c.begin()
		time.Sleep(2 * time.Millisecond)
		switch what {
		case "upload":
			c.do("POST", path+"/upload", strings.NewReader("abc"))
		case "socket/upload":
			conn, r := c.dial(path + "/" + what)
			conn.Write(append(masked(opBinary, []byte("abc")), masked(opClose, nil)...))
			io.ReadAll(r)
		case "socket/download":
			_, r := c.dial(path + "/" + what)
			io.ReadFull(r, make([]byte, minFrame))
		default:
			c.do("GET", path+"/"+what, nil)
		}
		c.reg.mu.Lock()
		test := c.reg.tests[strings.TrimPrefix(path, "/api/test/")]
		c.reg.mu.Unlock()
		// It is noted just after sending, so the data can be here first.
		for end := time.Now().Add(5 * time.Second); test.moved.Load() == 0; time.Sleep(time.Millisecond) {
			if time.Now().After(end) {
				t.Errorf("%s: moved nothing", what)
				break
			}
		}
	}
}

// ping is one as browsers send it, really masked.
func ping(text string) []byte {
	data := []byte(text)
	for i := range data {
		data[i] ^= byte(1 + i%4)
	}
	return masked(opPing, data)
}

// Firefox pings when the network changes, and gives up without an answer.
func TestSocketsAnswerPings(t *testing.T) {
	c := serve(t, Config{}, nil)
	pong := append(frameHeader(opPong, 5), "hello"...)
	conn, r := c.dial("/api/monitor")
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	conn.Write(append(ping("hello"), masked(opBinary, []byte{0})...))
	want := append(bytes.Clone(pong), append(frameHeader(opBinary, 1), 0)...)
	got := make([]byte, len(want))
	if _, err := io.ReadFull(r, got); err != nil || !bytes.Equal(got, want) {
		t.Errorf("monitor: got %x, %v; want %x", got, err, want)
	}

	path := c.begin()
	conn, r = c.dial(path + "/socket/upload")
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	conn.Write(append(ping("hello"), append(masked(opBinary, []byte("abc")), masked(opClose, nil)...)...))
	if all, _ := io.ReadAll(r); !bytes.HasPrefix(all, pong) {
		t.Errorf("upload: got %x", all)
	}
	if n := c.reg.received.Load(); n != 3 {
		t.Errorf("counted %d bytes; want 3", n)
	}

	// A download goes on after one, with the answer between two whole frames.
	conn, r = c.dial(c.begin() + "/socket/download")
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	conn.Write(ping("hello"))
	found := false
	for range 2000 {
		h, err := r.Peek(2)
		if err != nil {
			t.Fatal(err)
		}
		if h[0] == 0x80|opPong {
			found = true
			break
		}
		size, skip := int(h[1]), 2
		if size == 126 {
			h, _ = r.Peek(4)
			size, skip = int(h[2])<<8|int(h[3]), 4
		} else if size == 127 {
			h, _ = r.Peek(10)
			size, skip = int(h[7])<<16|int(h[8])<<8|int(h[9]), 10
		}
		r.Discard(skip + size)
	}
	if !found {
		t.Error("a download never answered the ping")
	}
}

// Restarting with a test running must not keep the site away for longer than it takes.
func TestStopsAtOnceWithATestRunning(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close()
	args, _ := json.Marshal([]string{"-addr=" + addr})
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestHostile_srvhandlerHostileMain$") // runs main
	cmd.Env = append(os.Environ(), "SRVHANDLER_HOSTILE_ARGS="+string(args), "GORACE=atexit_sleep_ms=0")
	var log bytes.Buffer
	cmd.Stderr = &log
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	base := "http://" + addr
	eventually(t, "the server starts", func() bool {
		res, err := http.Get(base + "/healthz")
		if err == nil {
			res.Body.Close()
		}
		return err == nil
	})
	res, err := http.Post(base+"/api/test", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	var made struct{ ID string }
	json.NewDecoder(res.Body).Decode(&made)
	res.Body.Close()
	down, err := http.Get(base + "/api/test/" + made.ID + "/download?bytes=1073741824") // nobody reads it
	if err != nil {
		t.Fatal(err)
	}
	defer down.Body.Close()
	waited := make(chan int, 1)
	go func() {
		res, err := http.Post(base+"/api/move/0123456789abcdef0123456789abcdef/wait", "", nil)
		if err != nil {
			waited <- 0
			return
		}
		res.Body.Close()
		waited <- res.StatusCode
	}()
	time.Sleep(200 * time.Millisecond)
	start := time.Now()
	cmd.Process.Signal(syscall.SIGTERM)
	if err := cmd.Wait(); err != nil {
		t.Errorf("%v: %s", err, &log)
	}
	if took := time.Since(start); took > 3*time.Second {
		t.Errorf("took %v to stop", took)
	}
	if status := <-waited; status != http.StatusNoContent {
		t.Errorf("a page waiting to send got %d", status)
	}
}

// The owner can say what this server can deliver, and the page is told.
func TestDeliveryLimits(t *testing.T) {
	page := []byte(`<meta name="limits" content="">`)
	for _, c := range []struct {
		c    Config
		want string
	}{
		{Config{}, ""},
		{Config{MaxDownload: 930}, "930,0"},
		{Config{MaxDownload: 0.5, MaxUpload: 1e6}, "0.5,1000000"},
	} {
		if got := string(brandPage(page, c.c)); got != `<meta name="limits" content="`+c.want+`">` {
			t.Errorf("%+v: %s", c.c, got)
		}
	}
	for _, v := range []float64{-1, 1e7, math.NaN(), math.Inf(1)} {
		if err := (&Config{MaxUpload: v}).tidyBrand(); err == nil {
			t.Errorf("-max-upload=%v is allowed", v)
		}
	}
}
