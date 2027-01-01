package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"path"
	"strings"
	"time"
)

type asset struct {
	kind, tag string
	plain     []byte
	zipped    []byte // nil if compressing doesn't help
	brotli    []byte // smaller still, made when the page is built; nil if there is none
}

// newAsset compresses a file once, so that no visitor waits for it.
func newAsset(kind string, data []byte) asset {
	a := asset{kind: kind, tag: fmt.Sprintf("%x", sha256.Sum256(data))[:16], plain: data}
	if a.kind == "" {
		a.kind = http.DetectContentType(data)
	}
	var b bytes.Buffer
	z, _ := gzip.NewWriterLevel(&b, gzip.BestCompression)
	z.Write(data)
	z.Close()
	if b.Len() < len(data) {
		a.zipped = b.Bytes()
	}
	return a
}

// serve answers with the file, or with 304 if the browser still has it.
func (a asset) serve(w http.ResponseWriter, r *http.Request, cache string) {
	h := w.Header()
	h.Set("Content-Type", a.kind)
	h.Set("Vary", "Accept-Encoding")
	h.Set("Cache-Control", cache)
	body, tag := a.plain, a.tag
	if a.brotli != nil && accepts(r, "br") {
		h.Set("Content-Encoding", "br")
		body, tag = a.brotli, a.tag+"-br"
	} else if a.zipped != nil && acceptsGzip(r) {
		h.Set("Content-Encoding", "gzip")
		body, tag = a.zipped, a.tag+"-gz"
	}
	h.Set("ETag", `"`+tag+`"`)
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(body))
}

// brotliEnd ends the name of a file that vite.config.ts compressed, as Go has nothing for that.
const brotliEnd = ".br"

const (
	cacheForever = "public, max-age=31536000, immutable" // the name changes with the content
	cacheAsk     = "no-cache"                            // keep it, but ask if it changed
)

// assets serves the built page.
func assets(files fs.FS, c Config) http.Handler {
	all := map[string]asset{}
	add := func(name, kind string, data, small []byte) {
		if path.Base(name) == "index.html" {
			name = strings.TrimSuffix(name, "index.html")
		}
		a := newAsset(kind, data)
		if len(small) > 0 {
			a.brotli = small
		}
		all["/"+name] = a
	}
	err := fs.WalkDir(files, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || strings.HasPrefix(path.Base(name), ".") || path.Ext(name) == brotliEnd {
			return err
		}
		data, err := fs.ReadFile(files, name)
		if err != nil {
			return err
		}
		small, err := fs.ReadFile(files, name+brotliEnd)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		switch name {
		case "index.html":
			data, small = brandPage(data, c), nil
		case "icon.svg":
			data, small = iconSVG(data, c.Accent), nil
		}
		add(name, mime.TypeByExtension(path.Ext(name)), data, small)
		return nil
	})
	if err != nil {
		log.Fatal(err)
	}
	add("site.webmanifest", "application/manifest+json", webManifest(c), nil)
	for _, size := range []int{180, 192, 512} {
		add(fmt.Sprintf("icon-%d.png", size), "image/png", iconPNG(size, c.Accent), nil)
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a, ok := all[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		cache := cacheAsk
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			cache = cacheForever
		}
		a.serve(w, r, cache)
	})
}

func acceptsGzip(r *http.Request) bool { return accepts(r, "gzip") }

// accepts says if the browser can read this way of compressing.
func accepts(r *http.Request, coding string) bool {
	for part := range strings.SplitSeq(strings.Join(r.Header.Values("Accept-Encoding"), ","), ",") {
		name, q, _ := strings.Cut(strings.TrimSpace(part), ";")
		if strings.EqualFold(strings.TrimSpace(name), coding) {
			return strings.Trim(strings.NewReplacer(" ", "", "\t", "", "Q", "q").Replace(q), "0.") != "q="
		}
	}
	return false
}
