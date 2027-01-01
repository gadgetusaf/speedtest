package main

import (
	"errors"
	"net/http"
	"net/netip"
	"strings"
	"time"
	"unicode/utf8"
)

// The block list keeps addresses that misuse the site from starting anything here.
// They can still read the page and its policy, which says whom to ask.

const (
	maxBlocks    = 1000
	maxBlockDays = 365
	maxReason    = 200
)

type block struct {
	Reason string    `json:"reason,omitempty"`
	From   time.Time `json:"from"`
	Until  time.Time `json:"until"`
}

type blocks struct{ *saved[block] }

func openBlocks(dir string) (*blocks, error) {
	s, err := openSaved[block](dir, "blocks.json")
	if err != nil {
		return nil, err
	}
	return &blocks{s}, nil
}

// toBlock is the range that one address stands for. Devices change the second half of their
// IPv6 address by themselves, so it is the /64, which the limits count as one visitor too.
// A range is meant as written, even a /128.
func toBlock(address string) netip.Prefix {
	address = strings.TrimSpace(address)
	p := readNetwork(address)
	if p.IsValid() && p.Addr().Is6() && !strings.Contains(address, "/") {
		p, _ = p.Addr().Prefix(64)
	}
	return p
}

func (b *blocks) add(address, reason string, days int, now time.Time) (netip.Prefix, error) {
	p := toBlock(address)
	reason = strings.TrimSpace(reason)
	switch {
	case !p.IsValid():
		return p, errors.New("that isn't an address or a range, such as 203.0.113.7 or 203.0.113.0/24")
	case p.Addr().Is4() && p.Bits() < 8 || p.Addr().Is6() && p.Bits() < 16:
		return p, errors.New("that range is so wide that it is probably a mistake")
	case days < 1 || days > maxBlockDays:
		return p, errors.New("a block lasts from 1 to 365 days")
	case utf8.RuneCountInString(reason) > maxReason:
		return p, errors.New("the reason can have at most 200 characters")
	}
	return p, b.change(func(m map[string]block) error {
		if _, old := m[p.String()]; !old && len(m) >= maxBlocks {
			return errors.New("the list is full: 1,000 blocks")
		}
		m[p.String()] = block{Reason: strings.ToValidUTF8(reason, ""), From: now.UTC(), Until: now.UTC().AddDate(0, 0, days)}
		return nil
	})
}

func (b *blocks) remove(p string) error {
	return b.change(func(m map[string]block) error { delete(m, p); return nil })
}

func (b *blocks) sweep(now time.Time) {
	if b != nil {
		b.drop(func(_ string, x block) bool { return !now.Before(x.Until) })
	}
}

// until says how long an address is blocked; zero if it isn't.
func (b *blocks) until(ip netip.Addr, now time.Time) (end time.Time) {
	if b == nil || !ip.IsValid() {
		return
	}
	for text, x := range b.now() {
		if p, err := netip.ParsePrefix(text); err == nil && p.Contains(ip) && now.Before(x.Until) && x.Until.After(end) {
			end = x.Until
		}
	}
	return
}

// refuseBlocked answers the request itself if its sender is blocked.
func (a *api) refuseBlocked(w http.ResponseWriter, r *http.Request) bool {
	if a.blocks == nil {
		return false
	}
	ip, _ := clientAddress(r, a.trustProxy)
	now := time.Now()
	end := a.blocks.until(ip, now)
	if end.IsZero() {
		return false
	}
	a.mu.Lock()
	a.refused["blocked"]++
	a.log.addRefused(a.visitor(r), "blocked", now)
	a.mu.Unlock()
	writeJSON(w, http.StatusForbidden, refusal{"blocked", int(end.Sub(now).Seconds()) + 1})
	return true
}

// unlessBlocked is for everything that a blocked visitor can't use.
func (a *api) unlessBlocked(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !a.refuseBlocked(w, r) {
			next(w, r)
		}
	}
}
