package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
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

// With this variable set, the test binary runs the program itself, so that
// flags, logging and exit codes are the real ones.
const toolsnetRulesEnv = "TOOLSNETRULES_ARGS"

func init() {
	args, ok := os.LookupEnv(toolsnetRulesEnv)
	if !ok {
		return
	}
	go func() { // never outlive the test
		io.Copy(io.Discard, os.Stdin)
		os.Exit(3)
	}()
	os.Args = append([]string{"h2proxy"}, strings.Split(args, "\n")...)
	flag.CommandLine = flag.NewFlagSet(os.Args[0], flag.ExitOnError)
	main()
	os.Exit(0)
}

func toolsnetRulesCommand(t *testing.T, args ...string) *exec.Cmd {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe)
	// Without the second one, a -race build waits a second before it exits.
	cmd.Env = append(os.Environ(), toolsnetRulesEnv+"="+strings.Join(args, "\n"), "GORACE=atexit_sleep_ms=0")
	if _, err := cmd.StdinPipe(); err != nil {
		t.Fatal(err)
	}
	return cmd
}

// toolsnetRulesExit runs the program until it stops by itself.
func toolsnetRulesExit(t *testing.T, args ...string) (output string, code int) {
	t.Helper()
	cmd := toolsnetRulesCommand(t, args...)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	stuck := time.AfterFunc(20*time.Second, func() { cmd.Process.Kill() })
	defer stuck.Stop()
	cmd.Wait()
	return out.String(), cmd.ProcessState.ExitCode()
}

// toolsnetRulesStart runs the proxy on a free port, and returns its address and
// the line it logs once it is ready.
func toolsnetRulesStart(t *testing.T, target string, args ...string) (addr, ready string) {
	t.Helper()
	var line string
	for range 5 { // another program may take the port first
		addr = toolsnetRulesFreeAddr(t)
		cmd := toolsnetRulesCommand(t, append([]string{"-listen=" + addr, "-target=" + target}, args...)...)
		stderr, err := cmd.StderrPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		r := bufio.NewReader(stderr)
		line, _ = r.ReadString('\n')
		if strings.Contains(line, "->") {
			drained := make(chan struct{})
			go func() { io.Copy(io.Discard, r); close(drained) }()
			t.Cleanup(func() { cmd.Process.Kill(); <-drained; cmd.Wait() })
			return addr, strings.TrimSuffix(line, "\n")
		}
		cmd.Process.Kill()
		cmd.Wait()
	}
	t.Fatalf("the proxy did not start with %q: %s", args, line)
	return
}

// toolsnetRulesFreeAddr is a loopback address that nothing listens on.
func toolsnetRulesFreeAddr(t *testing.T) string {
	t.Helper()
	ln := toolsnetRulesListen(t, "127.0.0.1:0")
	defer ln.Close()
	return ln.Addr().String()
}

func toolsnetRulesListen(t *testing.T, addr string) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	return ln
}

// toolsnetRulesTLS trusts only the published test certificate of net/http/httptest.
func toolsnetRulesTLS() *tls.Config {
	s := httptest.NewTLSServer(nil)
	defer s.Close()
	roots := x509.NewCertPool()
	roots.AddCert(s.Certificate())
	return &tls.Config{RootCAs: roots}
}

// toolsnetRulesProxy starts the proxy in front of h, and returns its https URL
// and a client that prefers HTTP/2, as browsers do.
func toolsnetRulesProxy(t *testing.T, h http.HandlerFunc) (string, *http.Client) {
	t.Helper()
	s := httptest.NewServer(h)
	t.Cleanup(s.Close)
	addr, _ := toolsnetRulesStart(t, s.Listener.Addr().String())
	return "https://" + addr, toolsnetRulesClient(t)
}

func toolsnetRulesClient(t *testing.T) *http.Client {
	tr := &http.Transport{TLSClientConfig: toolsnetRulesTLS(), ForceAttemptHTTP2: true}
	t.Cleanup(tr.CloseIdleConnections)
	return &http.Client{Transport: tr, Timeout: 20 * time.Second}
}

func TestRules_toolsnetH2Usage(t *testing.T) {
	t.Parallel()
	out, code := toolsnetRulesExit(t, "-h")
	out = strings.Join(strings.Fields(out), " ")
	for _, want := range []string{
		`-listen string address to listen on (default "127.0.0.1:9443")`,
		`-target string address to forward to (default "127.0.0.1:8080")`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("-h lacks %q:\n%s", want, out)
		}
	}
	if code != 0 {
		t.Errorf("-h exits with %d, want 0", code)
	}
}

func TestRules_toolsnetH2ReadyLine(t *testing.T) {
	t.Parallel()
	addr, got := toolsnetRulesStart(t, "127.0.0.1:1")
	if want := " https://" + addr + " -> 127.0.0.1:1"; !strings.HasSuffix(got, want) {
		t.Errorf("logged %q, want it to end in %q", got, want)
	}
}

func TestRules_toolsnetH2PortTaken(t *testing.T) {
	t.Parallel()
	addr := toolsnetRulesListen(t, "127.0.0.1:0").Addr().String()
	out, code := toolsnetRulesExit(t, "-listen="+addr)
	if code != 1 || !strings.Contains(out, "listen tcp "+addr+": bind: ") || strings.Contains(out, "->") {
		t.Errorf("on a taken port: exit %d, %q; want exit 1 and the bind error only", code, out)
	}
}

// The request and the answer must both come through whole, over HTTP/2.
func TestRules_toolsnetH2Relay(t *testing.T) {
	t.Parallel()
	url, client := toolsnetRulesProxy(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("X-Saw", r.Method+" "+r.RequestURI+" "+r.Host)
		w.WriteHeader(http.StatusTeapot)
		w.Write(bytes.ToUpper(body))
	})
	res, err := client.Post(url+"/a%2Fb/c?x=1&y=%20z", "text/plain", strings.NewReader("body"))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if res.Proto != "HTTP/2.0" {
		t.Errorf("spoke %s, want HTTP/2.0", res.Proto)
	}
	// The site compares Host with Origin, so the visitor's Host has to survive.
	if got, want := res.Header.Get("X-Saw"), "POST /a%2Fb/c?x=1&y=%20z "+strings.TrimPrefix(url, "https://"); got != want {
		t.Errorf("the target saw %q, want %q", got, want)
	}
	if res.StatusCode != http.StatusTeapot || string(body) != "BODY" || err != nil {
		t.Errorf("answer %d %q, %v; want 418 \"BODY\"", res.StatusCode, body, err)
	}
}

// Two requests at once share one connection: the point of testing over HTTP/2.
func TestRules_toolsnetH2SharesOneConnection(t *testing.T) {
	t.Parallel()
	url, client := toolsnetRulesProxy(t, func(w http.ResponseWriter, r *http.Request) {
		w.(http.Flusher).Flush()
		if r.URL.Path == "/open" {
			<-r.Context().Done()
		}
	})
	var conns []string
	for _, path := range []string{"/open", "/second"} {
		ctx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
			GotConn: func(i httptrace.GotConnInfo) { conns = append(conns, i.Conn.LocalAddr().String()) },
		})
		req, _ := http.NewRequestWithContext(ctx, "GET", url+path, nil)
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		defer res.Body.Close()
	}
	if len(conns) != 2 || conns[0] != conns[1] {
		t.Errorf("two requests at once used connections %q, want the same one twice", conns)
	}
}

// Live progress needs each part passed on as it comes, not when the answer ends.
func TestRules_toolsnetH2StreamsAnswers(t *testing.T) {
	t.Parallel()
	more := make(chan struct{})
	url, client := toolsnetRulesProxy(t, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "first")
		w.(http.Flusher).Flush()
		select {
		case <-more:
			io.WriteString(w, "second")
		case <-r.Context().Done():
		}
	})
	res, err := client.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	first := make([]byte, 5)
	if _, err := io.ReadFull(res.Body, first); string(first) != "first" {
		t.Fatalf("while the target was still sending: %q, %v; want \"first\"", first, err)
	}
	close(more)
	if rest, err := io.ReadAll(res.Body); string(rest) != "second" || err != nil {
		t.Errorf("then %q, %v; want \"second\"", rest, err)
	}
}

// Stopping a test must stop the target from sending.
func TestRules_toolsnetH2CancelReachesTarget(t *testing.T) {
	t.Parallel()
	stopped := make(chan struct{})
	url, client := toolsnetRulesProxy(t, func(w http.ResponseWriter, r *http.Request) {
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(stopped)
	})
	ctx, cancel := context.WithCancel(t.Context())
	req, _ := http.NewRequestWithContext(ctx, "GET", url, nil)
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	cancel()
	select {
	case <-stopped:
	case <-time.After(20 * time.Second):
		t.Error("the target was still serving 20 s after the visitor left")
	}
}

// Browsers open WebSockets over HTTP/1.1, so that has to work here as well.
func TestRules_toolsnetH2WebSocketUpgrade(t *testing.T) {
	t.Parallel()
	url, _ := toolsnetRulesProxy(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Upgrade") != "websocket" {
			http.Error(w, "no upgrade", http.StatusBadRequest)
			return
		}
		c, rw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			return
		}
		defer c.Close()
		io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		line, _ := rw.ReadString('\n')
		io.WriteString(c, "echo "+line)
	})
	c, err := tls.Dial("tcp", strings.TrimPrefix(url, "https://"), toolsnetRulesTLS())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(20 * time.Second))
	io.WriteString(c, "GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	r := bufio.NewReader(c)
	res, err := http.ReadResponse(r, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("upgrade answered %s, want 101", res.Status)
	}
	io.WriteString(c, "ping\n")
	if got, err := r.ReadString('\n'); got != "echo ping\n" {
		t.Errorf("after the upgrade: %q, %v; want \"echo ping\\n\"", got, err)
	}
}

func TestRules_toolsnetH2OutlivesTargetOutage(t *testing.T) {
	t.Parallel()
	target := toolsnetRulesFreeAddr(t)
	addr, _ := toolsnetRulesStart(t, target)
	client := toolsnetRulesClient(t)
	get := func(when string, want int) {
		res, err := client.Get("https://" + addr)
		if err != nil {
			t.Fatalf("%s: %v", when, err)
		}
		res.Body.Close()
		if res.StatusCode != want {
			t.Errorf("%s: status %d, want %d", when, res.StatusCode, want)
		}
	}
	get("target down", http.StatusBadGateway)
	s := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })}
	go s.Serve(toolsnetRulesListen(t, target))
	t.Cleanup(func() { s.Close() })
	get("target up again", http.StatusNoContent)
}
