package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

var loopback = netip.MustParseAddr("127.0.0.1")

const wanCommon = "urn:schemas-upnp-org:service:WANCommonInterfaceConfig:1"

// describing is a router's description, with its levels of devices.
func describing(kind, control string) string {
	return `<?xml version="1.0" encoding="ISO-8859-1"?>
<root xmlns="urn:schemas-upnp-org:device-1-0"><specVersion><major>1</major></specVersion>
<device><deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType><friendlyName>R` + "\xfc" + `ter</friendlyName>
<serviceList><service><serviceType>urn:schemas-upnp-org:service:Layer3Forwarding:1</serviceType><controlURL>/l3</controlURL></service></serviceList>
<deviceList><device><serviceList><service>
<serviceType>` + kind + `</serviceType><serviceId>x</serviceId><SCPDURL>/x.xml</SCPDURL><controlURL>` + control + `</controlURL></service></serviceList>
</device></deviceList></device></root>`
}

func saying(name, value string) string {
	return `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:R xmlns:u="` + wanCommon + `"><` + name + `>` + value + `</` + name + `></u:R></s:Body></s:Envelope>`
}

// fakeRouter answers on this computer only.
type fakeRouter struct {
	page   string
	answer func(action string) (status int, body string)
	mu     sync.Mutex
	asked  []string
}

func (f *fakeRouter) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	action := r.Header.Get("SOAPAction")
	f.mu.Lock()
	f.asked = append(f.asked, r.Method+" "+r.URL.Path+" "+strings.TrimPrefix(action, `"`+wanCommon+"#"))
	f.mu.Unlock()
	if r.Method == http.MethodGet {
		io.WriteString(w, f.page)
		return
	}
	_, action, _ = strings.Cut(strings.Trim(action, `"`), "#")
	status, body := f.answer(action)
	w.WriteHeader(status)
	io.WriteString(w, body)
}

func plainRouter(down, up string) func(string) (int, string) {
	return func(action string) (int, string) {
		switch action {
		case "GetTotalBytesReceived":
			return 200, saying("NewTotalBytesReceived", down)
		case "GetTotalBytesSent":
			return 200, saying("NewTotalBytesSent", up)
		}
		return 500, saying("errorCode", "401")
	}
}

// ssdp answers searches. It sends so many answers that nobody has to wait for more.
func ssdp(t *testing.T, answers ...string) netip.AddrPort {
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: loopback.AsSlice()})
	if err != nil {
		t.Skip("no UDP here: ", err)
	}
	t.Cleanup(func() { c.Close() })
	go func() {
		buf := make([]byte, 2000)
		_, from, err := c.ReadFromUDPAddrPort(buf)
		if err != nil || !strings.Contains(string(buf), "M-SEARCH * HTTP/1.1\r\n") {
			return
		}
		for i := range maxAnswers {
			c.WriteToUDPAddrPort([]byte(answers[i%len(answers)]), from)
		}
	}()
	return c.LocalAddr().(*net.UDPAddr).AddrPort()
}

func located(link string) string {
	return "HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=120\r\nEXT:\r\nLOCATION: " + link + "\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n"
}

func TestReadsTheRoutersCounter(t *testing.T) {
	fritz := func(action string) (int, string) {
		if action != "GetAddonInfos" {
			return 500, ""
		}
		return 200, strings.Replace(saying("NewX_AVM_DE_TotalBytesReceived64", "5000000000"), "</u:R>", "<NewX_AVM_DE_TotalBytesSent64>7</NewX_AVM_DE_TotalBytesSent64><NewTotalBytesReceived>705032704</NewTotalBytesReceived></u:R>", 1)
	}
	for name, c := range map[string]struct {
		kind     string
		answer   func(string) (int, string)
		down, up uint64
		wide     bool
	}{
		"usual":        {wanCommon, plainRouter("123", " 456\n"), 123, 456, false},
		"version 2":    {strings.TrimSuffix(wanCommon, "1") + "2", plainRouter("123", "456"), 123, 456, false},
		"beyond 4 GB":  {wanCommon, plainRouter("123456789012", "0"), 123456789012, 0, false},
		"signed":       {wanCommon, plainRouter("-2", "1"), 1<<32 - 2, 1, false},
		"with 64 bits": {wanCommon, fritz, 5_000_000_000, 7, true},
	} {
		t.Run(name, func(t *testing.T) {
			f := &fakeRouter{page: describing(c.kind, "/control?a=1&amp;b=2"), answer: c.answer}
			s := httptest.NewServer(f)
			defer s.Close()
			got, err := findCounterAt(t.Context(), loopback, ssdp(t, "nonsense", located("http://evil.example/x"), located(s.URL+"/desc.xml")))
			if err != nil {
				t.Fatalf("%v, asked %q", err, f.asked)
			}
			down, up, wide, err := got.read(t.Context())
			if err != nil || down != c.down || up != c.up || wide != c.wide {
				t.Errorf("%d, %d, %v, %v", down, up, wide, err)
			}
			for _, a := range f.asked {
				if !strings.HasPrefix(a, "GET /desc.xml") && !strings.Contains(a, "Get") {
					t.Errorf("did more than read: %q", a)
				}
			}
		})
	}
}

// Someone else at home may answer in the router's place.
func TestOthersCantBeTheRouter(t *testing.T) {
	f := &fakeRouter{page: describing(wanCommon, "/c"), answer: plainRouter("1", "2")}
	s := httptest.NewServer(f)
	defer s.Close()
	// The answers come from 127.0.0.1, which isn't the router here.
	if pages := search(t.Context(), netip.MustParseAddr("127.0.0.2"), []netip.AddrPort{ssdp(t, located("http://127.0.0.2:1/"))}); len(pages) != 0 {
		t.Errorf("listened to someone else: %v", pages)
	}
	for _, router := range []string{"8.8.8.8", "100.64.0.1", "fe80::1"} {
		if _, err := findCounterAt(t.Context(), netip.MustParseAddr(router)); err != errNoCounter {
			t.Errorf("asked %s: %v", router, err)
		}
	}
	if len(f.asked) != 0 {
		t.Errorf("asked %q", f.asked)
	}
}

func TestLinksStayOnTheRouter(t *testing.T) {
	router := netip.MustParseAddr("192.168.1.1")
	base, _ := url.Parse("http://192.168.1.1:5000/a/b.xml")
	for link, want := range map[string]string{
		"http://192.168.1.1/x":           "http://192.168.1.1:80/x",
		"http://192.168.1.1:49152/x":     "http://192.168.1.1:49152/x",
		"/c":                             "http://192.168.1.1:5000/c",
		"c":                              "http://192.168.1.1:5000/a/c",
		"":                               "http://192.168.1.1:5000/a/b.xml",
		"https://192.168.1.1/x":          "",
		"http://192.168.1.2/x":           "",
		"//192.168.1.2/x":                "",
		"http://192.168.1.1@evil.com/":   "",
		"http://me@192.168.1.1/":         "",
		"http://192.168.1.1.evil.com/":   "",
		"http://router/":                 "",
		"http://[::ffff:192.168.1.1]/":   "",
		"file:///etc/passwd":             "",
		"http://192.168.1.1:80 \r\nX: y": "",
	} {
		got, err := onRouter(base, link, router)
		if want == "" && err == nil || want != "" && (err != nil || got.String() != want) {
			t.Errorf("%q: %v, %v", link, got, err)
		}
	}
	if u := readAnswer([]byte("HTTP/1.1 200 OK\r\n\r\n"), router); u != nil {
		t.Errorf("no link: %v", u)
	}
	if u := readAnswer([]byte(strings.Replace(located("http://192.168.1.1/x"), "200", "404", 1)), router); u != nil {
		t.Errorf("an error: %v", u)
	}
}

func TestHostileDescriptions(t *testing.T) {
	var elsewhere int
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { elsewhere++ }))
	defer other.Close()
	here, _ := url.Parse(other.URL)
	good := describing(wanCommon, "/c")
	for name, page := range map[string]string{
		"nothing":               "",
		"no XML":                "hello",
		"another service":       describing("urn:schemas-upnp-org:service:WANIPConnection:1", "/c"),
		"a name like it":        describing(wanCommon+"0", "/c"),
		"control elsewhere":     describing(wanCommon, "http://192.168.77.77:"+here.Port()+"/c"),
		"control by name":       describing(wanCommon, "http://localhost:"+here.Port()+"/c"),
		"far too deep":          strings.Repeat("<a>", 1000) + good,
		"far too long":          "<!--" + strings.Repeat("x", routerPage) + "-->" + good,
		"a file":                `<!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/hosts">]><root><service><serviceType>` + wanCommon + `</serviceType><controlURL>&x;</controlURL></service></root>`,
		"words that multiply":   `<!DOCTYPE r [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]><root><service><serviceType>&b;</serviceType><controlURL>/c</controlURL></service></root>`,
		"type and link apart":   `<root><service><serviceType>` + wanCommon + `</serviceType></service><service><controlURL>/c</controlURL></service></root>`,
		"link outside of it":    `<root><controlURL>/c</controlURL><service><serviceType>` + wanCommon + `</serviceType></service></root>`,
		"cut off before a link": strings.Split(good, "<serviceId>x")[0],
	} {
		t.Run(name, func(t *testing.T) {
			f := &fakeRouter{page: page, answer: plainRouter("1", "2")}
			s := httptest.NewServer(f)
			defer s.Close()
			u, _ := url.Parse(s.URL + "/d")
			client := onlyTo(loopback)
			c, err := describe(t.Context(), client, loopback, u)
			// A link may be odd and still be on the router; then it answers nothing useful.
			if err == nil && name != "a file" {
				t.Errorf("took %+v", c)
			}
			if err == nil && c.control.Hostname() != "127.0.0.1" {
				t.Errorf("leads to %s", c.control)
			}
		})
	}
	if elsewhere != 0 {
		t.Error("went elsewhere")
	}
	// A base that leads away is ignored, and one on the router counts.
	for base, want := range map[string]string{"http://192.168.77.77/": "http://127.0.0.1:", "http://127.0.0.1:7/": "http://127.0.0.1:7/c"} {
		s := httptest.NewServer(&fakeRouter{page: strings.Replace(good, "<specVersion>", "<URLBase>"+base+"</URLBase><specVersion>", 1)})
		u, _ := url.Parse(s.URL + "/d")
		if c, err := describe(t.Context(), onlyTo(loopback), loopback, u); err != nil || !strings.HasPrefix(c.control.String(), want) {
			t.Errorf("base %s: %+v, %v", base, c, err)
		}
		s.Close()
	}
}

func TestHostileCounters(t *testing.T) {
	for name, answer := range map[string]func(string) (int, string){
		"errors":       func(string) (int, string) { return 500, saying("NewTotalBytesReceived", "1") },
		"nothing":      func(string) (int, string) { return 200, "" },
		"no number":    plainRouter("many", "1"),
		"below zero":   plainRouter("1", "-99999999999"),
		"too large":    plainRouter("99999999999999999999999", "1"),
		"another name": func(string) (int, string) { return 200, saying("NewTotalPacketsReceived", "1") },
		"endless": func(string) (int, string) {
			return 200, strings.Repeat(" ", routerAnswer) + saying("NewTotalBytesReceived", "1")
		},
		"a redirect": func(string) (int, string) { return 307, saying("NewTotalBytesReceived", "1") },
	} {
		s := httptest.NewServer(&fakeRouter{answer: answer})
		u, _ := url.Parse(s.URL + "/c")
		c := &routerCounter{client: onlyTo(loopback), control: u, kind: wanCommon}
		if err := c.choose(t.Context()); err == nil {
			down, up, _, _ := c.read(t.Context())
			t.Errorf("%s: read %d and %d", name, down, up)
		}
		s.Close()
	}
}

func TestTheClientOnlyReachesTheRouter(t *testing.T) {
	reached := false
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/moved" {
			reached = true
		}
		http.Redirect(w, r, "/moved", http.StatusFound)
	}))
	defer s.Close()
	for _, address := range []string{strings.Replace(s.URL, "127.0.0.1", "localhost", 1), s.URL} {
		client := onlyTo(loopback)
		if strings.Contains(address, "127") {
			address += "/start"
		}
		req, _ := http.NewRequest("GET", address, nil)
		if _, err := answer(client, req, 100); err == nil {
			t.Errorf("%s: got an answer", address)
		}
	}
	if reached {
		t.Error("followed a redirect")
	}
}

// A router that never finishes its answer takes 3 seconds at most.
func TestASlowRouter(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := httptest.NewTestServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			for r.Context().Err() == nil {
				fmt.Fprint(w, " ")
				w.(http.Flusher).Flush()
				time.Sleep(time.Second)
			}
		}))
		client := onlyTo(loopback)
		client.Transport.(*http.Transport).DialContext = s.Client().Transport.(*http.Transport).DialContext
		begun := time.Now()
		req, _ := http.NewRequestWithContext(context.Background(), "GET", "http://127.0.0.1/", nil)
		if _, err := answer(client, req, 1000); err == nil || time.Since(begun) > routerWait+time.Second {
			t.Errorf("%v after %s", err, time.Since(begun))
		}
	})
}
