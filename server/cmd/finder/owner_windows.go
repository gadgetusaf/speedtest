package main

import "os"

// giveToOwner has nothing to do: files in a user's AppData folder can be read only by that
// user, the system and administrators, and Windows passes that on to new files. The folder of
// a finder that an administrator installed is closed the same way, by closeOff.
func giveToOwner(*os.File, *os.Root) error { return nil }
