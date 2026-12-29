// Command throttle is a TCP proxy that imitates a slower, more distant link.
// Every connection shares one bandwidth limit per direction. It is a dev tool
// for checking accuracy. It relays TCP, so it cannot drop packets; -rough only
// imitates the stalls that loss causes.
package main

import (
	"flag"
	"log"
	"math"
	"math/rand/v2"
	"net"
	"sync"
	"time"
)

type limiter struct {
	mu   sync.Mutex
	next time.Time
	rate float64 // bytes per second

	// rough makes the rate swing by 50% every second and cut out for 300 ms
	// every 2 s. The cycles are fixed so that separate runs are comparable.
	rough bool
}

// chunkSize is about 1 ms of data, from one packet up to 16 KB. Bigger chunks
// on a slow link would add queueing delay of their own.
func (l *limiter) chunkSize() int {
	return min(max(int(l.rate/1000), 1460), 16<<10)
}

// reserve returns when n bytes will have finished crossing the link.
func (l *limiter) reserve(n int) time.Time {
	l.mu.Lock()
	defer l.mu.Unlock()
	// Allow a few ms of catch-up so late timers don't lower the average rate.
	if floor := time.Now().Add(-5 * time.Millisecond); l.next.Before(floor) {
		l.next = floor
	}
	rate := l.rate
	if l.rough {
		const cycle, outage = 2 * time.Second, 300 * time.Millisecond
		if into := time.Duration(l.next.UnixNano()) % cycle; into < outage {
			l.next = l.next.Add(outage - into)
		}
		seconds := float64(l.next.UnixNano()%int64(time.Second)) / float64(time.Second)
		rate *= 1 + 0.5*math.Sin(2*math.Pi*seconds)
	}
	l.next = l.next.Add(time.Duration(float64(n) / rate * float64(time.Second)))
	return l.next
}

type packet struct {
	data []byte
	due  time.Time
}

// pipe relays one direction. bloat is how much data, in time, the link will
// queue before it pushes back: everything sent waits behind it, pings included.
func pipe(dst, src net.Conn, l *limiter, delay, bloat time.Duration) {
	queue := make(chan packet, 8192)
	go func() {
		defer close(queue)
		for {
			buf := make([]byte, l.chunkSize())
			n, err := src.Read(buf)
			if n > 0 {
				if l.rough && rand.Float64() < float64(n)/(2<<20) {
					// Like a TCP retransmission timeout: this connection freezes,
					// about once per 2 MB, while the others carry on.
					time.Sleep(200 * time.Millisecond)
				}
				sent := l.reserve(n)
				time.Sleep(time.Until(sent) - bloat)
				// During catch-up, sent can be in the past.
				if now := time.Now(); sent.Before(now) {
					sent = now
				}
				queue <- packet{buf[:n], sent.Add(delay)}
			}
			if err != nil {
				return
			}
		}
	}()
	var failed bool
	for p := range queue {
		if failed {
			continue
		}
		time.Sleep(time.Until(p.due))
		if _, err := dst.Write(p.data); err != nil {
			failed = true
			src.Close()
		}
	}
	if c, ok := dst.(*net.TCPConn); ok {
		c.CloseWrite()
	}
}

func main() {
	listen := flag.String("listen", "127.0.0.1:9080", "address to listen on")
	target := flag.String("target", "127.0.0.1:8080", "address to forward to")
	down := flag.Float64("down", 100, "download limit in Mbps")
	up := flag.Float64("up", 20, "upload limit in Mbps")
	rtt := flag.Duration("rtt", 20*time.Millisecond, "added round-trip time")
	rough := flag.Bool("rough", false, "unstable link: swinging rate, outages and stalled connections")
	bloat := flag.Duration("bloat", 0, "queueing delay when the link is full")
	flag.Parse()
	if !(*down > 0 && *up > 0) { // also catches NaN
		log.Fatal("-down and -up must be above 0")
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	downLimit := &limiter{rate: *down * 1e6 / 8, rough: *rough}
	upLimit := &limiter{rate: *up * 1e6 / 8, rough: *rough}
	log.Printf("%s -> %s: %g down / %g up Mbps, %v RTT", *listen, *target, *down, *up, *rtt)
	for {
		client, err := ln.Accept()
		if err != nil {
			log.Fatal(err)
		}
		go func() {
			defer client.Close()
			server, err := net.Dial("tcp", *target)
			if err != nil {
				log.Print(err)
				return
			}
			defer server.Close()
			var wg sync.WaitGroup
			wg.Go(func() { pipe(server, client, upLimit, *rtt/2, *bloat) })
			wg.Go(func() { pipe(client, server, downLimit, *rtt/2, *bloat) })
			wg.Wait()
		}()
	}
}
