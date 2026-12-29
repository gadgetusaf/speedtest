package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

// Transfers without WebSockets must end with their test too.
func TestGapsServerDeleteEndsTransfers(t *testing.T) {
	t.Run("download", func(t *testing.T) {
		c := serve(t, Config{}, nil)
		test := c.begin()
		res, err := http.Get(c.url + test + "/download?bytes=4294967296")
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		c.do("DELETE", test, nil)
		if n, err := io.Copy(io.Discard, res.Body); err == nil || n > 1<<30 {
			t.Errorf("%d bytes came after the test ended (%v)", n, err)
		}
	})
	t.Run("upload", func(t *testing.T) {
		c := serve(t, Config{}, nil)
		test := c.begin()
		conn, err := net.Dial("tcp", strings.TrimPrefix(c.url, "http://"))
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(5 * time.Second))
		fmt.Fprintf(conn, "POST %s/upload HTTP/1.1\r\nHost: x\r\nContent-Length: 4000000\r\n\r\nabc", test)
		for range 5000 { // until it has begun
			if c.reg.received.Load() == 3 {
				break
			}
			time.Sleep(time.Millisecond)
		}
		c.do("DELETE", test, nil)
		if b, err := io.ReadAll(conn); err != nil || len(b) > 0 {
			t.Errorf("the upload wasn't cut off: %q, %v", b, err)
		}
	})
	t.Run("a finished transfer leaves its connection usable", func(t *testing.T) {
		c := serve(t, Config{}, nil)
		for range 50 {
			test := c.begin()
			if status, _, _ := c.do("POST", test+"/upload", strings.NewReader("abc")); status != http.StatusNoContent {
				t.Fatalf("upload: %d", status)
			}
			c.do("DELETE", test, nil)
		}
	})
}
