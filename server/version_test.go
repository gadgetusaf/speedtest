package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"testing/fstest"

	"speedtest/version"
)

func TestVersionIsForTheOwnerOnly(t *testing.T) {
	defer func(c, d string) { version.Commit, version.Date = c, d }(version.Commit, version.Date)
	public, tests := newHandler(fstest.MapFS{"index.html": {Data: []byte("<title>Speed test</title>")}}, Config{})
	private := privateHandler(tests, "x")
	answer := func(h http.Handler, method, path string) string {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, path, nil))
		return fmt.Sprint(w.Header(), w.Body)
	}
	const commit = "f767f74b8e5d1c2a3948576f6e5d4c3b2a190807"
	version.Commit, version.Date = commit, "2027-01-31"
	for path, wants := range map[string][]string{
		"/":        {"f767f74 from January 31, 2027", "<td>" + commit + "</td>", "<td>" + runtime.Version() + "</td>"},
		"/metrics": {fmt.Sprintf("speedtest_build_info{revision=%q,date=\"2027-01-31\",goversion=%q} 1\n", commit, runtime.Version())},
	} {
		got := answer(private, "GET", path)
		for _, want := range wants {
			if !strings.Contains(got, want) {
				t.Errorf("%s lacks %s:\n%s", path, want, got)
			}
		}
	}
	for _, at := range []string{"GET /", "GET /healthz", "GET /nothing", "GET /metrics", "POST /api/test", "GET /api/home"} {
		method, path, _ := strings.Cut(at, " ")
		if got := answer(public, method, path); strings.Contains(got, commit[:7]) || strings.Contains(got, runtime.Version()) {
			t.Errorf("%s tells the version:\n%s", at, got)
		}
	}

	version.Commit, version.Date = "", ""
	if got := answer(private, "GET", "/"); !strings.Contains(got, "development build") || strings.Contains(got, "Full number") {
		t.Errorf("without a version:\n%s", got)
	}
	if got := answer(private, "GET", "/metrics"); !strings.Contains(got, `{revision="unknown",date="",goversion=`) {
		t.Errorf("without a version:\n%s", got)
	}
}

func TestStatusPageCanStandStill(t *testing.T) {
	h := privateHandler(newRegistry(Limits{}), "x")
	get := func(path string) string {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w.Body.String()
	}
	if page := get("/"); !strings.Contains(page, `http-equiv="refresh"`) || !strings.Contains(page, `<a href="/?still">Stop refreshing</a>`) {
		t.Errorf("no way to stop it:\n%s", page)
	}
	page := get("/?still")
	if strings.Contains(page, `http-equiv="refresh"`) || strings.Contains(page, "This page refreshes") {
		t.Errorf("it still refreshes:\n%s", page)
	}
	for _, want := range []string{"This page stays as it was at ", `<a href="/">Refresh every 15 seconds</a>`, `<a href="/?still" aria-current="page">`} {
		if !strings.Contains(page, want) {
			t.Errorf("lacks %s:\n%s", want, page)
		}
	}
}
