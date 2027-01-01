//go:build darwin || linux

package main

import (
	"net"
	"net/netip"
	"sync"
	"time"
)

const (
	fullPacket = 1500 // bytes, the most on nearly every way through the internet
	fullTries  = 3    // one can get lost, and so can a router's word that it was too long
	fullEvery  = 700 * time.Millisecond
	fullWait   = 1500 * time.Millisecond
)

// fullPackets tries pings as long as this computer's connection takes, without being split. On
// some ways through a VPN or a provider they vanish, and nobody says that they were too long.
func (realProber) fullPackets() (lost, size int) {
	from, ok := wayOut(net.Dial)
	i := interfaceOf(from)
	if !ok || i == nil {
		return 0, 0
	}
	size = min(i.MTU, fullPacket) &^ 1
	return vanished(size, func(to netip.Addr, whole int) (ok, told bool) {
		r, told, err := exchange(to, plentySize, whole, fullWait)
		return err == nil && !r.expired, told || r.expired || err != nil && err != errNoReply
	}), size
}

// vanished counts the public services that answer short pings while every full one to them is lost
// without a word. `send` is a ping of that whole size, or a short one for 0.
func vanished(size int, send func(to netip.Addr, whole int) (ok, told bool)) (lost int) {
	if size < 1000 { // that isn't what this is about
		return 0
	}
	var short, long, told [len(publicServices)]int
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i, to := range publicServices {
		for try := range fullTries {
			for _, whole := range []int{0, size} {
				wg.Go(func() {
					time.Sleep(time.Duration(try) * fullEvery)
					ok, no := send(to, whole)
					mu.Lock()
					defer mu.Unlock()
					switch {
					case no:
						told[i]++
					case ok && whole == 0:
						short[i]++
					case ok:
						long[i]++
					}
				})
			}
		}
	}
	wg.Wait()
	for i := range publicServices {
		if short[i] > fullTries/2 && long[i] == 0 && told[i] == 0 {
			lost++
		}
	}
	return lost
}
