package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// toolsnetSequenceChild turns a second run of this test binary into the tool
// itself, so that main can be tested as the process it is.
var toolsnetSequenceChild = func() bool {
	if os.Getenv("TOOLSNET_SEQUENCE_CHILD") == "" {
		return false
	}
	go func() {
		// The parent holds the other end: never outlive it.
		io.Copy(io.Discard, os.Stdin)
		os.Exit(3)
	}()
	flag.CommandLine = flag.NewFlagSet(os.Args[0], flag.ExitOnError)
	main()
	return true
}()

// toolsnetSequenceCommand prepares the tool without starting it.
func toolsnetSequenceCommand(t *testing.T, args ...string) *exec.Cmd {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, args...)
	cmd.Env = append(os.Environ(), "TOOLSNET_SEQUENCE_CHILD=1")
	if _, err := cmd.StdinPipe(); err != nil {
		t.Fatal(err)
	}
	return cmd
}

// toolsnetSequenceFreeAddr returns a loopback address nothing listens on.
func toolsnetSequenceFreeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().String()
}

// toolsnetSequenceStart runs the tool in front of target until the test ends,
// and returns its address once it says it is ready.
func toolsnetSequenceStart(t *testing.T, target string, args ...string) string {
	t.Helper()
	var output string
	// Another program can take the port before the tool does.
	for range 5 {
		addr := toolsnetSequenceFreeAddr(t)
		cmd := toolsnetSequenceCommand(t, append([]string{"-listen=" + addr, "-target=" + target}, args...)...)
		stderr, err := cmd.StderrPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		lines := bufio.NewReader(stderr)
		line, err := lines.ReadString('\n')
		if err != nil || !strings.Contains(line, "->") {
			cmd.Process.Kill()
			cmd.Wait()
			output += line
			continue
		}
		rest := make(chan string, 1)
		go func() {
			all, _ := io.ReadAll(lines)
			rest <- string(all)
		}()
		t.Cleanup(func() {
			cmd.Process.Kill()
			said := <-rest
			cmd.Wait()
			if strings.Contains(said, "DATA RACE") || strings.Contains(said, "panic:") {
				t.Errorf("the tool broke while running:\n%s", said)
			}
		})
		return addr
	}
	t.Fatalf("the tool never started: %s", output)
	return ""
}

// toolsnetSequenceSite is a site whose answers wait for the test.
type toolsnetSequenceSite struct {
	release chan struct{} // lets /slow answer
	ended   chan error    // how a /hold or /upload request ended, seen from the site
	partial chan string   // the first bytes of an upload
}

func (s *toolsnetSequenceSite) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/fast":
		io.WriteString(w, "fast")
	case "/slow":
		select {
		case <-s.release:
		case <-r.Context().Done():
		}
		io.WriteString(w, "slow")
	case "/hold": // starts a download and never ends it
		io.WriteString(w, "begin")
		w.(http.Flusher).Flush()
		select {
		case <-r.Context().Done():
			s.ended <- r.Context().Err()
		case <-time.After(4 * time.Second):
			s.ended <- errors.New("still open after 4 s")
		}
	case "/dies-sized", "/dies-unsized":
		if r.URL.Path == "/dies-sized" {
			w.Header().Set("Content-Length", "1000")
		}
		io.WriteString(w, "begin")
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler)
	case "/upload":
		first := make([]byte, 5)
		io.ReadFull(r.Body, first)
		s.partial <- string(first)
		_, err := io.Copy(io.Discard, r.Body)
		s.ended <- err
	case "/socket":
		conn, rw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(10 * time.Second))
		io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nhello\n")
		for {
			line, err := rw.ReadString('\n')
			if err != nil {
				s.ended <- err
				return
			}
			io.WriteString(conn, "echo "+line)
		}
	}
}

// toolsnetSequenceProxied starts a site, the proxy in front of it and a browser-like client.
func toolsnetSequenceProxied(t *testing.T) (*toolsnetSequenceSite, *http.Client, string) {
	t.Helper()
	site := &toolsnetSequenceSite{make(chan struct{}), make(chan error, 1), make(chan string, 1)}
	upstream := httptest.NewServer(site)
	t.Cleanup(upstream.Close)
	client := toolsnetSequenceClient(t)
	return site, client, "https://" + toolsnetSequenceStart(t, upstream.Listener.Addr().String())
}

func toolsnetSequenceClient(t *testing.T) *http.Client {
	transport := &http.Transport{
		TLSClientConfig:   &tls.Config{InsecureSkipVerify: true}, // the published test certificate
		ForceAttemptHTTP2: true,
	}
	t.Cleanup(transport.CloseIdleConnections)
	return &http.Client{Transport: transport, Timeout: 10 * time.Second}
}

// toolsnetSequenceWait receives from ch, and gives up when nothing comes.
func toolsnetSequenceWait[T any](t *testing.T, what string, ch <-chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(5 * time.Second):
		t.Fatalf("%s: nothing after 5 s", what)
		panic("unreachable")
	}
}

// toolsnetSequenceGet fetches url and checks the whole answer.
func toolsnetSequenceGet(t *testing.T, client *http.Client, url string, status int, body string) {
	t.Helper()
	r, err := client.Get(url)
	if err != nil {
		t.Errorf("GET %s: %v", url, err)
		return
	}
	defer r.Body.Close()
	got, err := io.ReadAll(r.Body)
	if r.StatusCode != status || string(got) != body || err != nil {
		t.Errorf("GET %s: %d %q, %v; want %d %q", url, r.StatusCode, got, err, status, body)
	}
}

func TestSequence_toolsnetSequenceProxy(t *testing.T) {
	t.Run("a slow answer does not hold up a later one on the same connection", func(t *testing.T) {
		site, client, base := toolsnetSequenceProxied(t)
		toolsnetSequenceGet(t, client, base+"/fast", 200, "fast") // opens the connection
		type answer struct {
			proto  int
			body   string
			reused bool
			err    error
		}
		slow := make(chan answer, 1)
		sent := make(chan struct{})
		go func() {
			var a answer
			ctx := httptrace.WithClientTrace(context.Background(), &httptrace.ClientTrace{
				GotConn:      func(i httptrace.GotConnInfo) { a.reused = i.Reused },
				WroteRequest: func(httptrace.WroteRequestInfo) { close(sent) },
			})
			req, _ := http.NewRequestWithContext(ctx, "GET", base+"/slow", nil)
			r, err := client.Do(req)
			if err != nil {
				a.err = err
				slow <- a
				return
			}
			defer r.Body.Close()
			body, err := io.ReadAll(r.Body)
			a.proto, a.body, a.err = r.ProtoMajor, string(body), err
			slow <- a
		}()
		select {
		case <-sent:
		case a := <-slow:
			t.Fatalf("/slow ended early: %+v", a)
		}
		toolsnetSequenceGet(t, client, base+"/fast", 200, "fast")
		close(site.release)
		if a := toolsnetSequenceWait(t, "the slow answer", slow); a != (answer{2, "slow", true, nil}) {
			t.Errorf("/slow: %+v, want \"slow\" over the open HTTP/2 connection", a)
		}
	})

	t.Run("a cancelled download stops at the site and others go on", func(t *testing.T) {
		site, client, base := toolsnetSequenceProxied(t)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		req, _ := http.NewRequestWithContext(ctx, "GET", base+"/hold", nil)
		r, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		first := make([]byte, 5)
		if _, err := io.ReadFull(r.Body, first); string(first) != "begin" || err != nil {
			t.Fatalf("an unfinished download gave %q, %v; want its first bytes at once", first, err)
		}
		cancel()
		if err := toolsnetSequenceWait(t, "the end at the site", site.ended); err != context.Canceled {
			t.Errorf("the site saw %v, want %v", err, context.Canceled)
		}
		toolsnetSequenceGet(t, client, base+"/fast", 200, "fast")
	})

	for _, path := range []string{"/dies-sized", "/dies-unsized"} {
		t.Run("a download cut short is not passed off as complete"+path, func(t *testing.T) {
			_, client, base := toolsnetSequenceProxied(t)
			r, err := client.Get(base + path)
			var got []byte
			if err == nil { // otherwise it broke before the first byte, which is as clear
				defer r.Body.Close()
				got, err = io.ReadAll(r.Body)
			}
			if err == nil || !strings.Contains(err.Error(), "stream error") {
				t.Errorf("%s: read %q, %v; want a broken stream", path, got, err)
			}
			toolsnetSequenceGet(t, client, base+"/fast", 200, "fast")
		})
	}

	t.Run("an upload reaches the site as it is sent, and its end too", func(t *testing.T) {
		site, client, base := toolsnetSequenceProxied(t)
		body, w := io.Pipe()
		defer body.Close()
		status := make(chan string, 1)
		go func() {
			r, err := client.Post(base+"/upload", "application/octet-stream", body)
			if err != nil {
				status <- err.Error()
				return
			}
			r.Body.Close()
			status <- r.Status
		}()
		io.WriteString(w, "first")
		if got := toolsnetSequenceWait(t, "the first bytes at the site", site.partial); got != "first" {
			t.Errorf("the site read %q while the upload ran, want \"first\"", got)
		}
		io.WriteString(w, "rest")
		w.Close()
		if err := toolsnetSequenceWait(t, "the end at the site", site.ended); err != nil {
			t.Errorf("the site saw the upload end with %v, want a clean end", err)
		}
		if got := toolsnetSequenceWait(t, "the answer to the upload", status); !strings.HasPrefix(got, "200") {
			t.Errorf("the upload was answered with %q, want 200", got)
		}
	})

	t.Run("an abandoned upload is not passed off as complete", func(t *testing.T) {
		site, client, base := toolsnetSequenceProxied(t)
		body, w := io.Pipe()
		defer body.Close()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		result := make(chan error, 1)
		go func() {
			req, _ := http.NewRequestWithContext(ctx, "POST", base+"/upload", body)
			r, err := client.Do(req)
			if err == nil {
				r.Body.Close()
			}
			result <- err
		}()
		io.WriteString(w, "first")
		toolsnetSequenceWait(t, "the first bytes at the site", site.partial)
		cancel()
		if err := toolsnetSequenceWait(t, "the end at the site", site.ended); err == nil {
			t.Error("the site saw a clean end, want an error: the visitor left halfway")
		}
		if err := toolsnetSequenceWait(t, "the end for the visitor", result); !errors.Is(err, context.Canceled) {
			t.Errorf("the visitor saw %v, want %v", err, context.Canceled)
		}
	})

	t.Run("a socket talks both ways and its closing reaches the site", func(t *testing.T) {
		site, _, base := toolsnetSequenceProxied(t)
		// Browsers open sockets over HTTP/1.1 when the server offers no other way.
		conn, err := tls.Dial("tcp", strings.TrimPrefix(base, "https://"), &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"http/1.1"}})
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(10 * time.Second))
		io.WriteString(conn, "GET /socket HTTP/1.1\r\nHost: example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		in := bufio.NewReader(conn)
		r, err := http.ReadResponse(in, nil)
		if err != nil || r.StatusCode != 101 {
			t.Fatalf("upgrade: %v, %v; want 101", r, err)
		}
		if got, err := in.ReadString('\n'); got != "hello\n" || err != nil {
			t.Fatalf("the site's greeting: %q, %v; want \"hello\\n\"", got, err)
		}
		for _, say := range []string{"one\n", "two\n"} {
			io.WriteString(conn, say)
			if got, err := in.ReadString('\n'); got != "echo "+say || err != nil {
				t.Errorf("said %q, heard %q, %v; want %q", say, got, err, "echo "+say)
			}
		}
		conn.Close()
		if err := toolsnetSequenceWait(t, "the end at the site", site.ended); errors.Is(err, os.ErrDeadlineExceeded) {
			t.Error("the site's socket was still open 10 s after the visitor left")
		}
	})
}

func TestSequence_toolsnetSequenceRestart(t *testing.T) {
	// serve answers on addr until the returned function is called.
	serve := func(t *testing.T, addr, body string) func() {
		t.Helper()
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		s := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, body) })}
		go s.Serve(ln)
		t.Cleanup(func() { s.Close() })
		return func() { s.Close() }
	}

	t.Run("a site that is down gives 502 until it is up", func(t *testing.T) {
		target := toolsnetSequenceFreeAddr(t)
		base := "https://" + toolsnetSequenceStart(t, target)
		client := toolsnetSequenceClient(t)
		toolsnetSequenceGet(t, client, base, 502, "")
		serve(t, target, "up")
		toolsnetSequenceGet(t, client, base, 200, "up")
	})

	t.Run("a site that restarts is found again", func(t *testing.T) {
		target := toolsnetSequenceFreeAddr(t)
		stop := serve(t, target, "old")
		base := "https://" + toolsnetSequenceStart(t, target)
		client := toolsnetSequenceClient(t)
		toolsnetSequenceGet(t, client, base, 200, "old")
		stop()
		serve(t, target, "new")
		toolsnetSequenceGet(t, client, base, 200, "new")
	})

	t.Run("a second copy on the same port gives up and the first goes on", func(t *testing.T) {
		target := toolsnetSequenceFreeAddr(t)
		serve(t, target, "first")
		addr := toolsnetSequenceStart(t, target)
		out, err := toolsnetSequenceCommand(t, "-listen="+addr, "-target="+target).CombinedOutput()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 1 {
			t.Errorf("the second copy ended with %v, want exit status 1", err)
		}
		if want := "listen tcp " + addr + ": bind: address already in use\n"; !strings.HasSuffix(string(out), want) {
			t.Errorf("the second copy said %q, want it to end with %q", out, want)
		}
		toolsnetSequenceGet(t, toolsnetSequenceClient(t), "https://"+addr, 200, "first")
	})
}
