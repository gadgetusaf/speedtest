# Wave 12: more that the server remembers

Planned and built December 30, 2026. The owner chose five of 15 ideas that need saved data. They build on the
test log of Wave 11.

| | Feature | Where | Saved | On when |
|---|---|---|---|---|
| 1 | Totals that last | status page | counts, no addresses | there is a data folder (always in Docker) |
| 2 | Block list | owner's pages | blocked addresses, reason, end | `ADMIN_PASSWORD` is set |
| 3 | Trends | owner's pages | nothing new | the test log is on |
| 4 | Names and notes | owner's pages | what the owner types | the test log is on |
| 5 | Short share links | page | the shared result | `LINK_DAYS` is set |

## Shared storage

- One folder, `-data-dir` (`/data` in Docker), holds the log's daily files and one small JSON file each for
  totals, blocks, names and links. `-log-dir` of Wave 11 was never released, so it is simply renamed.
- The small files are written whole beside the old one, then swapped, so a crash leaves the old or the new.
  A change only counts once it is on the disk; if that fails, the owner or visitor is told.
- A file that can't be read is set aside as `.damaged` and the server starts without it, saying so.
- Without a data folder everything works as before.

## 1. Totals that last

Today a restart resets the count for `DAILY_GB`, so the limit can be passed. The server now saves
its counts every 10 seconds and when it stops, and goes on from there.

- The status page adds "Since December 30, 2026" below "Since the last restart".
- `/metrics` counters still start at zero with each restart, as Prometheus expects; `speedtest_bytes_today` doesn't.
- A crash can lose the last 10 seconds. A new UTC day starts at zero, also if the server was off at midnight.

## 2. Block list

- An address or range, a reason for the owner's own memory, and an end: 1, 7, 30, 90 or 365 days. There
  is no "forever", as addresses change hands. An ended block is deleted.
- Blocked visitors can't start tests, open drop monitors, move history or make short links. They can still read
  the page and the policy, which tells them whom to ask. A test that runs already goes on to its end.
- The page says "This site doesn't accept tests from your network", without the reason.
- Ranges wider than a /8 (IPv4) or /16 (IPv6) are refused, as a typing mistake.
- *Risk:* many homes can share one address. Without a proxy that passes addresses on, all visitors look the
  same, and one block would stop everybody.

## 3. Trends

Typical download, upload and ping, by hour, weekday, browser and network, for any range of days (30 at first).

- One sentence names the slowest hour and weekday if they are at least 20% below the usual download, each
  with 5 tests or more. Groups with fewer tests are shown as "few tests" and get no bar.
- Results that don't add up are left out. A column shows how often other tests ran at the same time.
- The hours follow a time difference the owner enters, as the log is in UTC.
- *Risk:* different people test at different hours, so a slow hour can be slow visitors. The page says so.

## 4. Names and notes

- A name for an address or a range, up to 40 characters. The list shows it, and searches find it. The
  narrowest range wins.
- A note on a single test, up to 500 characters. It is deleted with its test.
- Names stay until the owner deletes them. Deleting everything from an address deletes its name too.

## 5. Short share links

"Make a short link" gives `https://.../r/k7f3qw2m` instead of the long one.

- Only the packed result is stored, as in the long link: no name, no address. Anything else is refused, so the
  server can't be used to store or pass on other content.
- It is deleted after `LINK_DAYS`, or at once with "Delete short link" in the browser that made it. That
  browser keeps a key for it; the server only keeps the key's fingerprint. The owner can delete any link.
- 20 new links per visitor and hour, and 10,000 in all.
- The long link stays the first choice: it works for ever and stores nothing.

## Rules

- What stores something about visitors is off unless the owner turns it on, and the policy says so then.
- Each feature has tests for its rules, for hostile input and for restarts, and a trial in Docker.

## What was built differently

- **Blocks outlive the password:** if `ADMIN_PASSWORD` is taken away, blocks go on to their end.
- **A shorter `LINK_DAYS`** also shortens the links that exist already.
- **Turning the log or the links off** leaves their files, and the server warns at each start until they are deleted.
  The README has a command that deletes only the log, as `down -v` would now delete blocks and totals too.

## Not chosen, for later

Visitor page, monthly reports, alerts to the owner, own limits per address, visitors deleting their own records,
comparing with others, problem reports. Larger: history on all devices, problem finder reports to the
server, scheduled tests from a small program at home.
