package main

import (
	"bytes"
	"html/template"
	"io/fs"
	"net/http"
	"strings"
	"sync"
)

// privacyPage fills in the policy built from web/privacy.html, so that what it
// says follows from how this server is set up.
func privacyPage(static fs.FS, c Config) http.Handler {
	text, err := fs.ReadFile(static, "privacy.html")
	if err != nil {
		return http.NotFoundHandler() // the page hasn't been built
	}
	link := ""
	if strings.HasPrefix(c.Contact, "https://") {
		link = c.Contact
	} else if strings.Contains(c.Contact, "@") {
		link = "mailto:" + c.Contact
	}
	keeps, addresses := "", ""
	if c.Log != nil {
		keeps, addresses = c.Log.period(), c.Log.form
	}
	linkDays := ""
	if c.Links != nil {
		linkDays = daysText(c.Links.days)
	}
	t := template.Must(template.New("privacy").Parse(string(text)))
	// What is left from other settings goes while the server runs, and the policy must follow.
	type left struct{ older, named, links bool }
	now := func() left {
		return left{c.Log != nil && c.Log.mayHoldOlder(), c.Names != nil && len(c.Names.ranges()) > 0, c.OldLinks != nil && len(c.OldLinks.now()) > 0}
	}
	fill := func(has left) asset {
		var page bytes.Buffer
		if err := t.Execute(&page, map[string]any{
			"OlderAddresses": has.older, "Names": has.named, "OldLinks": has.links,
			"Name": c.SiteName, "Named": c.SiteName != defaultName, "Operator": c.Operator, "Contact": c.Contact, "ContactLink": link, "Hosting": c.Hosting, "PerHour": c.PerHour, "PerVisitor": c.VisitorBytes > 0,
			"Proxied": c.TrustProxy, "ProxyLogs": c.ProxyLogs,
			"LongTest": c.LongTest, "LinkDays": linkDays, "Homes": c.Homes != nil, "HomeMessages": c.Homes != nil && c.Homes.push != nil, "Blocks": c.Blocks != nil, "LogDays": keeps, "LogAddresses": addresses,
		}); err != nil {
			panic(err)
		}
		return newAsset("text/html; charset=utf-8", page.Bytes())
	}
	var mu sync.Mutex
	has := now()
	a := fill(has)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		if is := now(); is != has {
			has, a = is, fill(is)
		}
		page := a
		mu.Unlock()
		page.serve(w, r, cacheAsk)
	})
}
