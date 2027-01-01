// Package version says which version a program is, for the server and the finder alike.
package version

import (
	"runtime"
	"time"
)

// Set when the published programs are built, with
//
//	-ldflags "-X speedtest/version.Commit=... -X speedtest/version.Date=..."
//
// The date is the commit's, such as 2027-01-31, as the same commit is built again every week.
// Without them, nothing is claimed.
var Commit, Date string

// Text is the version in a few words.
func Text() string {
	if Commit == "" {
		return "development build"
	}
	text := Commit[:min(7, len(Commit))]
	if day, err := time.Parse(time.DateOnly, Date); err == nil {
		text += " from " + day.Format("January 2, 2006")
	}
	return text
}

// Long also has the commit's full number, which is what it takes to go back to a version,
// and the Go it was built with, which is what the weekly builds renew.
func Long() string {
	text := Text()
	if Commit != "" {
		text += ", commit " + Commit
	}
	return text + ", built with " + runtime.Version()
}

// Day is the commit's date as it was given. Empty if this is a development build.
func Day() string {
	if _, err := time.Parse(time.DateOnly, Date); err != nil || Commit == "" {
		return ""
	}
	return Date
}
