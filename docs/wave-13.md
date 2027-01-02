# Wave 13: from a test to a helper

Planned December 30, 2026. The owner dropped the earlier limits and chose seven features from `ideas-2.md`.
Built the same day; what differs from this plan is at the end.

## What stays true

- The privacy policy matches the settings. Whatever stores something about people or homes is off until the owner turns it on.
- Go code uses only the standard library, unless a feature can't be built without more. None here needs it.
- Old links, backups and exports keep working, in both directions. New fields are optional.
- "Unknown" is never shown as "fine", "quiet" or "0".
- No sentence blames the provider unless home was ruled out.
- At most two workers run tests at the same time on the owner's Mac.

## 1. One big download against many

After a result, a button "Compare with a single download" runs an extra check of about 20 seconds.

- **How:** one connection, then all, then one again; each 1.5 seconds of warm-up and 4 measured. The two single runs
  must agree within 25%, or it says that the line varied too much. It is one test for the server's limits.
- **Files:** `engine/single.ts`, a `single` option in the worker, `web/single.ts` for the words, `web/Single.svelte`.
- **Says:** "All together 900 Mbps, one download alone 210", and why: games, consoles and some download pages use one
  connection. The cause may be distance, this server or its proxy, so it never says "throttled".
- **Not possible** where all transfers share one connection. Then the button isn't there, or it says so.
- Its data counts for the data guard. The result isn't saved, shared or logged.

## 2. The finder runs speed tests

The base for 4 and 5.

- `finder test -site=https://…` runs one test with the site's usual `/api/test` routes; `-json` prints it for scripts.
- `finder run|install -tests=4 -monthly-gb=20` tests up to 24 times a day, spread out at random. 0 is the default.
- **Measures like the page:** 5 connections, 2 + up to 8 seconds (ending early like the page since wave 14), the same formula as `engine/stats.ts`, checked with the same numbers.
- **Waits for quiet:** if the router's counter (3) shows more than 5% of the line in use, it waits up to an hour, then
  skips. Without a counter it tests anyway, and marks the result "home use unknown".
- **Low results** are tested once more after 10 minutes before they count as low. Both are kept.
- **Stops** at the monthly limit, counting its own data. Outages aren't disturbed: no test runs during one.
- Results go into the finder's log as `test` entries, and into its export.

## 3. Was it us?

- **Reads** the router's traffic counter over UPnP every 10 seconds. Read only. It never turns anything on, and never
  tells people to turn UPnP on, as that can let devices open ports.
- **Only the router:** answers from any address but the router's are ignored, and so are links to other addresses.
- **Counters** of 32 bits wrap after 34 seconds at 1 Gbps. A counter that stands still while the finder itself moves data,
  runs backwards for another reason or jumps beyond the line's speed is dropped as unknown.
- **The line's speed** is the best of the finder's tests in 30 days; without tests, it is unknown and only the traffic is shown.
- **Per hour:** time with a known counter, bytes down and up, time above half the line's speed, and how many slow
  rounds fell into busy and quiet time.
- **Says:** "In 3 of 4 slow hours your home was using most of the line", or "the line was slow while your home was
  quiet", which goes into the provider report. Below 80% known time in an hour it says nothing.

## 4. Test inside the home

- `finder home` opens port 7575 for 15 minutes and prints a link and a QR code. `-home` with `run` or `install` keeps it open.
- The finder serves a small page with the site's own test engine. The phone tests to the finder; then the finder tests
  its own line (2). One picture: "phone to home", "home to internet", and which is slower.
- **Says** "Wi-Fi is the limit" only if the first is under 80% of the second. If they are close: "about the same".
- **Trust:** it says whether the finder's computer is on a cable and how fast its network port is, where the system
  tells. On Wi-Fi itself, the answer is only "somewhere in your Wi-Fi".
- **Safety:** answers only private addresses; the link holds a random key; the Host must be an address of this
  computer, against websites that point their name at it; at most one test at a time.
- **Back to the site:** a link with both speeds after the `#`. Nothing is sent.
- **Build:** a second page in Vite, embedded in the finder. A finder built without it says so.

## 5. My homes

- **Off** unless `HOMES` is set (the most homes, at most 100). Needs `-data-dir` and `ADMIN_PASSWORD`.
- **Joining:** the owner makes an invitation on the private pages: one use, 7 days. Then, at home:
  `finder pair -site=https://… -invite=CODE`. It prints a link and a QR code; every phone that opens it sees the home.
- **The key** is 128 random bits in the link after the `#`. From it, both sides make the home's number, the key that
  encrypts, and separate secrets for writing and reading. The server keeps only hashes of those two.
- **The server stores** per home: the encrypted name and results, when it was last heard from, how big they are, and
  push addresses if someone asked for messages. It can't read names, speeds or outages. No IP addresses.
- **The finder sends** a short state every minute and all results when something changed, at most every 10 minutes,
  under 1 MB. It only calls out. If the server is away it carries on and catches up.
- **The page:** a list of homes with "Online", "Problem at the provider since 19:02" or "Not heard from since …", and
  behind each the finder's usual page with the speed tests. Never "power cut" or "outage" for silence, as nobody knows which.
- **Messages:** web push when a home is silent for 5 minutes, and when it is back. Only to the known push services.
  The message holds no name; the browser adds it. On an iPhone the page must be on the Home Screen.
- **If the server restarts or was offline**, nobody is called silent until 10 minutes later.
- **Leaving:** `finder unpair`, "Delete this home" on the page, or the owner's list. Homes not heard from for 90 days are deleted.
- **Shown to the owner:** number, size and last contact of each home, never what is in it.

## 6. Help someone from afar

- "Help someone" gives a link and a code. Whoever opens it sees who can watch, and must press "Let them watch".
- The helper sees the test live, and picks from fixed steps: test now, go beside the router, go back to the usual spot,
  use a cable, turn off the VPN, done. No free text, no links, no control of the other device: each test needs a tap there.
- **Between them:** both browsers encrypt with the code, as when moving history. The server passes on small messages
  over a WebSocket and keeps nothing. A room holds two people and ends after an hour.
- A clear "They can see your tests" stays on screen, with "Stop".
- **Files:** `server/help.go`, `web/help.ts`, `web/Help.svelte`.

## 7. Real Wi-Fi signal on iPhone

- An Apple Shortcut reads the signal and opens the page with it after the `#`: strength, noise, channel and rate. No network
  name, no address of the access point.
- The Wi-Fi walk adds it to the room you are in, so the walk is now kept for an hour when the page is reloaded.
- **Words:** from -60 dBm "strong", to -70 "fair", below that "weak". A bad room with strong signal points away from
  distance: crowded channel, device or router.
- **The Shortcut** can only be made on an Apple device. The README lists its steps. `SIGNAL_SHORTCUT` holds the owner's
  iCloud link to it; without one, the page doesn't offer it.
- *To try on a real iPhone:* whether the page opens in the same browser that holds the walk.

## 8. One clear answer

Last, because it uses all of the above.

- **First screen:** the dial, one button, then one sentence, one reason and one next step. Three words for streaming, calls and games.
- **Second layer:** "All the numbers" (results, chart, plan) and "Tools". Links to tools still open them. Running tools stay visible.
- **One verdict** in `web/answer.ts`, from the best evidence there is, in this order: a test inside the home, the Wi-Fi check,
  the finder, several tests, one test. It names the culprit only with evidence; otherwise "It isn't clear yet", and the
  step that would tell.
- What the guide and the diagnosis say must agree with it; one test goes through every combination.
- Left for later: translations, and stopping early.

## Order and workers

| Round | Worker | Builds |
|---|---|---|
| 1 | Page | 1 and 7 |
| 1 | Finder | 2 and 3 |
| 2 | Homes | 5: server and finder |
| 2 | Help | 6 |
| 3 | Home test | 4 |
| 3 | Homes page | 5: page and messages |
| 4 | Main session | 8, policy, README, all checks, Docker trial |

A reviewer who didn't build it looks at 4, 5 and 6 before they count as done, as they open ports or store something.

## Done when

- Every feature has tests for its rules, hostile input and restarts, and has been used once for real.
- The finder's speed is within 5% of the page's on the simulated links.
- A stolen copy of the server's folder shows no home's name, speeds or outage reasons.
- A website can't reach a finder at home, and nobody outside the home gets an answer from it.
- With everything off, the site, its policy and the finder do what they did before.

## What was built differently

- **Help from afar:** the room's name is sent inside the connection and not in the address, as a proxy that logs
  addresses could otherwise tell who helped whom. Each side may come back only so often. A step that has just changed
  can't be pressed for about a second, and a test that already ran when someone agreed isn't shown.
- **My homes:** the link gives the secrets for reading and deleting, and only the finder has the one for writing. When
  a message can't be sent, or homes go silent together, only those homes are in doubt and not all. The page doesn't
  believe an answer that is more than 15 minutes old. A stolen copy of the server's folder does show when each home
  was last heard from and its last long silence, and which devices get messages.
- **Test inside the home:** its link back is `#inside=…`, as `#home=…` belongs to My homes. The page keeps the latest
  one in the browser, by when it was tested, as evidence for later results.
- **One clear answer:** a home test, Wi-Fi check or outage counts only if it fits the result on screen. If not, the
  answer says less instead of blaming something. The numbers stay on the first screen, below the button. Everything
  else is in two parts, "All the numbers" and "Tools", both closed at first. A running tool and a browser that can't
  save are shown outside them.
