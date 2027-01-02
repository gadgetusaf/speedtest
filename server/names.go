package main

import (
	"errors"
	"log"
	"net/netip"
	"os"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Names for addresses, and notes on single tests, for the owner's pages only.

const (
	maxNames   = 5000
	maxLabel   = 40
	maxNote    = 500
	namePrefix = "address "
	notePrefix = "note "
	namesFile  = "names.json"
	rescueDays = 7 // to save names out of a damaged file
)

type label struct {
	Text string `json:"text"`
	Day  string `json:"day,omitempty"` // of the test, for notes, which go when it does
}

type names struct{ *saved[label] }

func openNames(dir string) (*names, error) {
	s, err := openSaved[label](dir, namesFile)
	if err != nil {
		return nil, err
	}
	return &names{s}, nil
}

// keepDamaged gives the owner a while to save names out of a file that was just set aside. Names
// have no end, so unlike with blocks and links, they aren't over because the file is old.
func (n *names) keepDamaged(now time.Time, days int) {
	path := n.path + ".damaged"
	days = max(1, days) // as sweepData counts
	f, err := os.Stat(path)
	if err != nil {
		return
	}
	last := f.ModTime()
	if least := now.UTC().AddDate(0, 0, rescueDays-days); last.Before(least) {
		if os.Chtimes(path, least, least) != nil {
			return
		}
		last = least
	}
	log.Printf("%s may still have names that you gave. It is deleted on %s", path, last.UTC().AddDate(0, 0, days).Format(time.DateOnly))
}

// set saves a text, or deletes it if it is empty.
func (n *names) set(key string, l label) error {
	return n.change(func(m map[string]label) error {
		if l.Text == "" {
			delete(m, key)
			return nil
		}
		if _, old := m[key]; !old && len(m) >= maxNames {
			return errors.New("there are too many names and notes; delete some first")
		}
		m[key] = l
		return nil
	})
}

func (n *names) setName(address, text string) error {
	p := readNetwork(strings.TrimSpace(address))
	if !p.IsValid() {
		return errors.New("that isn't an address or a range")
	}
	text = strings.Join(strings.Fields(strings.ToValidUTF8(text, "")), " ")
	if utf8.RuneCountInString(text) > maxLabel || strings.ContainsFunc(text, unicode.IsControl) {
		return errors.New("a name is one line of at most 40 characters")
	}
	if readNetwork(text).IsValid() {
		return errors.New("a name can't be an address itself, or searches would mix them up")
	}
	key := namePrefix + p.String()
	if text != "" {
		return n.set(key, label{Text: text})
	}
	return n.change(func(m map[string]label) error {
		if _, ok := m[key]; !ok { // its name may be that of a range around it, which stays
			return errors.New(plainRange(p) + " has no name of its own to delete")
		}
		delete(m, key)
		return nil
	})
}

// plainRange writes a single address without the length of its range.
func plainRange(p netip.Prefix) string {
	if p.IsSingleIP() {
		return p.Addr().String()
	}
	return p.String()
}

func (n *names) setNote(r record, text string) error {
	text = strings.TrimSpace(strings.ToValidUTF8(text, ""))
	if utf8.RuneCountInString(text) > maxNote {
		return errors.New("a note can have at most 500 characters")
	}
	return n.set(notePrefix+r.ID, label{text, r.Start.UTC().Format("2006-01-02")})
}

func (n *names) note(id string) string { return n.now()[notePrefix+id].Text }

// forget deletes the notes of tests that are gone, and the name of an address.
func (n *names) forget(ids map[string]bool, address string) error {
	name := ""
	if p := readNetwork(address); p.IsValid() {
		name = namePrefix + p.String()
	}
	return n.change(func(m map[string]label) error {
		delete(m, name)
		for id := range ids {
			delete(m, notePrefix+id)
		}
		return nil
	})
}

// sweep deletes the notes of days that are no longer kept.
func (n *names) sweep(oldest string) {
	n.drop(func(k string, l label) bool { return strings.HasPrefix(k, notePrefix) && l.Day < oldest })
}

type namedRange struct {
	Range netip.Prefix
	Name  string
}

func (n *names) ranges() (rs []namedRange) {
	for k, l := range n.now() {
		if text, ok := strings.CutPrefix(k, namePrefix); ok {
			if p, err := netip.ParsePrefix(text); err == nil {
				rs = append(rs, namedRange{p, l.Text})
			}
		}
	}
	return rs
}

// rangeOf finds the range that gives an address its name: the narrowest one wins.
func rangeOf(rs []namedRange, address string) (found namedRange) {
	best := -1
	if p := readNetwork(address); p.IsValid() {
		for _, r := range rs {
			if r.Range.Bits() > best && r.Range.Bits() <= p.Bits() && r.Range.Contains(p.Addr()) {
				best, found = r.Range.Bits(), r
			}
		}
	}
	return found
}

// namer returns a lookup by address that remembers its answers, for long lists.
func (n *names) namer() func(string) string {
	rs := n.ranges()
	known := map[string]string{}
	return func(address string) string {
		name, ok := known[address]
		if ok || address == "" {
			return name
		}
		name = rangeOf(rs, address).Name
		known[address] = name
		return name
	}
}
