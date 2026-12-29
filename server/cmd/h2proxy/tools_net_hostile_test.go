package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"
)

const toolsnetHostileEnv = "TOOLSNET_HOSTILE_H2PROXY"

func toolsnetHostileEnviron() []string {
	// By default the race detector waits a second before it exits.
	return append(os.Environ(), toolsnetHostileEnv+"=1", "GORACE=atexit_sleep_ms=0")
}

// The test program doubles as the real command, since main is all there is.
// It ends when its parent closes its input, even if the parent crashed.
func init() {
	if os.Getenv(toolsnetHostileEnv) == "" {
		return
	}
	go func() {
		io.Copy(io.Discard, os.Stdin)
		os.Exit(0)
	}()
	main()
}

// toolsnetHostileStart runs the command until the test ends.
func toolsnetHostileStart(t *testing.T, target string) (addr string) {
	t.Helper()
	for range 5 {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr = ln.Addr().String()
		ln.Close()
		cmd := exec.Command(os.Args[0], "-listen="+addr, "-target="+target)
		cmd.Env = toolsnetHostileEnviron()
		stdin, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		stderr, err := cmd.StderrPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		log := bufio.NewReader(stderr)
		line, _ := log.ReadString('\n')
		drained := make(chan struct{})
		go func() { io.Copy(io.Discard, log); close(drained) }()
		t.Cleanup(func() { stdin.Close(); <-drained; cmd.Wait() })
		if strings.HasSuffix(line, "https://"+addr+" -> "+target+"\n") {
			return addr
		}
		if !strings.Contains(line, "address already in use") {
			t.Fatalf("the proxy said %q", line)
		}
	}
	t.Fatal("found no free port")
	return
}

func toolsnetHostileClient(t *testing.T, h2 bool) *http.Client {
	tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, ForceAttemptHTTP2: h2}
	t.Cleanup(tr.CloseIdleConnections)
	return &http.Client{Transport: tr, Timeout: 10 * time.Second}
}

func toolsnetHostileGet(t *testing.T, c *http.Client, url string) (status int, body string, err error) {
	t.Helper()
	res, err := c.Get(url)
	if err != nil {
		t.Fatalf("%s: %v", url, err)
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	return res.StatusCode, string(b), err
}

// toolsnetHostileRaw sends bytes as they are over HTTP/1.1, which no client library would.
func toolsnetHostileRaw(t *testing.T, addr, request string) *http.Response {
	t.Helper()
	c, err := tls.Dial("tcp", addr, &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"http/1.1"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(10 * time.Second))
	io.WriteString(c, request)
	res, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatalf("%q: %v", request, err)
	}
	return res
}

// toolsnetHostileHijack answers with raw bytes and hangs up.
func toolsnetHostileHijack(w http.ResponseWriter, answer string) {
	c, _, err := w.(http.Hijacker).Hijack()
	if err != nil {
		panic(err)
	}
	io.WriteString(c, answer)
	c.Close()
}

func TestHostile_toolsnetHostileProxy(t *testing.T) {
	left := make(chan struct{}, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("/ok", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok") })
	mux.HandleFunc("/cut", func(w http.ResponseWriter, r *http.Request) {
		toolsnetHostileHijack(w, "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nonly this")
	})
	mux.HandleFunc("/badchunk", func(w http.ResponseWriter, r *http.Request) {
		toolsnetHostileHijack(w, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\ngood\r\nZZ\r\nbad\r\n0\r\n\r\n")
	})
	mux.HandleFunc("/garbage", func(w http.ResponseWriter, r *http.Request) {
		toolsnetHostileHijack(w, "\x00\xff\xfe not http\r\n\r\n")
	})
	mux.HandleFunc("/echo", func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		w.Write(b)
	})
	mux.HandleFunc("/from", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, strings.Join(r.Header.Values("X-Forwarded-For"), "|"))
	})
	mux.HandleFunc("/forever", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("first"))
		w.(http.Flusher).Flush()
		select {
		case <-r.Context().Done():
			left <- struct{}{}
		case <-time.After(10 * time.Second):
		}
	})
	mux.HandleFunc("/upgrade", func(w http.ResponseWriter, r *http.Request) {
		c, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			panic(err)
		}
		defer c.Close()
		io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: "+r.Header.Get("Upgrade")+"\r\n\r\n")
		b := make([]byte, 5)
		io.ReadFull(rw, b)
		c.Write(b)
	})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/show") {
			io.WriteString(w, r.Host+" "+r.RequestURI)
			return
		}
		mux.ServeHTTP(w, r)
	}))
	t.Cleanup(backend.Close)
	addr := toolsnetHostileStart(t, backend.Listener.Addr().String())
	site := "https://" + addr
	h2 := toolsnetHostileClient(t, true)

	t.Run("an answer cut short is an error, not a short file", func(t *testing.T) {
		// The error may come before the headers or after the 9 bytes.
		res, err := h2.Get(site + "/cut")
		if err != nil {
			if !strings.Contains(err.Error(), "INTERNAL_ERROR") {
				t.Errorf("got the error %v, want the stream reset", err)
			}
			return
		}
		defer res.Body.Close()
		if got, err := io.ReadAll(res.Body); err == nil || !strings.HasPrefix("only this", string(got)) {
			t.Errorf("got %s, %q, error %v; want an error", res.Status, got, err)
		}
	})
	t.Run("an answer with a damaged chunk is an error after the good part", func(t *testing.T) {
		status, body, err := toolsnetHostileGet(t, h2, site+"/badchunk")
		if status != 200 || body != "good" || err == nil {
			t.Errorf("got %d, %q, error %v; want 200, %q and an error", status, body, err, "good")
		}
	})
	t.Run("a server that does not speak HTTP is a bad gateway", func(t *testing.T) {
		status, body, err := toolsnetHostileGet(t, h2, site+"/garbage")
		if status != 502 || body != "" || err != nil {
			t.Errorf("got %d, %q, %v; want an empty 502", status, body, err)
		}
	})
	t.Run("broken answers leave others on the same connection alone", func(t *testing.T) {
		client := toolsnetHostileClient(t, true)
		res, err := client.Get(site + "/forever")
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.Proto != "HTTP/2.0" {
			t.Fatalf("spoke %s, want HTTP/2.0, where requests share a connection", res.Proto)
		}
		var wg sync.WaitGroup
		for range 20 {
			wg.Go(func() {
				if res, err := client.Get(site + "/cut"); err == nil {
					io.Copy(io.Discard, res.Body)
					res.Body.Close()
				}
			})
		}
		wg.Wait()
		b := make([]byte, 5)
		if _, err := io.ReadFull(res.Body, b); err != nil || string(b) != "first" {
			t.Errorf("the healthy download got %q, %v, want %q", b, err, "first")
		}
		// The visitor leaves: the server must hear of it, or it sends for ever.
		res.Body.Close()
		select {
		case <-left:
		case <-time.After(5 * time.Second):
			t.Error("the server never heard that the visitor left")
		}
	})
	t.Run("a visitor's made-up address stays before the real one", func(t *testing.T) {
		// The server trusts the last address, so the real one must be there.
		req, _ := http.NewRequest("GET", site+"/from", nil)
		req.Header.Set("X-Forwarded-For", "6.6.6.6")
		res, err := h2.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if got, _ := io.ReadAll(res.Body); string(got) != "6.6.6.6, 127.0.0.1" {
			t.Errorf("the server saw the addresses %q, want %q", got, "6.6.6.6, 127.0.0.1")
		}
	})
	t.Run("a visitor cannot have the address header dropped", func(t *testing.T) {
		res := toolsnetHostileRaw(t, addr, "GET /from HTTP/1.1\r\nHost: x\r\nConnection: X-Forwarded-For\r\nX-Forwarded-For: 6.6.6.6\r\n\r\n")
		if got, _ := io.ReadAll(res.Body); string(got) != "127.0.0.1" {
			t.Errorf("the server saw the addresses %q, want %q", got, "127.0.0.1")
		}
	})
	t.Run("an odd path and host reach the server unchanged", func(t *testing.T) {
		const want = "evil.example:1 /show/a%2Fb/%00/%E2%80%AE//%252e?q=%F0%9F%92%A9&q="
		path := strings.TrimPrefix(want, "evil.example:1 ")
		res := toolsnetHostileRaw(t, addr, "GET "+path+" HTTP/1.1\r\nHost: evil.example:1\r\n\r\n")
		if got, _ := io.ReadAll(res.Body); string(got) != want {
			t.Errorf("the server saw %q, want %q", got, want)
		}
	})
	t.Run("a random upload of unknown length comes back unharmed", func(t *testing.T) {
		r := rand.New(rand.NewPCG(1, 1))
		sent := make([]byte, 1_000_003)
		for i := range sent {
			sent[i] = byte(r.Uint32())
		}
		res, err := h2.Post(site+"/echo", "", io.MultiReader(bytes.NewReader(sent)))
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if got, err := io.ReadAll(res.Body); err != nil || !bytes.Equal(got, sent) {
			t.Errorf("%d bytes came back damaged as %d, %v", len(sent), len(got), err)
		}
	})
	t.Run("a socket works for a visitor without HTTP/2", func(t *testing.T) {
		c, err := tls.Dial("tcp", addr, &tls.Config{InsecureSkipVerify: true})
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		c.SetDeadline(time.Now().Add(10 * time.Second))
		io.WriteString(c, "GET /upgrade HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		r := bufio.NewReader(c)
		res, err := http.ReadResponse(r, nil)
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != 101 || res.Header.Get("Upgrade") != "websocket" {
			t.Fatalf("got %s, Upgrade %q, want 101 and websocket", res.Status, res.Header.Get("Upgrade"))
		}
		io.WriteString(c, "\x00\xff\r\n\x81")
		if got, err := io.ReadAll(r); err != nil || string(got) != "\x00\xff\r\n\x81" {
			t.Errorf("the socket returned %q, %v, want %q", got, err, "\x00\xff\r\n\x81")
		}
	})
	t.Run("visitors who do not speak TLS do not end the proxy", func(t *testing.T) {
		for _, junk := range []string{"", "\x16\x03\x01\xff\xff", "GET /ok HTTP/1.1\r\nHost: x\r\n\r\n", strings.Repeat("\x00", 70_000)} {
			c, err := net.Dial("tcp", addr)
			if err != nil {
				t.Fatal(err)
			}
			c.SetDeadline(time.Now().Add(10 * time.Second))
			io.WriteString(c, junk)
			c.(*net.TCPConn).CloseWrite()
			got, err := io.ReadAll(c)
			c.Close()
			if errors.Is(err, os.ErrDeadlineExceeded) || strings.Contains(string(got), "200 OK") {
				t.Errorf("%.20q... got %q, %v, want to be hung up on", junk, got, err)
			}
		}
		if status, body, err := toolsnetHostileGet(t, toolsnetHostileClient(t, true), site+"/ok"); status != 200 || body != "ok" || err != nil {
			t.Errorf("the next visitor got %d, %q, %v, want 200, ok", status, body, err)
		}
	})
	t.Run("a server that is down is a bad gateway until it is back", func(t *testing.T) {
		target := backend.Listener.Addr().String()
		backend.Close()
		if status, body, err := toolsnetHostileGet(t, h2, site+"/ok"); status != 502 || body != "" || err != nil {
			t.Errorf("while down: got %d, %q, %v; want an empty 502", status, body, err)
		}
		ln, err := net.Listen("tcp", target)
		if err != nil {
			t.Fatal(err)
		}
		again := &http.Server{Handler: mux}
		go again.Serve(ln)
		defer again.Close()
		if status, body, err := toolsnetHostileGet(t, h2, site+"/ok"); status != 200 || body != "ok" || err != nil {
			t.Errorf("once back: got %d, %q, %v; want 200, ok", status, body, err)
		}
	})
}

func TestHostile_toolsnetHostileBadTarget(t *testing.T) {
	addr := toolsnetHostileStart(t, "127.0.0.1:99999")
	status, body, err := toolsnetHostileGet(t, toolsnetHostileClient(t, true), "https://"+addr+"/")
	if status != 502 || body != "" || err != nil {
		t.Errorf("port 99999: got %d, %q, %v; want an empty 502", status, body, err)
	}
}

func TestHostile_toolsnetHostileAddressInUse(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	busy := ln.Addr().String()
	ctx, stop := context.WithTimeout(t.Context(), 10*time.Second)
	defer stop()
	cmd := exec.CommandContext(ctx, os.Args[0], "-listen="+busy)
	cmd.Env = toolsnetHostileEnviron()
	if _, err := cmd.StdinPipe(); err != nil {
		t.Fatal(err)
	}
	out, _ := cmd.CombinedOutput()
	want := "listen tcp " + busy + ": bind: address already in use\n"
	// accuracy.mjs takes an arrow to mean that the proxy is up.
	if code := cmd.ProcessState.ExitCode(); code != 1 || !strings.HasSuffix(string(out), want) || strings.Contains(string(out), "->") {
		t.Errorf("exit code %d, want 1 with only %q; it said:\n%s", code, want, out)
	}
}
