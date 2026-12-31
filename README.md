# Speed test

Tests download, upload and ping, including ping while the connection is busy.
Results can be named, compared with your internet plan, repeated on a timer,
shared as a link or image, exported, backed up and moved to another device. A guided check tells slow Wi-Fi
from a slow provider, a walk through your home finds bad Wi-Fi spots, two devices can be
compared, one download alone can be compared with several at once, a drop monitor catches short outages, and a printable report shows when the
connection is slow. After each test the page gives one answer from all of that: what is wrong, why, and what to try next. You can also watch and guide someone's tests [from afar](#helping-someone-from-afar). It counts the data tests use, and can ask before passing a monthly limit. It can be installed as an app and opens offline
to saved tests. If you run the site, you can keep a [log of all tests](#test-log) with trends, and
[block addresses](#block-list); visitors can get [short links](#short-links), and you can [look after other homes](#my-homes). All of that is off at first.
[docs/wave-13.md](docs/wave-13.md) has the latest plan.

    npm install
    npm start            # http://127.0.0.1:8080
    npm run dev          # live-reloading page; needs `npm start` running too
    npm test             # unit tests
    npm run test:page    # uses the page in Chrome, about 2 min
    npm run accuracy     # engine vs iperf3 on simulated links, about 50 s; add -- far for distant ones

## Running it with Docker

    docker build -t speedtest .
    docker run -p 8080:8080 speedtest

Or with Compose, behind a reverse proxy in Docker:

    docker compose pull && docker compose up -d    # the image GitHub built and tested
    docker compose up -d --build                   # or build it here

Compose joins the Docker network your proxy is on, and stops if there is none by that
name. `docker network ls` lists yours. If your proxy isn't in Docker, create one with
`docker network create speedtest`. Put its name in a `.env` file next to `compose.yaml`:

    PROXY_NETWORK=speedtest           # without this: artifacts_netbird

The other settings go in the same file, and are optional:

    BIND_IP=0.0.0.0                   # all of this machine's addresses; 127.0.0.1 for itself only
    PORT=8080                         # the port on that address
    DAILY_GB=130                      # stop starting tests after this much data in a day
    MAX_TESTS=10                      # tests at the same time
    TESTS_PER_HOUR=30                 # per visitor
    TRUST_PROXY=true                  # false only if visitors connect without a proxy
    HIDE_BUSY_PING=true               # if the proxy adds delay under load; see below
    MAX_DOWNLOAD=930                  # the most this server can deliver, in Mbps; see below
    MAX_UPLOAD=930
    SITE_NAME='Example Speed Test'    # instead of "Speed test", up to 40 characters
    ACCENT='#0a7d4f'                  # the Start button and icon; keep the quotes
    SIGNAL_SHORTCUT=https://www.icloud.com/shortcuts/...   # see Wi-Fi signal on iPhone
    STATUS_ADDR=127.0.0.1:9090        # your private status page; see Monitoring
    IMAGE=ghcr.io/gadgetusaf/speedtest:COMMIT   # to stay on one version, or go back
    OPERATOR='Example Co'
    CONTACT=hello@example.com
    HOSTING='Example Host, Germany'
    PROXY_LOGS='7 days'               # how long the proxy keeps visitors' addresses
    LOG_DAYS=90                       # keep a record of each test this long; see Test log
    LOG_ADDRESSES=full                # or short, or none
    LOG_MAX_MB=500                    # then the oldest days go first
    ADMIN_PASSWORD='...'              # for the list of tests and the block list, at least 12 characters
    SECUREADMIN=1                     # no password on those pages; only behind a proxy with a sign-in
    LINK_DAYS=30                      # let visitors make short links, kept this long

Point the proxy at `http://speedtest:8080`, or at `BIND_IP` and `PORT` if it isn't
on that network. The site listens on all addresses unless you set `BIND_IP`. Anyone who
reaches it without the proxy can fake their address, and so dodge the limits and the block
list. Set `BIND_IP=127.0.0.1` if the proxy is on that network, or have your host's firewall
let only the proxy in; Docker's published ports bypass `ufw`.
What the proxy must do is listed below.
Set `PROXY_LOGS` to match all of its logs: the privacy policy shows it to visitors.

The limits are explained below. With `docker run`, options go after the image name, such as `speedtest -tests-per-hour=60`:

| Option | Default | What it does |
|---|---|---|
| `-max-tests` | 10 | Tests at the same time. More than the server's connection can carry gives everyone low results. |
| `-tests-per-hour` | 30 | Tests per visitor (IPv4 address or IPv6 /64) per hour. Also allows only 3 at once each. |
| `-daily-gb` | no limit | Stops starting tests after this much data in a UTC day. Without `-data-dir`, restarting resets the count. |
| `-trust-proxy` | on | Reads visitors' addresses from `X-Forwarded-For`. Use `-trust-proxy=false` if visitors connect without a proxy, or they can fake their address and dodge the limits. |
| `-hide-busy-ping` | off | Leaves out ping under load, its grade and the advice based on it. |
| `-max-download`, `-max-upload` | unknown | The most Mbps a visitor can get through this server, proxy included. Results of 90% of that or more then read "at least". To find it, take the best of a few tests from a line that is surely faster, at a quiet time. Rather too high than too low: too low excuses real faults. |
| `-site-name`, `-accent` | "Speed test", none | The site's name, and the color of the Start button and icon. |
| `-metrics-addr` | off | Serves the status page and `/metrics` on another port, such as `:9090`. Never make that port public. |
| `-operator`, `-contact`, `-hosting`, `-proxy-logs` | empty | Fill in the privacy policy at `/privacy`. Without `-proxy-logs`, it says a proxy may keep visitors' addresses. |
| `-log-days` | 0, off | Keeps a record of each test for up to this many days, at most 400. See [Test log](#test-log). |
| `-log-addresses` | `full` | What the records keep of visitors' addresses: `full`, `short` (the first part, a /24 or /48) or `none`. |
| `-log-max-mb` | 500 | The most room for the records. Then the oldest days are deleted first. |
| `-link-days` | 0, off | Lets visitors make short links to their results, kept for this many days, at most 365. |
| `-data-dir` | `/data` in Docker, else none | Folder for all that is kept over a restart: totals, block list, short links, test log. |

`0` turns a limit off. Limits apply when a test starts, never halfway through.
A test moves about 20 seconds' worth of the visitor's connection: roughly
250 MB at 100 Mbps each way, and 2.5 GB at a gigabit each way.

Before putting it on the internet:

- Set `-daily-gb` if your host charges for traffic, and the three policy options.
  Have the policy checked if laws such as the GDPR apply to you, above all before you
  turn on the test log.
- The site needs HTTPS for sharing and copying links. The proxy that provides it
  must use HTTP/1.1 towards browsers or let WebSockets through, because HTTP/2
  squeezes the test's five connections into one. It must also pass data on as it
  arrives, not store it first.
- Let visitors reach the server only through that proxy, which must add their
  address to `X-Forwarded-For`. If it runs on the same machine, publish the port
  with `-p 127.0.0.1:8080:8080`. Only the last address is read, so a second proxy
  in front, such as Cloudflare, would be mistaken for the visitor.
- Some proxies add delay of their own when busy, which the page would blame on the
  visitor's connection. NetBird's added over 100 ms here. To check, compare `ping`
  to the server with the page's busy ping. If they differ a lot, use `-hide-busy-ping`.
- The proxy must accept 4 MiB uploads (nginx allows 1 MB unless told otherwise).
- Moving history to another device needs HTTPS, and a proxy that lets a request wait 20
  seconds for its answer, as they normally do.
- Without a proxy, check that visitors have different addresses inside the container. Docker
  Desktop hides them, and so can IPv6; then everyone shares one hourly limit. On
  Linux, `--network host` avoids this and is also fastest.

### Security updates

GitHub rebuilds and publishes the image every Monday with the latest Go fixes, after
checking for known vulnerabilities. Your server gets it when you run

    docker compose pull && docker compose up -d

GitHub pauses the weekly build after 60 days without a commit; the Actions tab has a
button to turn it back on.

### Monitoring

With `STATUS_ADDR` set, a status page shows tests, data used and refusals, since the
last restart and since counting began. It has no password. The safest address is `127.0.0.1:9090`, opened
from your computer with

    ssh -L 9090:127.0.0.1:9090 you@your-server      # then open http://127.0.0.1:9090

`STATUS_ADDR=0.0.0.0:9191` opens it on all addresses, at `http://your-server:9191`. Anyone can then
read the status page unless a firewall stops them, and your password for the other pages travels
unprotected. If you do this, let only your own address in.

`SECUREADMIN=1` takes the password off all these pages, for when your proxy asks for a sign-in before it lets
anyone through. `ADMIN_PASSWORD` is then not needed, and not used if it is set. The server can't tell who came
through the proxy: **whoever reaches the port directly can read every visitor's address, and delete or block at
will.** So turn on the proxy's sign-in, and have a firewall keep everyone else off the port, before you set it.

A VPN address also works, but if the VPN isn't up when Docker starts, Docker can't
use the address and **the whole site stays down**. Other containers on the proxy's
network can reach the status page too.

`/healthz` answers `ok`; Docker checks it every 30 s. `/metrics` is in Prometheus
format. Worth an alert:

- the site is down, or `/healthz` fails
- `speedtest_tests_refused_total{reason="busy"}` keeps rising: the server is too small
- `speedtest_bytes_today` passes 80% of `speedtest_bytes_daily_limit`
- `speedtest_tests_completed_total` falls well behind `speedtest_tests_started_total`:
  tests are failing, or visitors are stopping them

The messages the speed test prints never contain visitors' addresses. Only the test log
below does, if you turn it on.

### Test log

With `LOG_DAYS` set, the server keeps a record of every test: when it ran and how it ended,
the visitor's IP address and browser, the data moved, and the speeds and pings the browser measured. Refused
tests and drop monitor connections are recorded too. Names, plan speeds, dropouts
and problem finder results stay in the visitor's browser, and tests from before can't be added.

    LOG_DAYS=90
    ADMIN_PASSWORD='a long password'
    STATUS_ADDR=127.0.0.1:9090
    OPERATOR='Example Co'             # needed, so that visitors can ask about their records
    CONTACT=hello@example.com

The list is at `/tests` on the status page's address, opened as described above; enter
any user name and the password. You can search by date, address or range, browser, ending and speed, save
the matches as CSV or JSON lines, and delete a test or everything from an address. Times are in UTC.

- **Visitors are told.** The page says under the Start button that tests are recorded, and
  the privacy policy says what is kept, why and for how long. An IP address is personal data in many countries,
  so have the policy checked first. If someone asks for their records, search for their address
  and save the matches; if they want them deleted, use the link below the list.
- **Results come from visitors' browsers**, so they can be made up. A result that needs more data
  than the server moved is marked "doesn't add up".
- The page and the port have no HTTPS. Use the SSH tunnel, or a VPN.
- If the disk is full or too slow, tests go on without a record. The status page and
  `speedtest_log_dropped_total` count those.
- Refusals are counted per visitor and hour, and written when the hour is over.
- The records are one file per day in the data folder; see [What is kept](#what-is-kept).
- **Turning it off** stops new records but leaves the old ones, and the policy then says that none
  are kept. Until you delete them, the server warns at each start. If your folder is called `speedtest`, this does it:

      docker run --rm -v speedtest_data:/data alpine sh -c 'rm -f /data/tests-*.jsonl /data/names.json'

**Trends**, at `/trends`, shows typical speeds by hour, weekday, browser and network, and names the
slowest hour and day if they stand out. Enter how many hours you are ahead of UTC to see your own time. Different people test at
different hours, so a slow hour can also mean slow visitors.

**Names and notes.** On a test's own page you can name its address or a range, such as "Office", and write a
note. Lists and exports show both, and you can search for a name. Notes go with their test; names stay
until you delete them, at `/names`.

### Block list

With `ADMIN_PASSWORD` and `STATUS_ADDR` set, `/blocks` on the status page's address blocks an address or range for
1 to 365 days. The test log isn't needed. Blocked visitors can read the page, but can't run tests, watch for drops,
move their history or make short links. The privacy policy then says that you may save blocked addresses.

- Many homes can share one address, and one block then stops them all.
- If the proxy doesn't pass on visitors' addresses, everybody looks the same, and one block stops everybody.
- Blocks go on to their end even if you take the password away.

### Short links

With `LINK_DAYS` set, "Make a short link" under a result gives an address such as
`https://speedtest.example.com/r/k7f3qw2m`. The server keeps that result, without a name or address, for
that many days or until the visitor deletes it, and the policy says so. Nothing but results can be stored.
Each visitor can make 20 an hour, and there can be 10,000 at a time. To delete one for someone, use `/links` on
the status page's address. The long link still works for ever and stores nothing.

### My homes

Look after other homes from this page, such as your parents', with a problem finder in each. In `.env`:

    HOMES=5                           # at most 100; 0 is off
    ADMIN_PASSWORD='...'              # needed, at least 12 characters
    CONTACT=hello@example.com         # needed for messages when a home goes silent

Open Homes on the private page and make an invitation. It works once, for 7 days. At that home, run

    ./finder pair -site=https://speedtest.example.com -invite=CODE -name="Mum's place"

Use `sudo` for a finder that is installed on Linux, and `docker exec -it finder /finder pair …` with Docker.
If the answer gets lost, run it again: the invitation still works. It shows a link and a QR code; open it on your phone or computer. Everyone with the link can see the home,
and delete it, but not change what it says. The server can't read names, speeds or outages, but sees when a home sends something and
how much. A home counts as silent after 5 minutes: that can be an outage, a power cut or just a computer
that is off. It is deleted after 90 days without contact. A server that stands in the home it watches can't
tell anyone when that home is offline. Setting `HOMES=0` deletes nothing; delete the `homes` folder in the
data folder yourself.

`./finder pair` shows the link again. `./finder unpair` deletes the home on the site; with `-force` it only
forgets it here, and the site keeps what it has for up to 90 days. Removing the finder doesn't unpair it. A
paired finder uses roughly 70 MB a month for this.

### Helping someone from afar

"Help someone" gives a link and a code to send to a person whose internet is slow. Once they agree, you
see their speed tests live and pick what they try next. Each test needs a tap on their side. It works for
one pair, for an hour, and the server can't read any of it. The proxy must allow WebSockets on `/api/help`.

### Wi-Fi signal on iPhone

Browsers can't see how strong the Wi-Fi is, but an Apple Shortcut can, and the Wi-Fi walk then shows
it for each room. This hasn't been tried on a real iPhone yet, so the names below may differ a little.
In the Shortcuts app on iOS 17 or newer, make a shortcut with three actions:

1. "Get Network Details" for Wi-Fi, once for each of RSSI, Noise, Channel Number, RX Rate and TX Rate.
2. "Text", with those five in this order: `https://speedtest.example.com/#signal=RSSI;Noise;Channel;RX;TX`
3. "Open URLs" with that text.

Share it as an iCloud link and put the link in `SIGNAL_SHORTCUT`. The Wi-Fi walk then offers it.
Without the setting the page doesn't mention it. The values stay in the browser.

### What is kept

Everything is in the Docker volume `data`, which `docker compose down` keeps and `docker compose down -v` deletes:

| File | Holds | Until |
|---|---|---|
| `totals.json` | counts for the status page and the daily limit, saved every 10 seconds | you delete it |
| `blocks.json` | blocked addresses | each block ends |
| `links.json` | results behind short links | `LINK_DAYS`, or deleted |
| `tests-*.jsonl` | the test log | `LOG_DAYS` |
| `names.json` | names and notes | you delete them; notes with their test |
| `homes/` | each home's encrypted results and state, and the devices that get messages | the home is deleted, or silent for 90 days |
| `homes/push-key.json` | this site's key for sending messages to browsers | you delete it; then messages have to be turned on again |

With `docker run`, add `-v speedtest:/data` and, for the owner's pages, `-e ADMIN_PASSWORD=...`. To copy the files out:

    docker compose cp speedtest:/data ./speedtest-backup

The time limits don't reach copies, so delete those yourself. A file that can't be read is renamed to
`.damaged`, and the server starts without it.

## Problem finder

A separate program for a computer at home that is always on. It checks the router, the
provider, the internet and name lookups, and says which one failed. Its results can be
opened on the speed test page, which adds the provider's outages to the report.

On a Mac or Linux, in a terminal. The first line is for a Mac with an Apple processor;
instead of `macos-arm64` it can be `macos-intel`, `linux-amd64`, `linux-arm64` or
`linux-arm` (older Raspberry Pi):

    curl -fL -o finder https://github.com/gadgetusaf/speedtest/releases/download/finder/finder-macos-arm64
    chmod +x finder
    ./finder check             # each step once, now
    sudo ./finder install      # start it now, and with the computer

On Windows, in PowerShell:

    curl.exe -fL -o finder.exe https://github.com/gadgetusaf/speedtest/releases/download/finder/finder-windows-amd64.exe
    .\finder.exe install

Then `./finder report` prints what it found, and `./finder export` writes the file to open on the
page. On Linux both need `sudo`. `uninstall` removes it and keeps the results. Installing
again with a newer download updates it; repeat any options.

Linux home servers can use Docker instead. Docker on a Mac or Windows computer can't see
the home network, so use the program there.

    docker run -d --name finder --restart unless-stopped --network host \
      --cap-drop ALL --cap-add NET_RAW -e TZ=America/New_York -v finder:/data \
      ghcr.io/gadgetusaf/speedtest-finder
    docker exec finder /finder report
    docker exec finder /finder export -o - > finder-results.json

It also says in which hours pings got lost or slow, and where: at home, on the line or
beyond. To see where delay builds up while the connection is busy, run `./finder lag` and
start a speed test when it says so. It takes a minute, and works without installing.

After a day it also says if your usual name service is much slower than Cloudflare's, Google's
or Quad9's, and when name lookups fail, if one of those still worked. Changing it isn't free:
ad blockers, parental controls and company networks often work through the usual one.

It can also test your speed at random moments, and tell whether slow hours were your own use:

    ./finder test -site=https://speedtest.example.com            # once, now; -json for scripts
    sudo ./finder install -site=https://speedtest.example.com -tests=4 -monthly-gb=20

- `-tests` is how many a day, up to 24. The default is none. They stop at `-monthly-gb` (20 if you don't
  say, 0 for no limit), and wait for a quiet line if the finder can see how busy it is.
- A result under 80% of what is usual is tested once more after 10 minutes before it counts as low.
- Many routers count their traffic and tell it over UPnP. If yours does, the finder reads the totals
  every 10 seconds and changes nothing. If it doesn't, the report leaves this out. `-no-router` turns it off.
- `./finder check` says whether your router counts. This hasn't been tried with many routers yet.

To find out whether Wi-Fi or the internet line is the limit, test inside your home:

    ./finder home -site=https://speedtest.example.com
    docker exec -it finder /finder home        # with Docker; -site goes after `run` when you start it

It opens a page on port 7575 for 15 minutes and shows a link and a QR code. A phone in your Wi-Fi tests
to this computer, which then tests its own line, and the page says which is slower. You can walk around
and compare rooms. `-home` with `run` or `install` keeps the page open, and `-port` changes the port.

- It is most useful with this computer on a cable. The page says if it isn't, or if that isn't known.
- Only devices in your home that have the link can use it. The link isn't encrypted on its way, so
  someone who can listen in on your network could use it too, to run tests.
- The line tests count towards `-monthly-gb`, and there are at most four an hour.

To get a message after an outage, set up alerts. They work with [ntfy](https://ntfy.sh), Slack,
Discord and Home Assistant; other addresses get plain text:

    ./finder alert                             # on Linux with sudo
    docker exec -it finder /finder alert       # with Docker

It asks for the address, sends a test message, and a running finder uses it within a minute.
`./finder alert -off` stops the alerts and deletes the address.

- During an outage nothing can be sent, so the message comes when the internet is back. Outages
  under 2 minutes are left out; `-after=10m` changes that. If you watch your own site, you hear
  after 2 minutes that it is down, and again when it is back.
- There is at most one message every 15 minutes, with everything since the last one. If it can't
  be sent, it is tried again for a day, also after a restart.
- To hear about an outage while it lasts, or about a power cut, enter a second address when asked,
  such as a check at [Healthchecks.io](https://healthchecks.io). The finder calls it every
  5 minutes, and that service alerts you when the calls stop.
- The address works like a password, so the finder never prints, logs or exports it. It is
  kept in `alert.json` beside the results, where only the finder and administrators can read it.
  It must start with `https://`, unless it is inside your home network.
- The service learns your home's internet address and when the internet was out. Messages don't
  contain names or addresses.

Some things to know about the finder:

- Slow pings on the line often come from big downloads or uploads at home. Unless your router counts
  its traffic, the finder can't see those, so they don't prove a fault of the provider. Lost pings
  are stronger evidence.
- Use a cable if you can: over Wi-Fi it can't tell bad Wi-Fi from a broken router.
- If the computer sends its internet traffic through a VPN, the provider is hidden and
  the finder says so.
- `-site=https://speedtest.example.com/healthz` after `install`, `run` or `check` also
  watches your own site.
- It pings Cloudflare, Google and Quad9, which see your address, and looks up made-up names
  under `example.com`. It uses about 15 MB a day without speed tests. It opens no port unless you
  use `home`, and sends results nowhere unless you set up alerts or [pair it with a site](#my-homes).
- To compare name services it looks up `www.google.com`, `www.wikipedia.org` and `www.apple.com`
  every 5 minutes, at your usual service and one of those three. They see only these fixed
  names, never what anyone visits. It doesn't do this on a VPN.
- Results are updated once a minute and kept for 90 days.
- The programs aren't signed. Downloaded with a browser instead of the commands above,
  macOS and Windows warn about them. `SHA256SUMS` beside the downloads has their checksums.
- `./finder run` watches without installing. On Linux that may need
  `sudo sysctl -w net.ipv4.ping_group_range="0 2147483647"` first. It only looks at
  IPv4, and says so if the connection only has IPv6.

## Development

Needs Go 1.27+ and Node 24+. `accuracy` also needs iperf3 and Chrome
(set `CHROME` to its binary if it isn't in the usual macOS location).

Accuracy sets are `basic`, `fast` (gigabit and up), `bloat` (links that queue
data, so ping under load has a known answer), `rough` (unstable links) and `http2`
(through an HTTP/2 proxy, Chrome only).
Run them one at a time: a busy computer inflates ping and can lower speeds.
Browsers are `chrome`, `firefox` and `simulator` (iPhone Safari; boot one first):

    npm run accuracy -- fast simulator

To test from another device, run `go run . -bench -addr 0.0.0.0:8080` in
`server/` after a build, open `/bench` on that device, and the result is logged
in the terminal. Anyone on the same network can reach it while it runs.

- `engine/`: measurement engine, runs in a Web Worker
- `server/`: Go server; the built page is embedded in its binary
- `.github/workflows/check.yml`: tests every push; from `main`, also publishes the images
  and the finder's downloads
- `server/cmd/finder/`: the problem finder; `scripts/finder-net.sh` tests it on a small
  simulated network in Docker, and `scripts/finder-build.sh` builds the downloads
- `tests/`: more unit tests, and tests of the page in Chrome
- `scripts/mutate.mjs FILE`: puts small faults in a file and lists those no test notices
- `server/cmd/throttle/`: proxy that imitates a slower link, dev only
- `server/cmd/h2proxy/`: HTTPS proxy that speaks HTTP/2, dev only
- `web/`: the page (Svelte, built with Vite)
- `web/home/`: the page that the finder shows at home; `npm run build:home` puts it into the finder

`server/move.go` passes history from one device to another. The sending page makes a random
80-bit code. Both browsers turn it into the name of a room on the server and an
encryption key (PBKDF2, then AES-256-GCM); the code itself is never sent. The server
passes the data straight through, up to 4 MiB, and keeps and logs nothing. A code
works once, within 10 minutes. This doesn't protect against the server's owner changing
the page itself.

History is kept in the browser's local storage. A share link holds the whole
result after the `#`, which browsers don't send to the server, so nothing is
stored there, unless they choose a short link (`server/links.go`). Anyone can edit such a link, and the page says so. With the test log on, the page also
sends the result of each new test to the server: `server/testlog.go` keeps them, and `server/admin.go`
shows them.

`web/answer.ts` picks the one answer on the first screen, from the best evidence saved in the browser.
`web/diagnose.ts` turns a result into the grade, ratings and advice. Its limits
and where they come from are at the top of the file.

## How it measures


- 5 parallel HTTP/1.1 connections, 2 s warm-up discarded, then an 8 s average.
- If the browser reaches the site over HTTP/2 or 3, requests would all share one
  connection, so the data goes over WebSockets instead: each has its own. If a
  proxy blocks those, the test shares one connection and the page says so.
- Download is counted in the browser as bytes arrive.
- Upload is counted on the server as bytes arrive, and each ping brings the
  count back. It is sent in 4 MB pieces because Safari loads each piece into
  memory first.
- Ping is the median of 20 requests on a warm connection, then measured again
  during each transfer. Jitter is the typical distance from the median; pings
  far above it are counted as spikes instead.
