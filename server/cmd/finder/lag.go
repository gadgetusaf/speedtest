package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"sync"
	"time"
)

const (
	lagEvery  = 200 * time.Millisecond
	lagQuiet  = 50  // pings before the connection should get busy
	lagPings  = 300 // a minute
	lagWindow = 40  // the slowest 8 seconds are compared with the quiet ones
	// Many routers send only one reply a second to pings that ran out of steps.
	lagProvider = 5
)

var errStopped = errors.New("stopped before the end")

// showLag pings every step for a minute while the connection gets busy, and says
// where the delay builds up.
func showLag(ctx context.Context, p prober, out io.Writer) error {
	n := p.network()
	if n.offline {
		return errors.New("this computer has no network at all")
	}
	provider := 0
	var near [len(publicServices)]bool
	if !n.vpn {
		if x, ok := p.(nearer); ok {
			near, _ = x.near()
		}
		provider = p.findProvider(n.router)
	}
	service := -1
	for try := 0; service < 0; try++ {
		if try == 2*len(publicServices) {
			return errors.New("the internet doesn't answer pings, so there is nothing to compare")
		}
		if near[try%len(publicServices)] {
			continue // that answers at home, whatever the line does
		}
		if _, ok := p.public(try%len(publicServices), false); ok {
			service = try % len(publicServices)
		} else if ctx.Err() != nil {
			return errStopped
		}
	}

	fmt.Fprintln(out, "Measuring the quiet connection. Leave it alone for 10 seconds.")
	const unsent, lost = -2, -1
	steps := [3][]float64{}
	for i := range steps {
		steps[i] = slices.Repeat([]float64{unsent}, lagPings)
	}
	var wg sync.WaitGroup
	ask := func(step, at int, f func() (time.Duration, bool)) {
		steps[step][at] = lost
		wg.Go(func() {
			if rtt, ok := f(); ok {
				steps[step][at] = millis(rtt)
			}
		})
	}
	tick := time.NewTicker(lagEvery)
	defer tick.Stop()
	for i := range lagPings {
		if i == lagQuiet {
			fmt.Fprintln(out, "Now start a speed test, on any device at home. This takes 50 seconds.")
		}
		if n.router.IsValid() {
			ask(0, i, func() (time.Duration, bool) { return p.router(n.router, false) })
		}
		if provider > 0 && i%lagProvider == 0 {
			ask(1, i, func() (time.Duration, bool) { return p.step(provider) })
		}
		ask(2, i, func() (time.Duration, bool) { return p.public(service, false) })
		select {
		case <-ctx.Done():
			wg.Wait()
			return errStopped
		case <-tick.C:
		}
	}
	wg.Wait()

	answers := func(v []float64) []float64 {
		return slices.DeleteFunc(slices.Clone(v), func(x float64) bool { return x < 0 })
	}
	sent := func(v []float64) int {
		return len(v) - len(slices.DeleteFunc(slices.Clone(v), func(x float64) bool { return x != unsent }))
	}
	from, worst := lagQuiet, 0.0
	gone := false // for a while, too few pings came back to tell how slow they were
	for i := lagQuiet; i+lagWindow <= lagPings; i++ {
		if v := answers(steps[2][i : i+lagWindow]); len(v)*3 < lagWindow {
			gone = true
		} else if median(v) > worst {
			from, worst = i, median(v)
		}
	}
	var quiet, busy, added [3]float64
	var known [3]bool
	fmt.Fprintf(out, "\n%-10s %9s %9s %7s\n", "Ping", "Quiet", "Busiest", "Lost")
	for i, name := range []string{"Router", "Provider", "Internet"} {
		early, late := steps[i][:lagQuiet], steps[i][from:from+lagWindow]
		before, during := answers(early), answers(late)
		known[i] = len(before) > 0 && len(during) > 0 && len(before)*2 >= sent(early) && len(during)*3 >= sent(late)
		if !known[i] {
			fmt.Fprintf(out, "%-10s can't be measured\n", name)
			continue
		}
		quiet[i], busy[i] = median(before), median(during)
		added[i] = max(0, busy[i]-quiet[i])
		missing := 1 - float64(len(answers(steps[i])))/float64(sent(steps[i]))
		fmt.Fprintf(out, "%-10s %6.1f ms %6.1f ms %6.1f%%\n", name, quiet[i], busy[i], 100*missing)
	}
	fmt.Fprintln(out)
	switch {
	case !known[2]:
		fmt.Fprintln(out, "Too many pings to the internet got lost to say more.")
	case added[2] < slowBy && gone:
		// Pings that wait longer than a second count as lost, so this may be the worst delay of all.
		fmt.Fprintf(out, "Ping rose by %.0f ms at most in the pings that came back. That is little, but for a while most got lost. A very busy connection can do that, so this doesn't show that all is well.\n", added[2])
	case added[2] < slowBy:
		fmt.Fprintf(out, "Ping rose by %.0f ms at most. That is little, if the speed test ran during these 50 seconds.\n", added[2])
	default:
		judge := [2]bool{}
		for i := range judge { // routers may answer late just because they are busy
			judge[i] = known[i] && added[i] <= added[2]*1.25+10
		}
		p := locate(added[0], added[1], added[2], judge)
		fmt.Fprintf(out, "Ping rose by %.0f ms. %s\n", added[2], lagAdvice[p])
	}
	return nil
}

const queue = "Look for “Smart Queue” or “QoS” in your router's settings: it keeps big transfers from holding up everything else."

var lagAdvice = map[place]string{
	inHome:    "Most of it builds up between this computer and the router. Use a cable, or move closer to the router.",
	onTheLine: "Most of it builds up on the line to your provider. " + queue,
	afterHome: "Most of it builds up after your router. " + queue,
	homeLine:  "Most of it builds up at home or on the line to your provider; your router can't be measured. With a cable to the router, it is most likely the line. " + queue,
	farther:   "Most of it builds up in the provider's network or beyond, which nothing at home can change.",
	nowhere:   "It isn't clear where: it builds up in several places, or the steps on the way can't be measured.",
}
