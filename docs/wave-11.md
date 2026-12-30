# Wave 11: a test log for the owner

Planned and built December 30, 2026. The owner chose to keep **full addresses**, so that one
visitor's tests can be found. See "What was built differently" at the end.

The server writes down every test, and the owner can look through them on a private page
behind a password. It is off unless the owner turns it on, and a site without it stays as it is.

This changes direction. Waves 5 to 10 each had the rule "no visitor data stored on the server",
and the privacy policy promises it. From here the rule is: **nothing about visitors is stored
unless the owner turns the log on, and then the page and the policy say so.**

## What is there today

- The server knows when a test began, its visitor's address and the bytes moved. It forgets all
  of that within about an hour, and keeps only totals, which a restart resets.
- **Speeds and pings are worked out in the browser and never sent.** A log written by the server
  alone would hold no results, so the page has to send them.
- A stopped test looks like a lost one: the page ends its worker without telling the server.
- The status page has no password, and other containers on the proxy's network can reach it. That is
  fine for totals, but not for a list of visitors.
- The container has no disk of its own, so anything written is lost with the next update.

## What is logged

One record per test, about 1 KB:

| From | Data |
|---|---|
| Server | a random record number, start, length, how it ended, bytes each way, plain requests or WebSockets, whether other tests may have slowed it |
| Server | the visitor's full address (see "Decided") and what the browser calls itself |
| Page | download, upload, all three pings with jitter, spikes, lowest and highest, whether it all shared one connection |
| Page | the speed curve, thinned to one point per half second |

How it ended is one of: finished, no result (it finished, but the page sent none), stopped, failed, lost, restart.

Also logged:

- **Refused tests**, as one record per visitor, reason and hour with a count. One record each would let
  anyone fill the disk by asking over and over.
- **Drop monitor and Wi-Fi walk connections**: start, length and address. The server can't tell the two
  apart, and never learns what they found. Those under 10 seconds are left out.

**Not logged:** names people give their tests, plan speeds, dropouts, rooms, problem finder results and
history moved between devices, which the server can't read. They aren't needed to run the site, and the
policy goes on saying that they stay in the browser. Tests from before the log was turned on can't be added.

The number in a test's address is what lets a browser use that test, so it is never written down.
The record gets a number of its own.

## Settings

    LOG_DAYS=90                       # keep tests this many days, 1 to 400; without it nothing is logged
    LOG_ADDRESSES=full                # full, short or none
    LOG_MAX_MB=500                    # then the oldest days go first
    ADMIN_PASSWORD='...'              # for the list of tests; at least 12 characters

- As options: `-log-days`, `-log-addresses`, `-log-max-mb` and `-log-dir` (`/data` in Docker; now `-data-dir`, see `wave-12.md`). The password
  only comes from the environment, as options show up in the list of running programs.
- With `LOG_DAYS` set, the server **refuses to start**, saying why, if the folder can't be written, if
  `OPERATOR` or `CONTACT` is empty, or if the status page is on without a password.
- Without `STATUS_ADDR` it logs all the same, and says at startup that there is no page to read it on.

## Storage: a file per day

`/data/tests-2026-12-30.jsonl`, one JSON record per line, readable by the server only.

| Choice | For | Against |
|---|---|---|
| **A file per day (chosen)** | no new packages; dropping old days is deleting a file; opens in any tool | a search reads every line |
| SQLite | quick searches | the first outside package in the server, and a large one, to keep patched |
| A database server | many users, large amounts | a second container and password for one reader |

Reading every line is fine at this size. `DAILY_GB=130` allows about 50 to 500 tests a day, so 90 days
are at most about 50 MB. `LOG_MAX_MB` bounds the rest.

- **Logging never slows or fails a test.** Tests hand records to one writer through a queue. If the queue
  is full or the disk fails, the record is dropped and counted, and the status page and `/metrics` say so.
- Records are written at once, refusals when their hour is over. A crash can lose those, and leave half a line, which is skipped
  when reading and closed off before writing on.
- Each record has a version number, so later releases can still read old files.
- Old days are deleted at startup and every minute. Today's file is never deleted to make room; if it
  alone passes the maximum, logging pauses until midnight UTC and says so.

## Getting the result from the page

- The server puts `<meta name="test-log" content="...">` in the page, as it does for busy ping. Only then
  does the page show its notice, and the test's worker send the result. A page opened before the log
  was turned on has shown no notice, so it sends nothing.
- After the last measurement the worker sends `POST /api/test/{id}/result`, which also ends the test.
  If that fails, it ends the test as today. Nothing is sent while measuring, so results don't change.
- When a visitor presses Stop, the page sends `DELETE /api/test/{id}?stopped`. For that the worker has to
  give the page the test's address at the start. This also frees the visitor's place at once.
- One result per test, only while that test is known, at most 16 KB. Every number is checked against the
  limits `web/record.ts` uses, and unknown fields are refused.
- **A visitor can send made-up numbers.** The list therefore shows what the server counted beside what the
  browser reported, and marks a result that needs more data than was moved. It never calls a
  result proven.

Notice under the Start button: "This site keeps a record of each test: the results, your browser and
your IP address. Privacy policy". The words follow `LOG_ADDRESSES`.

## The owner's pages

On the private port, next to the status page. The public site answers 404 for all of them.

| Address | Shows |
|---|---|
| `/tests` | newest first, 100 at a time. Filters: dates, address, how it ended, browser, slower than |
| `/tests/{number}` | everything in one record, with its speed curve |
| `/tests.csv`, `/tests.jsonl` | the filtered list as a file |
| `/` | as today, plus the log's size, oldest day and dropped records |

Above the list: tests, visitors, typical download, upload and ping for the chosen days, and a bar per day.
It opens with the last 7 days.

- **Deleting:** one test, or all from an address. This answers people who ask for their data to be
  deleted; the address filter with an export answers those who ask to see it. It asks first, and rewrites
  the day's file whole, so a crash can't damage it.
- **Password:** the browser's own sign-in box, any user name. `/tests*` needs it; `/` and
  `/metrics` don't, so existing monitoring goes on working. It is compared in constant time. A wrong one
  takes a second to be refused, with at most 5 waiting.
- The port has no HTTPS, so the README keeps recommending the SSH tunnel. A VPN address works too.
- Everything from visitors is escaped, and in CSV nothing can run as a formula. No scripts on these pages.
- Deleting only works from the page itself, not from other websites.

## Docker

- A named volume at `/data`. The server doesn't run as root, so the image must hold an empty `/data` that
  belongs to its user (65532), or the first write fails.
- `docker compose down` keeps the volume, `down -v` deletes it. The README says so, and how to back it up.
- The rest stays: no root, no extra rights, 512 MB of memory. Searches read line by line to fit in that.

## Build order

Every push to `main` publishes an image, so the setting comes last: no release can log before its page
and policy say so. Each step ends with all earlier tests passing.

| | Step | Files |
|---|---|---|
| 1 | **Store:** write, read, expire, delete, maximum size | new `server/testlog.go` |
| 2 | **Hooks:** a record for each way a test can end, refusals, monitors, address forms | `server/limits.go`, `handler.go`, `socket.go`, `watch.go` |
| 3 | **Page:** send the result, tell about Stop, notice | `engine/session.ts`, `worker.ts`, `index.ts`, `types.ts`, `web/site.ts`, `App.svelte`, `index.html`, `server/brand.go` |
| 4 | **Policy:** both versions of every sentence below | `web/privacy.html`, `server/privacy.go` |
| 5 | **Owner's pages** | new `server/admin.go`, `server/admin.html`; `monitor.go`, `status.html` |
| 6 | **Setting, Docker, checks, README** | `server/main.go`, `Dockerfile`, `compose.yaml`, `check.yml`, `README.md` |

## Texts to change

These change in the step that makes them untrue, not before.

| Where | Now | With the log on |
|---|---|---|
| `privacy.html`, intro | "We don't keep your test results." | what is kept, and for how many days |
| `privacy.html`, running a test | address only in memory; "never writes your address to disk or links it to a result" | which part of the address is stored with the result, why, and until when |
| `privacy.html`, totals | "can't be traced to a person" | true of the totals only |
| `privacy.html`, in your browser | past tests "aren't sent to us" | the copy in the browser stays there; the result of each new test is also sent |
| `privacy.html`, drop monitor | "We forget your address when it closes" | connections are logged; what the monitor finds isn't |
| `privacy.html`, shared links | "we never had it" | we can't take back a link; the log may hold the same result |
| `privacy.html`, your rights | "we hold nothing about you" | how to ask for a copy or deletion, and to include the time and address |
| `privacy.html`, date | December 29, 2026 | the day it is built |
| `status.html`, last line | "totals only, nothing about single visitors" | links to the list of tests |
| `README.md`, introduction | - | one sentence, and a link to a new section "Test log" |
| `README.md`, settings and options | - | the four settings, five options |
| `README.md`, before going public | the three policy options | what turning on the log means for the policy and the law |
| `README.md`, Monitoring | "logs never contain visitors' addresses" | true of the program's messages; the test log may |
| `README.md`, Development | "History is kept in the browser's local storage" | the same, plus where the log is |
| Comments in `monitor.go`, `limits.go`, `watch.go` | addresses are only in memory | where the log is the exception |
| `ideas.md`, `wave-10.md` | - | done with this plan: both point here |

With the log off, the policy stays word for word as it is, except for its date.

## Tests

In the three kinds the project uses: rules, hostile and sequence. At most two test runners at a time.

- **Store:** half a line at the end, a full disk, a read-only folder, midnight, a clock set back, a
  delete during a write, an old day during a search, a file from a newer version.
- **Hooks:** each way a test can end gives exactly one record, also with many ends at once (`-race`).
  A stuck disk doesn't delay starting, running or ending a test.
- **Results:** sent twice, late, for another test, too large, negative, not numbers, with extra fields.
- **Addresses:** IPv4, IPv6, IPv4 inside IPv6, nonsense in `X-Forwarded-For`; each in full, short and none. With
  `short` and `none`, a search of the whole folder must not find the full address.
- **Owner's pages:** no, wrong and right password; every address on the public port gives 404; HTML
  and formulas in the browser's name; deleting from another website is refused.
- **Policy:** each setting gives the right sentences, and "off" gives today's text.
- **Page, in Chrome:** the notice shows only with the log on; a finished test sends one result; Stop
  is told; a failed send still shows the result to the visitor.
- **Image, on GitHub:** run a test, restart the container, and find the record; 401 without the password.
- **Accuracy:** `npm run accuracy` still passes. The log only gets the result after the last measurement.

*Done when:* a test on a phone shows up in the list with the same numbers as on its screen; it is still
there after an update; it is gone after `LOG_DAYS`; and a site without `LOG_DAYS` writes nothing.

## Risks

- **Law.** Addresses are personal data under the GDPR and similar laws, even shortened ones with a time and a
  browser beside them. The owner needs a reason, a limit in time and an answer to requests. The settings
  help with that, but the finished policy still needs checking by someone who knows the law.
- **Trust.** "We don't keep your results" is a reason to use this site, and that goes away with the log on.
- **Shared addresses.** Many homes can share one, and one home changes its own. "Visitors" is an estimate.
- **Older versions** ignore the files, so going back is safe. They don't delete old days, though.

## Decided

**How much of the address?** The owner chose `full` on December 30, 2026. The others remain as settings.

| | Kept | Good for | Cost |
|---|---|---|---|
| **`full`** | 203.0.113.77 | finding one visitor's tests, abuse | the most sensitive; needs the best reason |
| `short` | 203.0.113.0/24, or /48 for IPv6 | seeing that a provider or area is slow | can't surely find one visitor, so requests need the time of the test too |
| `none` | nothing | speeds over time | can't tell visitors apart |

## What only the owner can do

- Decide how many days to keep.
- Choose the password and put it in the server's `.env`.
- Have the finished policy checked before turning the log on.
- Update the server, turn it on, and run a test from a phone.

## What was built differently

- **Failed tests** are told apart from lost ones: the page says so if it still can.
- **The log needs `OPERATOR` and `CONTACT`** even without a status page, as visitors must know whom to ask.
- **Drop monitors:** at most 1,000 records a day, or opening and closing them could push out the tests.
- **Deleting** also removes lines that can't be read from the files it changes, as they might match too.
- **Turning the log off** leaves its files, and the server can't know how long they were meant to stay. It
  warns at each start until they are deleted, because the policy then says that none are kept.
- **Found by trying it in Docker:** the test running during a restart was missing from the log. The program
  closed the log before noting it. A test with the real program now covers this.
