// Command h2proxy is an HTTPS proxy that speaks HTTP/2, like the ones many
// sites sit behind. It is a dev tool for checking accuracy, and its
// certificate is a published test one: never use it for anything else.
package main

import (
	"flag"
	"log"
	"net"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:9443", "address to listen on")
	target := flag.String("target", "127.0.0.1:8080", "address to forward to")
	flag.Parse()

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	s := httptest.NewUnstartedServer(httputil.NewSingleHostReverseProxy(&url.URL{Scheme: "http", Host: *target}))
	s.Listener.Close()
	s.Listener = ln
	s.EnableHTTP2 = true
	s.StartTLS()
	log.Printf("https://%s -> %s", *listen, *target)
	select {}
}
