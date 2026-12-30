package main

import (
	"embed"
	"errors"
	"io/fs"
	"path"
)

// The page for tests inside the home. "npm run build:home" puts it here; without that
// there is only a placeholder, and the finder says so.
//
//go:embed all:home
var homeEmbedded embed.FS

var errNoPage = errors.New("this build has no page for this; use a finder from the downloads, or run \"npm run build:home\" before building it")

var homeKinds = map[string]string{
	".html": "text/html; charset=utf-8",
	".js":   "text/javascript; charset=utf-8",
	".css":  "text/css; charset=utf-8",
	".svg":  "image/svg+xml",
}

// homeFiles is everything the finder ever sends besides test data, by its address. Nothing
// else can be asked for, so there are no paths to go wrong.
func homeFiles() (map[string][]byte, error) {
	files := map[string][]byte{}
	err := fs.WalkDir(homeEmbedded, "home", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || homeKinds[path.Ext(name)] == "" {
			return err
		}
		files[name[len("home"):]], err = homeEmbedded.ReadFile(name)
		return err
	})
	if err != nil || files["/index.html"] == nil {
		return nil, errNoPage
	}
	files["/"] = files["/index.html"]
	delete(files, "/index.html")
	return files, nil
}
