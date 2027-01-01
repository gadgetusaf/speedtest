package main

import (
	"bytes"
	"html/template"
	"io/fs"
	"net/http"
	"strings"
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
	var page bytes.Buffer
	t := template.Must(template.New("privacy").Parse(string(text)))
	if err := t.Execute(&page, map[string]any{
		"Name": c.SiteName, "Named": c.SiteName != defaultName, "Operator": c.Operator, "Contact": c.Contact, "ContactLink": link, "Hosting": c.Hosting, "PerHour": c.PerHour, "PerVisitor": c.VisitorBytes > 0,
		"Proxied": c.TrustProxy, "ProxyLogs": c.ProxyLogs,
		"LinkDays": linkDays, "Homes": c.Homes != nil, "HomeMessages": c.Homes != nil && c.Homes.push != nil, "Blocks": c.Blocks != nil, "LogDays": keeps, "LogAddresses": addresses,
	}); err != nil {
		panic(err)
	}
	a := newAsset("text/html; charset=utf-8", page.Bytes())
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { a.serve(w, r, cacheAsk) })
}
