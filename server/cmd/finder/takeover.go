package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// stillRuns says so if another finder runs in the folder that adopt would take from. It comes
// before anything is changed: what is left behind now can't be taken along later, once the
// installed finder has results of its own.
func stillRuns(from string) error {
	if info, err := os.Lstat(from); from == "" || err != nil || !info.IsDir() || !running(from) {
		return nil
	}
	return fmt.Errorf("another finder is running in %s. Stop it first, and then install again. Nothing was changed", from)
}

// adopt moves what the installed finder doesn't have yet from the folder of one that ran
// without admin rights. Results and each kind of setting go together. An administrator's
// program reads someone else's folder here, so links aren't followed. The files are copied
// and then deleted, because one that is only moved keeps its old rights.
func adopt(from, to string) error {
	info, err := os.Lstat(from)
	if err != nil {
		return nil // nothing that can be read
	}
	if !info.IsDir() {
		fmt.Printf("%s is a link, so its results and settings stay there.\n", from)
		return nil
	}
	if running(from) {
		return fmt.Errorf("another finder was started in %s meanwhile; stop it first", from)
	}
	source, err := os.OpenRoot(from)
	if err != nil {
		return nil
	}
	defer source.Close()
	if err := os.MkdirAll(to, 0o700); err != nil {
		return err
	}
	var moved, taken, left []string
	for _, group := range []struct {
		what  string
		names []string
	}{
		{"the results", []string{logName, nowName, testsName}},
		{"the alert settings", []string{alertName, queueName}},
		{"the link for tests at home", []string{homeName}},
		{"the pairing", []string{pairName, pairStateName}},
	} {
		if info, err := source.Lstat(group.names[0]); err != nil || !info.Mode().IsRegular() {
			continue
		}
		if _, err := os.Stat(filepath.Join(to, group.names[0])); err == nil {
			left = append(left, group.what) // the installed one has its own
			continue
		}
		taken = append(taken, group.what)
		// The first of them comes last, so an attempt that was cut short is made again.
		for _, name := range slices.Backward(group.names) {
			info, err := source.Lstat(name)
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			b, err := source.ReadFile(name)
			if err == nil {
				err = savePrivately(to, name, b)
			}
			if err != nil {
				return fmt.Errorf("couldn't take over %s from %s: %w", name, from, err)
			}
			moved = append(moved, name)
		}
	}
	for _, name := range moved {
		source.Remove(name)
	}
	if len(taken) > 0 {
		fmt.Printf("Moved from %s to %s: %s.\n", from, to, strings.Join(taken, ", "))
	}
	if len(left) > 0 {
		fmt.Printf("Still in %s, as the installed finder has its own: %s.\n", from, strings.Join(left, ", "))
	}
	return nil
}

// handOver gives the results to the user the service runs as. After running the finder with
// sudo, they may be root's.
func handOver(dir string, give func(root *os.Root, name string) error) error {
	root, err := os.OpenRoot(dir) // never leads outside the folder
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	for _, name := range []string{".", "lock", logName, nowName, alertName, queueName, testsName, homeName, pairName, pairStateName} {
		if err := give(root, name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	return nil
}

// notHere is for a command that finds nothing in this user's own folder while an
// administrator's finder, perhaps removed since, left its files in another.
func notHere(own, needs, left, what string) error {
	if left == "" {
		return nil
	}
	if _, err := os.Lstat(filepath.Join(own, needs)); err == nil {
		return nil
	}
	return fmt.Errorf("there is nothing like that in your own folder, but a finder with admin rights left its files in %s: %s to %s", left, asAdmin, what)
}
