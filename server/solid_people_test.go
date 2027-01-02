package main

import (
	"testing"
	"time"
)

// A page that says goodbye stops trying once the server hangs up with 1000. So a page that came
// back too often, whose goodbye is never read, must hear another reason.
func TestSolidHelpRefusedReturnIsNotAGoodbye(t *testing.T) {
	c := serve(t, Config{}, nil)
	helper, _ := c.pair()
	c.reg.helps.mu.Lock()
	c.reg.helps.rooms[helpRoomName].seats[helpedSide].back.frames = 0
	c.reg.helps.mu.Unlock()
	again := c.join("helped " + helpSecretB)
	again.text("bye")
	again.wants("close:4008")

	// A little later it may, and that ends it for both.
	c.reg.helps.mu.Lock()
	c.reg.helps.rooms[helpRoomName].seats[helpedSide].back.at = time.Now().Add(-11 * time.Second)
	c.reg.helps.mu.Unlock()
	again = c.join("helped " + helpSecretB)
	again.wants("here 2")
	again.text("bye")
	again.wants("close:1000")
	helper.wants("here 2")
	helper.wants("close:4006")
}
