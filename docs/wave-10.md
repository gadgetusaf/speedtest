# Wave 10: eight chosen ideas

Planned December 28, 2026, from the ideas the owner chose (see `ideas.md`). All eight are built;
2 to 8 on December 29. See "What was built differently" at the end.

**Order.** Folded tools comes first, even before the "What's wrong?" guide of Wave 9, as the
guide's buttons open these rows. Then the rest of Wave 9 (guide, alerts), then 2 to 8 below.
They don't depend on each other, except that 6 and 7 use the limits from 2.

| | Feature | Size | Changes |
|---|---|---|---|
| 1 | Folded tools (built) | medium | page |
| 2 | "At least" speeds (built) | medium | page, server setting |
| 3 | Data guard (built) | small | page |
| 4 | Charts without color, high contrast (built) | small | page |
| 5 | "It just froze" button (built) | small | page |
| 6 | Is it this device? (built) | small | page |
| 7 | Walk-around Wi-Fi test (built) | medium | page |
| 8 | Name lookup speed (built) | medium | finder, page |

## 1. Folded tools (built)

Everything below "Results" becomes a list of rows. A row shows a name and its latest news, and
opens in place. In a trial, the page went from 3,301 to 1,547 pixels high on a wide screen.

| Row | Example of its news |
|---|---|
| Your tests | 300 tests, last one today. Open at first |
| When it's slow | Evenings have 30% slower download |
| Wi-Fi | "Bedroom" loses 40%, or: not checked yet |
| Drop monitor | Watching, 2 dropouts |
| Problem finder | 4 outages in 30 days, up to December 28 |
| Repeat the test | Next test at 14:30, 2 slow |
| Move to another device | (no news, only what it's for) |

- One new `Tool.svelte` around the browser's own `<details>`, so the keyboard and screen readers
  work by themselves. The heading stays a heading inside the row.
- What is inside a closed row stays loaded, so the drop monitor and repeated tests carry on.
  Closing a row never stops anything. A row whose tool is running is marked with a word, not only a color.
- Rows remember if they were open, in this browser. A row opens by itself when a move code
  arrives, when a tool needs an answer, or when a link or button points to it.
- News that matters while a row is closed, such as a dropout or a failed check, must also be
  announced to screen readers, since text in closed rows isn't. One quiet line outside the rows does that.
- The Wi-Fi row later holds all three Wi-Fi tools: the check, this device, and walking around.
- *Settled by trial:* charts in closed rows take the right width when opened, in Chrome and in
  Safari on an iPhone. The list needs the page's full width on wide screens.
- *Found while building:* Safari's floating toolbar on an iPhone covers the bottom of the page, and
  hid the Undo button. The page now keeps what it scrolls to clear of it.
- *Risk:* people overlook what is folded. The news lines have to say what a tool is good for.
- *Done when:* every tool works opened, closed and closed while running; the provider report
  prints; Undo stays in view on an iPhone; and all earlier browser checks still pass.

## 2. "At least" speeds (built)

The owner sets the most a visitor can get through this server, proxy included:

    MAX_DOWNLOAD=930   # Mbps, as visitors see it; leave out if unknown
    MAX_UPLOAD=930

A result of 90% of that or more reads "At least 912 Mbps. That is about all this server can
deliver, so your line may be faster."

- Without the settings nothing changes. The server writes them into the page, as it does for
  busy ping. Each direction is judged by itself.
- **Everywhere a speed is judged** has to know: the headline, the advice, the share of the plan, the
  Wi-Fi check, the provider report, monthly trends and share cards. Plan warnings are only left out if
  the plan is above the limit; a slow result on a slow plan is still reported.
- Shared links carry no such mark. The page that opens them adds it, as it is the same server.
- The README explains how to find the number: the best of a few tests from a fast line, at a quiet
  time. A guess that is too low is the worse mistake, as it excuses real faults.
- *Risk:* many visitors at once lower the real limit. The "server was busy" note covers that.
- *Done when:* results just under and over the line get the right words in all those places, in
  each direction; nonsense settings stop the server with a clear message; and a site without the
  settings looks as it does today.

## 3. Data guard (built)

Under the start button: "About 1.2 GB per test at your last speed. 3.4 GB used for tests this month."

- **Counting.** Speeds times seconds, as repeated tests already estimate it. In a trial on this
  computer that was 3% above what the server counted. A stopped test counts for the part that ran.
- **Limit.** Off at first, and optional: 1, 5, 20, 50 GB or any number a month. If the next test would
  pass it, the page asks first, and a repeating test stops and says why. The Wi-Fi check asks once for
  all its tests.
- The month starts on the 1st, or on another day for people whose allowance does.
- Only totals are kept, in this browser: this month and the last. They aren't moved or backed up, as
  another device has its own data plan.
- *Risk:* the page can't tell mobile data from Wi-Fi, on iPhones not at all, so it counts both and says
  so. On a new, faster network the first estimate is too low.
- *Done when:* finished, stopped and failed tests are counted within 10% of the server; a limit
  holds for single, repeated and Wi-Fi tests, also with two tabs open; and a new month starts at zero.

## 4. Charts without color, high contrast (built)

- **Upload is dashed**, download solid, in the lines and their legends. Bars side by side get
  a pattern in the upload bar.
- **Lost and slow pings** in the finder's timeline show where by color alone today. Outage marks
  are often 3 pixels wide, too narrow for a pattern. So the place also gets a position: at home in the
  upper half of its lane, line or provider in the lower half, other thin through the middle.
- **More contrast.** For people who ask their device for it: darker gray text, stronger lines and
  borders on every control. For Windows' high contrast mode, marks keep their shapes and use the
  system's colors.
- **Printing** the report on a black and white printer stays readable.
- *Risk:* dashes on a jagged line can look like gaps. If they do in the live chart, that one gets
  its name at the end of the line instead.
- *Done when:* every chart can be read in a gray screenshot, light and dark; text reaches 7 to 1
  contrast in the high contrast setting; and an owner's own button color still works.

## 5. "It just froze" button (built)

While the drop monitor watches, one large button: "It just froze". It answers at once:

| Seen in the last 2 minutes | Answer |
|---|---|
| a dropout | Your connection here dropped for 3 s, 20 s ago. |
| a lag spike | Your ping jumped to 640 ms, 15 s ago. |
| no answer right now | There is no answer right now. |
| nothing | No trouble seen here. It may have been the other side, the app, or something too short to see. |

- The moment is saved with the session, so a list later shows "3 of 5 freezes matched trouble here".
  Outages from the finder's results are matched too, once they are opened.
- The answer waits 3 seconds if a ping is still under way, as people press while it is frozen.
- *Limits, said on the page:* it checks every 2 seconds, so shorter losses are missed. Trouble at this
  site or its proxy looks the same as trouble at home. It never says "it wasn't you".
- Calls on the same device in another tab or app work, as the monitor runs in the background. On phones
  the page must stay in front, so it is for a second device there.
- *Done when:* pretend sessions with each kind of trouble before, during and after a press get the
  right answer; two quick presses count once; and old sessions and backups still open.

## 6. Is it this device? (built)

Test the slow device twice. It then shows a QR code. Scan that with another device in the same spot,
and test there twice. That one gives the verdict:

- "The laptop gets 70% less than this phone in the same spot, so suspect the laptop."
- "Both are about as slow, so it isn't the laptop. Next, check the Wi-Fi."
- "This phone is slower than the laptop, so it can't tell. Try a newer device."

- The link holds only two download and two upload speeds, a time and a name, after the `#`, so the
  server never gets them. That is about 110 characters, which fits a small QR code.
- The same rule as the Wi-Fi check: 20% apart, and every test of one slower than every test of the other.
  If both reach the limit from feature 2, it can't tell and says so.
- The link is good for an hour, as the network changes. Older ones ask to start again.
- *Risk:* an old phone may be slower than a healthy laptop, so the words stay "suspect".
- *Done when:* each verdict comes from made-up speeds; a damaged, old or hostile link does nothing
  but say so; and it works from a computer to an iPhone, which opens the link in Safari.

## 7. Walk-around Wi-Fi test (built)

Start, walk through the home and tap a room's name on entering it, or type a new one. A large
strip shows each reply as it comes. At the end the rooms are ranked:

| Room | Replies | Longest gap |
|---|---|---|
| Kitchen | steady, 12 ms | – |
| Bedroom | 1 in 6 slow | 4 s |
| Hall to bedroom | – | 2 s, perhaps changing mesh units |

- It uses the drop monitor's connection, faster: one check every half second, which is the most the
  server allows today. No server change. A whole walk uses less data than opening one photo.
- On this kind of connection, lost data shows up as slow replies and gaps. That is the
  signal. It says nothing about speed, so the page offers the Wi-Fi check for the worst room.
- A room needs 20 seconds to count. Its first 3 seconds belong to the way there.
- A trouble in the internet looks the same as bad Wi-Fi. So it asks to begin beside the router for 20
  seconds, and to visit the worst room again. Only a room that is worse both times is called bad.
  Both visits have to be in one walk, with another room in between.
- The screen stays on by itself. If the phone locks or the page goes to the back, that time is left out. So is a restart of the site, for up to a minute.
- **Sound** is optional and off at first: a soft tick per reply, and silence means trouble. iPhones
  may mute it with the ring switch, so the strip always shows the same.
- *Risk:* browsers can't see signal strength or which mesh unit is in use. Causes stay "perhaps".
- *Risk:* a phone goes on over mobile data where the Wi-Fi ends, so that room can look fine. The page asks to turn mobile
  data off first. Where the browser can tell (Chrome on Android), such replies don't count as Wi-Fi.
- *Done when:* a made-up walk with one bad room, one gap between rooms and one internet hiccup is
  ranked right; and a real walk on an iPhone finds a spot the owner knows is bad.

## 8. Name lookup speed (built)

The finder adds: "Looking up website names usually takes 48 ms at your usual service and 11 ms at
Cloudflare. A faster one can make pages start sooner; you can change it in the router's settings."

- Every 5 minutes it asks for the same few well-known names at the usual service and at one of the
  three public ones it already pings, taking turns. Under 1 MB a day.
- **Well-known names, not made-up ones.** The made-up names it uses today skip every saved answer. In
  a trial they took 19 ms at the usual service, against 4 ms for a well-known name. Everyday use is
  mostly the second. The made-up ones keep doing what they are for: showing if lookups work at all.
- It saves the typical and the slow times per hour. Advice only comes after a day, and only if
  the usual service is at least 30 ms slower in most hours. Smaller differences can't be felt.
- When lookups fail, it notes if the public service still answered: "changing this setting would
  have helped in 3 of 4 cases".
- **Changing it isn't free.** Ad blockers, parental controls and company networks work through the
  usual service. The advice says so. On a VPN or if public services are blocked, it says "can't compare".
- *Privacy:* the usual and the public services see these fixed names, never what anyone visits.
  The README gets a line about it.
- *Done when:* on the simulated network a slow, a dead and a blocked service each get the right answer;
  the outage checks give the same results as before; and older files and pages still work together.

## Rules for all eight

- No accounts, no visitor data stored on the server, no new open ports, no change to NetBird.
  (Wave 11 added an exception for stored data, off unless the owner turns it on.)
- Old history, backups, links and finder files still open.
- Each feature ends with a full run of all earlier checks, light and dark, and at phone size.
- README and privacy policy are updated with the feature that needs it.

## What only the owner can do

- Give the server's real limit for feature 2.
- Walk through the home with a phone for feature 7.
- Try feature 6 between a computer and a phone on the live site.

## What was built differently

- **It just froze:** real trouble shows at once. "No trouble seen" always waits 3 seconds, not only
  while a check is under way, as the page can't see that. Freezes less than 10 seconds apart count once.
- **Is it this device?** and the **Wi-Fi walk** are rows of their own, as they answer other questions
  than the Wi-Fi check. "Both are about as slow" became "about as fast", which is true either way.
- **Wi-Fi walk:** a visit is bad when at least 1 in 10 replies is slow, or slow ones fill a tenth of
  the time. Trouble beside the router ends the comparison, and says so. The walk isn't saved.
- **Data guard:** changing the day a month starts keeps the count, as use isn't known by day.
- **Still to try by hand:** a walk with a phone in a home with a known bad spot, scanning a device's
  code with an iPhone, and finding the server's real limit for the "at least" setting.
