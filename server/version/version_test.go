package version

import (
	"runtime"
	"strings"
	"testing"
)

func TestVersion(t *testing.T) {
	const full = "f767f74b8e5d1c2a3948576f6e5d4c3b2a190807"
	defer func(c, d string) { Commit, Date = c, d }(Commit, Date)
	for _, tc := range []struct{ commit, date, text, day string }{
		{"", "", "development build", ""},
		{"", "2027-01-31", "development build", ""}, // a date alone is no version
		{full, "2027-01-31", "f767f74 from January 31, 2027", "2027-01-31"},
		{full, "", "f767f74", ""},
		{full, "yesterday", "f767f74", ""},
		{"abc", "2027-01-31", "abc from January 31, 2027", "2027-01-31"},
	} {
		Commit, Date = tc.commit, tc.date
		if Text() != tc.text || Day() != tc.day {
			t.Errorf("%q, %q: %q and %q, want %q and %q", tc.commit, tc.date, Text(), Day(), tc.text, tc.day)
		}
		if long := Long(); !strings.HasPrefix(long, tc.text) || !strings.Contains(long, tc.commit) || !strings.HasSuffix(long, runtime.Version()) {
			t.Errorf("%q: %q", tc.commit, long)
		}
	}
}
