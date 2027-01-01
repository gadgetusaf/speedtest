package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
)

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
		fmt.Printf("Another finder is running in %s, so its results and settings stay there. To take them along, stop it and install again.\n", from)
		return nil
	}
	source, err := os.OpenRoot(from)
	if err != nil {
		return nil
	}
	defer source.Close()
	if err := os.MkdirAll(to, 0o700); err != nil {
		return err
	}
	var moved []string
	for _, group := range [][]string{{logName, nowName, testsName}, {alertName, queueName}, {homeName}, {pairName, pairStateName}} {
		if _, err := os.Stat(filepath.Join(to, group[0])); err == nil {
			continue // this one has its own
		}
		if info, err := source.Lstat(group[0]); err != nil || !info.Mode().IsRegular() {
			continue
		}
		// The first of them comes last, so an attempt that was cut short is made again.
		for _, name := range slices.Backward(group) {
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
	if len(moved) > 0 {
		fmt.Printf("The results and settings from %s are in %s now.\n", from, to)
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
