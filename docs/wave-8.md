# Wave 8: find out whose fault it is

Planned December 28, 2026. The problem finder and three smaller features, in build
order. All five are built. The last still has to be tried through NetBird.

## 1. Problem finder

A small program for a computer at home that is always on. Every 2 seconds it checks
each step on the way to the internet, then says which step broke:

| Router | Provider | Internet | Verdict |
|---|---|---|---|
| no answer | no answer | no answer | At home: this computer's Wi-Fi or cable, or the router |
| answers | no answer | no answer | Between the router and the provider: modem, line or provider |
| answers | answers | no answer | The provider's network or beyond |
| answers | answers | answers | Fine, unless name lookups fail (DNS) or only this site is down |

It is a second Go program in this repository, using only the standard library.

- **Checks.** Router and provider by ping. The internet counts as down only when three
  unrelated public services all fail, since any one can be down or blocked. Name lookups
  are checked separately. The owner's speed test site can be added, and never counts
  as "the internet".
- **Learns first.** Some routers and providers ignore pings. A step is used for verdicts
  only after it has answered reliably, and the results say which steps couldn't be checked.
- **Says when it can't know.** One computer can't tell its own bad Wi-Fi from a dead
  router, so a cable is recommended. Sleep and shutdowns are "not watched", not dropouts,
  and neither are the first seconds after waking, while Wi-Fi reconnects.
- **VPNs.** With all traffic in a VPN, the provider step is hidden inside it, so the
  finder says so and separates only "home" from "everything after it". It never goes
  around the VPN.
- **Private.** It opens no port and sends nothing to this site. Results are a file on that
  computer: events for 90 days, plus a summary per hour. The public services see
  its address, as they would any ping. Expected traffic is about 15 MB a day.
- **Reading it.** `finder report` prints the results as text; `finder export` writes a
  file for the page (feature 2).

Known when planned: on macOS a normal user can ping the router and see the steps after
it, without admin rights. On the Mac used for this, a VPN did hide the provider.

The page's drop monitor needed that waking rule too. A long run on the live site logged
three dropouts, each just as the Mac woke up, and none in the 74 minutes it then stayed
awake. That is fixed.

To prove before building the rest:

- macOS may ask for local network permission when the finder starts by itself, and
  could block the router check without it.
- Linux allows pings without admin rights only with a certain system setting, and Docker
  on the host's network uses the host's setting.
- Windows needs a different way to ping.

Settled while building:

- The provider step only counts once a public or carrier address answers within six steps.
  A private one could be a second router at home.
- An outage must outlast two tries a second apart, so shorter blips count as lost pings.
- Lookups and the site are checked every 20 seconds, so failures under about 30
  seconds can be missed and their times are rougher.
- Docker on a Mac was confirmed to be no use: it couldn't even find the router.

*Done when:* waking a computer logs no dropout; on a simulated network, cuts at each step
get the right verdict and are timed within 3 seconds; one public service failing changes
nothing; a silent router or provider gives no false verdict; and a day on a real home
connection is logged with less than 1% of one processor and 50 MB of memory.

## 2. Finder results on the page, and easy installing

Open the exported file on the page to get a timeline colored by whose fault it was, a
list of outages and totals, such as "4 outages this month: 3 provider, 1 at home".
The provider report gets the provider's outages, with the router's state as evidence.

- A file, because browsers restrict secure pages from reading programs on the home
  network. Opening a newer file updates the older results instead of doubling them.
- The file is treated like any backup: checked, limited in size and never run as code.
- GitHub builds the finder for macOS, Linux and Windows, with checksums, plus a Docker
  image for Linux home servers. Docker on a Mac or Windows computer runs in a virtual
  machine and can't judge the real network, so those use the program itself.
- One command makes it start with the computer, and one removes it.
- The programs aren't signed, so macOS and Windows may warn when one is downloaded with
  a browser. Signing costs money every year and is left out.
- On a Mac and Linux the finder installs as a system service, which takes `sudo` once.
  macOS keeps programs that start at login away from the router until someone allows it,
  as a trial showed; services are exempt. It still runs without admin rights.
- *Done when:* install, restart and removal work on macOS and Linux; the Windows build
  passes its tests on GitHub; and a damaged or hostile file changes nothing.

## 3. "Server was busy" note

If other people's tests used at least 10% of the server's test traffic during a test,
the result says "Other tests were running on this server, so this may read low."

- The server already counts this traffic. It sends only yes or no with the test's
  pings, never who or how many. It can't see other programs using the server's connection.
- The mark is stored separately from the history. An open tab with the older page would
  otherwise drop marked tests it can't read. Share links don't carry it.
- The provider report counts marked tests: "3 of 40 ran while others were testing".
- *Done when:* two tests at once are both marked, a test alone never is, and speeds still
  match iperf3 as before.

## 4. Monthly trends

A line per month, such as "Evenings in December were 30% slower than in November", with
a small chart of the typical speed each month.

- The history kept 500 tests, only 10 days when repeating every 30 minutes. It now keeps
  5,000, about 3 months at that rate, and backups may be bigger to match. The list shows 100 more at a time.
- It compares like with like: the same part of the day, and one name at a time. It needs
  at least 10 tests on 5 days in each month, and most tests must agree, as in "When
  it's slow". Otherwise it says what is missing.
- Tests marked busy are left out of the comparison.
- *Done when:* made-up histories with a known change, no change and too few tests each
  get the right answer, and 5,000 tests load without a noticeable delay on a phone.

## 5. Move history between devices

One device shows a QR code and a 16-character code. Scan or type it on the other, confirm,
and the tests, names, plan, drop logs and finder results are added there. No account.

- A full history is far too big for a QR code, so the code only connects the two devices.
  The data is encrypted in the browser and passes straight through the server while both
  pages are open. The server never has the key and stores nothing.
- One direction only: the device showing the code sends. Otherwise a stranger's link could
  pull someone's history. The receiver sees what is coming before adding it, and can undo it.
- Typing matters on iPhones, where the installed app and Safari keep separate histories
  and scanning opens Safari.
- A code works once, for 10 minutes. Size, attempts and transfers at once are limited.
- The server gets only a fingerprint of the code, which names the room but can't be turned
  back into the code. The sender waits with plain requests of 20 seconds, so it carries on
  by itself after a phone's screen was off.
- Results from another finder never replace ones that are already there.
- Backup files get the drop logs and finder results too. Old backups still open.
- *Done when:* it works from computer to phone and back through NetBird; a wrong, used or
  expired code gives nothing away; and the server's memory and logs never hold the
  readable data.

## Rules for all five

- No accounts, no visitor data stored on the server, no new open ports and no change
  to NetBird. Feature 5 passes encrypted data through without keeping it.
- Old history, backups and share links still open.
- Privacy policy and README are updated with each feature that needs it.
- Accuracy stays within 5% of iperf3.

## Left out

- **Speed tests by the finder:** it would need the whole measuring engine again and uses
  a lot of data. The page's repeated tests do this.
- **Live finder results on the page:** needs a port open at home or results on the server.
- **Phone version of the finder:** phones stop programs in the background.
- **Lag under load, packet loss, call and gaming test:** later. These need a route
  that skips NetBird, which is the owner's decision.
