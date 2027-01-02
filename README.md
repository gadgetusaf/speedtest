# Speed test

A speed test you can run yourself. It measures download, upload and ping, also while the
connection is busy, and then gives one answer: what is wrong, why, and what to try next.

## Start

With Docker, to try it on your own computer or network:

    docker run -d --name speedtest --restart unless-stopped -p 8080:8080 \
      -v speedtest:/data ghcr.io/gadgetusaf/speedtest -trust-proxy=false

Then open http://localhost:8080. From the source, with Node 24+ and Go 1.27+:

    npm install
    npm start            # http://127.0.0.1:8080, for this computer only

To put it on the internet, use [Compose behind a proxy](#running-it-with-docker) and read
[what to check first](#before-putting-it-on-the-internet).

| I want to | Go to |
|---|---|
| change a setting | [Settings](#settings) |
| see how busy the server is, or get alerts | [Monitoring](#monitoring) |
| keep a record of all tests | [Test log](#test-log) |
| stop someone from testing | [Block list](#block-list) |
| give visitors short links | [Short links](#short-links) |
| look after my parents' internet | [My homes](#my-homes), [Helping someone from afar](#helping-someone-from-afar) |
| update, back up or delete data | [Security updates](#security-updates), [What is kept](#what-is-kept) |
| find out who is to blame for outages | [Problem finder](#problem-finder) |
| change the code | [Development](#development), [How it measures](#how-it-measures) |

## What it does

- **Tests** end early once the speed has settled, so most take about 20 seconds. The page also says what a
  speed gets done, such as how long a big game takes to download.
- **Results** can be named, compared with your internet plan, repeated on a timer, shared as a link or image,
  exported, backed up and moved to another device.
- **Finding the problem:** a guided check tells slow Wi-Fi from a slow provider, a walk through your home finds
  bad Wi-Fi spots, two devices can be compared, and one download alone can be compared with several at once.
- **Keeping watch:** a drop monitor catches short outages, and a printable report shows when the connection is slow.
- **Helping others:** you can watch and guide someone's tests [from afar](#helping-someone-from-afar).
- **Data:** it counts what tests use, and can ask before passing a monthly limit.
- **As an app:** it can be installed, and opens offline to saved tests.
- **For whoever runs the site**, and off at first: a [log of all tests](#test-log) with trends, a
  [block list](#block-list), [short links](#short-links), a [test of one minute](#limits) that shows if the speed lasts, and [other homes](#my-homes) to look after.

[docs/wave-14.md](docs/wave-14.md) has the latest changes.

## Running it with Docker

Compose is for a server behind a reverse proxy. It needs `compose.yaml` from this folder, and
settings in a file called `.env` next to it. Host networking needs Linux. All of the settings
are optional for a first start; behind a proxy, set these:

    TRUST_PROXY=true                  # needed behind a proxy; the default is false
    TRUSTED_PROXIES=127.0.0.1         # the proxy's address, if it runs on this machine
    STATUS_ADDR=127.0.0.1:9090        # owner's pages; leave unset to keep them off
    OPERATOR='Example Co'             # who runs the site, for the privacy policy
    CONTACT=hello@example.com
    DAILY_GB=130                      # stop starting tests after this much data in a day
    MAX_TESTS=10                      # tests at the same time
    TESTS_PER_HOUR=30                 # per visitor

Then start it. The same command updates it later, and applies changed settings:

    docker compose pull && docker compose up -d    # the image GitHub built and tested
    docker compose up -d --build                   # or build it here

Then open http://127.0.0.1:8080.

**The network.** Compose uses the host network, so a first start needs no Docker network.
The server listens on `BIND_IP` and `PORT` itself, `127.0.0.1:8080` unless you change them.

**The proxy.** Point it at `http://127.0.0.1:8080`, or at `BIND_IP` and `PORT` if you changed those.
[What it must do](#before-putting-it-on-the-internet) is listed below.

**Keep others out.** The site listens on this computer only unless you set `BIND_IP`. Anyone who reaches it
without the proxy can fake their address, and so dodge the limits and the block list. Leave
`BIND_IP=127.0.0.1` if the proxy is on this machine, or set `BIND_IP=0.0.0.0` and have your host's firewall
let only the proxy in.

**The status port.** Leave `STATUS_ADDR` unset, or set `STATUS_ADDR=127.0.0.1:9090`. Compose
passes that address to the server as it is, because host networking has no separate published port.

**Proxy trust.** Set `TRUST_PROXY=true` behind a proxy. If others can reach the port, also set
`TRUSTED_PROXIES` to the proxy's address: `127.0.0.1` when the proxy is on this machine.

**Without Compose**, options go after the image name, as in [Start](#start). To build the image yourself:

    docker build -t speedtest .
    docker run -p 8080:8080 speedtest -trust-proxy=false -tests-per-hour=60

## Settings

Names in capitals go in `.env` for Compose; put values with spaces, `#` or `$` in single quotes. Options with a
hyphen go after the image name in `docker run`, or after `npm start --`. With a setting that can't work the
server doesn't start, and `docker compose logs` says why.

### Limits

| In `.env` | Option | Default | What it does |
|---|---|---|---|
| `MAX_TESTS` | `-max-tests` | 10 | Tests at the same time. More than the server's connection can carry gives everyone low results. |
| `TESTS_PER_HOUR` | `-tests-per-hour` | 30 | Tests per visitor (IPv4 address or IPv6 /64) per hour. Also allows only 3 at once each. An IPv6 /48 gets 4 times that an hour, and 6 at once. Of drop monitors, help sessions and moves to another device it may have twice as many open as one visitor, and start 4 times as many an hour. |
| `DAILY_GB` | `-daily-gb` | 0 | Stops starting tests after this much data in a UTC day. Without `-data-dir`, restarting resets the count. |
| `VISITOR_GB` | `-visitor-gb` | a quarter of `DAILY_GB` | The same for each visitor, so that one can't use up everyone's. An IPv6 /48 counts as one visitor here. `0` lifts it. Restarting resets it. |
| `LONG_TEST` | `-long-test` | false | Offers "Does the speed last?", which tests one way for 60 seconds. Each run moves about 750 MB at 100 Mbps and 7.5 GB at a gigabit, and holds one of `MAX_TESTS` for over a minute. All limits here count it. Set `DAILY_GB` if your traffic costs money. |
| `TRUST_PROXY` | `-trust-proxy` | false | Reads visitors' addresses from `X-Forwarded-For`. Set `true` behind a proxy. Use `false` if visitors connect without a proxy, or they can fake their address and dodge the limits. |
| `TRUSTED_PROXIES` | `-trusted-proxies` | whoever connects | Believes `X-Forwarded-For` only from these addresses or ranges, with commas between. See [the proxy's address](#before-putting-it-on-the-internet). |

`0` turns a limit off. Limits apply when a test starts, and one under way may finish. Only a
test that moves data for more than 35 seconds, once the data of the day is used up, is cut off. Of this site's
own tests, only the one of `LONG_TEST` takes that long. Without it, a minute is no more than the server lets
any test take; the setting only decides whether the page offers it.
A usual test moves 10 to 20 seconds' worth of the visitor's connection: roughly
130 to 260 MB at 100 Mbps each way, and 1.3 to 2.6 GB at a gigabit each way. Each direction
ends once its speed and ping have held still for 3 seconds, and usually after 10 seconds at the latest. On a slow
connection whose answers come late, an upload can take longer.

### Results and looks

| In `.env` | Option | Default | What it does |
|---|---|---|---|
| `SITE_NAME` | `-site-name` | Speed test | The site's name, up to 40 characters. |
| `ACCENT` | `-accent` | blue | The color of the Start button, other main buttons and the icon, such as `'#0a7d4f'`. Keep the quotes. |
| `HIDE_BUSY_PING` | `-hide-busy-ping` | false | Leaves out ping under load, its grade and the advice based on it. For a [proxy that adds delay](#before-putting-it-on-the-internet). |
| `MAX_DOWNLOAD`, `MAX_UPLOAD` | `-max-download`, `-max-upload` | 0, unknown | The most Mbps a visitor can get through this server, proxy included. Results of 90% of that or more then read "at least". With both set, a test is only marked as slowed by others if all tests together reached half of one of them. |
| `SIGNAL_SHORTCUT` | `-signal-shortcut` | none | The iCloud link of a shortcut for [Wi-Fi signal on iPhone](#wi-fi-signal-on-iphone). |

To find the most your server can deliver, take the best of a few tests from a line that is surely faster,
at a quiet time. Rather too high than too low: too low excuses real faults.

### Privacy policy

These fill in the policy at `/privacy`.

| In `.env` | Option | Default | What it does |
|---|---|---|---|
| `OPERATOR` | `-operator` | empty | Who runs the site. |
| `CONTACT` | `-contact` | empty | An email or `https://` address. |
| `HOSTING` | `-hosting` | empty | Hosting company and country, such as `'Example Host, Germany'`. |
| `PROXY_LOGS` | `-proxy-logs` | empty | How long the proxy keeps visitors' addresses, such as `'7 days'`. Match all of its logs, as visitors see this. Without it, the policy says a proxy may keep them. |

### Owner's pages and what is stored

All off at first.

| In `.env` | Option | Default | What it does |
|---|---|---|---|
| `STATUS_ADDR` | `-metrics-addr` | off | Where your private pages and `/metrics` answer: `127.0.0.1:9090` in `.env`, `:9090` as an option. Compose uses this address as it is. Never make that port public. See [Monitoring](#monitoring). |
| `ADMIN_PASSWORD` | none, see below | none | For all of those but the status page and `/metrics`. At least 12 characters. |
| `SECUREADMIN` | none, see below | off | `1` takes that password off. Only behind a proxy with a sign-in; [read this first](#monitoring). |
| `ADMIN_HOSTS` | `-admin-hosts` | empty | The only names that pages without a password answer to, such as `status.example.com`, separated by commas. IP addresses and local names always work. See [Monitoring](#monitoring). |
| `LOG_DAYS` | `-log-days` | 0, off | Keeps a record of each test for up to this many days, at most 400. See [Test log](#test-log). |
| `LOG_ADDRESSES` | `-log-addresses` | full | What the records keep of visitors' addresses: `full`, `short` (the first part, a /24 or /48) or `none`. Changing it [doesn't change older records](#test-log). |
| `LOG_MAX_MB` | `-log-max-mb` | 500 | The most room for the records. Then the oldest days are deleted first. One visitor can fill a 200th of it a day, or 0.5 MB if that is more. A whole IPv6 /48 counts as one visitor here. |
| `TIME_ZONE` | `-time-zone` | empty, UTC | Your time zone for the hours in [Trends](#test-log), such as `America/New_York`. |
| `LINK_DAYS` | `-link-days` | 0, off | Lets visitors make [short links](#short-links) to their results, kept for this many days, at most 365. |
| `HOMES` | `-homes` | 0, off | The most [homes](#my-homes) that can be watched here, up to 100. |

`ADMIN_PASSWORD` and `SECUREADMIN` are environment variables and not options, as options show in the list of
running programs. With `docker run`, your pages need a port and a password:

    docker run -d --name speedtest --restart unless-stopped -p 8080:8080 -p 127.0.0.1:9090:9090 \
      -v speedtest:/data -e ADMIN_PASSWORD='...' \
      ghcr.io/gadgetusaf/speedtest -trust-proxy=false -metrics-addr=:9090

### Addresses and folders

| In `.env` | Option | Default | What it does |
|---|---|---|---|
| `BIND_IP` | `-addr` | `127.0.0.1` | Where the site listens: this computer only, or `0.0.0.0` for all of this machine's IPv4 addresses. |
| `PORT` | `-addr` | 8080 | The port on that address. |
| `IMAGE` | none | `ghcr.io/gadgetusaf/speedtest:latest` | With a commit's full number instead of `latest`, stays on one version, or [goes back](#security-updates). |
| none | `-addr` | `127.0.0.1:8080`, all addresses in Docker | Where the server listens. Docker's health check follows it. Compose sets it from `BIND_IP` and `PORT`. |
| none | `-data-dir` | `/data` in Docker, else none | Folder for all that is [kept over a restart](#what-is-kept). The test log, short links and homes need it. |

## Before putting it on the internet

**You**

- Set `DAILY_GB` if your host charges for traffic, and the three policy settings `OPERATOR`, `CONTACT` and
  `HOSTING`. Have the policy checked if laws such as the GDPR apply to you, above all before you
  turn on the test log.
- Let visitors reach the server only through the proxy. If it runs on the same machine, publish the port
  with `-p 127.0.0.1:8080:8080`. Compose already uses `BIND_IP=127.0.0.1`.
- Set `TRUST_PROXY=true` behind a proxy. If others can reach the port, also set `TRUSTED_PROXIES` to the proxy's address, or they can pretend to be
  anyone and dodge the limits and blocks. Use the proxy's own address, not a whole range. With Compose on the
  host network, a proxy on this machine is `127.0.0.1`. If the address is wrong, all visitors count as one, and
  the server's log says so.

**The proxy**

- It must provide HTTPS. Sharing, copying links, moving history to another device, My homes and helping someone
  need it.
- It must use HTTP/1.1 towards browsers, or let WebSockets through with a connection for each, because HTTP/2
  squeezes the test's five connections into one. Some proxies also offer WebSockets over HTTP/2 (RFC 8441), which
  puts them on one connection again. Fast lines then read low, and the page can't notice. Turn that off: in HAProxy
  with `h2-workaround-bogus-websocket-clients` in the `global` section, or `alpn http/1.1` on the `bind` line. The drop monitor and helping someone always need WebSockets.
- It must pass the `Host` header on unchanged: `proxy_set_header Host $http_host;` in nginx, `ProxyPreserveHost On`
  in Apache. Otherwise the speed test itself, the drop monitor, the Wi-Fi walk, My homes and helping someone fail in some
  browsers. The server's log says so once.
- It must pass data on as it arrives, not store it first.
- It must add visitors' addresses to `X-Forwarded-For`. Only the last address is read, so a second proxy
  in front, such as Cloudflare, would be mistaken for the visitor.
- It must accept 4 MiB uploads (nginx allows 1 MB unless told otherwise). With 16 MiB, uploads from
  far away read more exactly.
- For moving history, it must let a request wait 20 seconds for its answer, as they normally do.
- Some proxies add delay of their own when busy, which the page would blame on the
  visitor's connection. NetBird's added over 100 ms here. To check, compare `ping`
  to the server with the page's busy ping. If they differ a lot, use `HIDE_BUSY_PING=true`.

**Without a proxy**

- Set `TRUST_PROXY=false`.
- Check that visitors have different addresses inside the container. Docker
  Desktop hides them, and so can IPv6; then everyone shares one hourly limit. On
  Linux, `--network host` avoids this and is also fastest.

## Looking after the site

### Security updates

GitHub rebuilds and publishes the image every Monday with the latest Go fixes, after
checking for known vulnerabilities. First note which version you have, in case you want
to go back: the full number under "Version" on the [status page](#monitoring), or in the log:

    docker compose logs | grep version

Then get the new one:

    docker compose pull && docker compose up -d

With `docker run`, restarting isn't enough. Get the new image, remove the container, and then repeat the whole
`docker run` command that you started it with. What is in the volume (`-v`) stays:

    docker pull ghcr.io/gadgetusaf/speedtest
    docker stop speedtest && docker rm speedtest

To go back to an older version, set [`IMAGE`](#addresses-and-folders) to `ghcr.io/gadgetusaf/speedtest:` and the number
you noted, and run `docker compose up -d`. First take settings
that version doesn't have yet out of `.env`, or it won't start; `docker compose logs` then names the first one. If your
`compose.yaml` still joins a Docker network for the proxy, get the newest one too, as it passed every setting, also unused ones.

GitHub pauses the weekly build after 60 days without a commit; the Actions tab has a
button to turn it back on. A weekly build without other changes has the same number; only the Go version under
"Version" is newer. An image you build yourself calls itself a development build, unless you add
`--build-arg COMMIT=… --build-arg COMMIT_DATE=…`.

### Monitoring

With [`STATUS_ADDR`](#owners-pages-and-what-is-stored) set, a status page shows tests, data used and refusals, since the
last restart and since counting began, and which version runs. It reloads every 15 seconds until you choose Stop refreshing. It has no password. The test log, block list, short links and homes are at the same address, behind
`ADMIN_PASSWORD`. The safest address is `127.0.0.1:9090`, opened
from your computer with

    ssh -L 9090:127.0.0.1:9090 you@your-server      # then open http://127.0.0.1:9090

`STATUS_ADDR=0.0.0.0:9191` opens it on all addresses, at `http://your-server:9191`. Anyone can then
read the status page unless a firewall stops them, and your password for the other pages travels
unprotected. If you do this, let only your own address in, with your hosting company's firewall or a router.
**With `docker run -p`, `ufw` on the server doesn't protect this port**, as Docker's published ports bypass it.
Compose uses the host network, so a firewall on the server can.
Open it by IP address or under another name than the site's own: a browser that has visited the site over HTTPS
refuses plain HTTP on every port of that name.

`SECUREADMIN=1` takes the password off all these pages, for when your proxy asks for a sign-in before it lets
anyone through. `ADMIN_PASSWORD` is then not needed, and not used if it is set. The server can't tell who came
through the proxy: **whoever reaches the port directly can read every visitor's address, and delete or block at
will.** Before you set it:

- Turn on the proxy's sign-in.
- Leave `STATUS_ADDR=127.0.0.1:9090`. A proxy on the server itself reaches the pages at
  `http://127.0.0.1:9090`. No open port is needed.
- If the proxy is on another machine and you must open the port, let only the
  proxy in with a firewall, then check from elsewhere, such as a phone on mobile data, that
  the port doesn't answer. With `docker run -p`, don't rely on `ufw`, as above.

Another website can point a name of its own at your server and have your browser read pages that need no
password: the status page and `/metrics`, and with `SECUREADMIN=1` all of them. So set `ADMIN_HOSTS` to the name
you or your proxy use. IP addresses, `localhost`, names without a dot and those ending in `.local`, `.internal` or
`.home.arpa` always work. Without `ADMIN_HOSTS`, other names only work in an address without a port: for
`http://status.example.com:9191`, also in Prometheus, it must be set.

A VPN address also works, but if the VPN isn't up when the server starts, it can't
use the address and **the whole site stays down**. Anyone who can reach `STATUS_ADDR`
can open the status page too, and with `SECUREADMIN=1` all of these pages.

`/healthz` answers `ok`; Docker checks it every 30 s. `/metrics` is in Prometheus
format, and names the version in `speedtest_build_info`. Worth an alert:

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
and problem finder results stay in the visitor's browser, and tests from before can't be added. A comparison with a single download
and the test of one minute are recorded as such, without their speeds.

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
- **Record numbers.** After a test, the page shows the number of its record under "All the numbers", and
  the visitor's browser keeps it with the test. Enter it on `/tests` to open that record, whatever
  `LOG_ADDRESSES` is. It gives visitors no access. It also doesn't prove whose test it was, as anyone can pass it on.
  A record can still be missing if the disk was full.
- **Results come from visitors' browsers**, so they can be made up. A result that needs more data
  than the server moved is marked "doesn't add up".
- The page and the port have no HTTPS. Use the SSH tunnel, or a VPN.
- If the disk is full or too slow, tests go on without a record. The status page and
  `speedtest_log_dropped_total` count those.
- Refusals are counted per visitor and hour, and written when the hour is over. Until then the list of refused tests
  shows them separately, and saved files leave them out.
- The records are one file per day in the data folder; see [What is kept](#what-is-kept).
- **Keeping less of addresses** with `LOG_ADDRESSES` only changes new records, as the server never rewrites old ones.
  While older ones still have more, it warns at each start and on `/tests`, and the privacy policy says so. They
  go when their time is over. To delete them sooner, search `/tests` for `0.0.0.0/0` and use "Delete everything
  from", then do the same with `::/0`. That deletes all records with an address, whole and from all days; with `short`, also
  the new ones. Names stay until you delete them at `/names`.
- **Turning it off** stops new records but leaves the old ones, and the policy then says that none
  are kept. Until you delete them, the server warns at each start. This deletes all records, names and notes for good,
  and lists the files that are left. None should start with `tests-` or `names`:

      docker run --rm --volumes-from "$(docker compose ps -aq speedtest)" alpine sh -c 'rm -f /data/tests-*.jsonl* /data/names.json*; ls /data'

  Run it in the folder with your `compose.yaml`. With `docker run`, it is `--volumes-from speedtest` instead.

**Trends**, at `/trends`, shows typical speeds by hour, weekday, browser and network, and names the
slowest hour and day if they stand out. The hours are in UTC unless
you set `TIME_ZONE`, which also knows when the clocks change. The days you choose always begin at midnight UTC, as on `/tests`. You can enter a fixed difference in hours on the page instead. Different people test at
different hours, so a slow hour can also mean slow visitors.

**Names and notes.** On a test's own page you can name its address or a range, such as "Office", and write a
note. Lists and exports show both, and you can search for a name. Notes go with their test; names stay
until you delete them, at `/names`. With `LOG_ADDRESSES=short` you can name ranges from a /24 (IPv6: /48) up, and with `none` you can't give new names.

### Block list

With `ADMIN_PASSWORD` and `STATUS_ADDR` set, `/blocks` on the status page's address blocks an address or range for
1 to 365 days. The test log isn't needed. Blocked visitors can read the page, but can't run tests, watch for drops,
move their history, make short links, help someone or use My homes. A drop monitor, Wi-Fi walk or help session that is already open ends within about a minute. The page then says that the site ended it on purpose, and counts no dropout. The privacy policy then says that you may save blocked addresses.

- Many homes can share one address, and one block then stops them all.
- If the proxy doesn't pass on visitors' addresses, everybody looks the same, and one block stops everybody.
- Blocks go on to their end even if you take the password away, and also if the data folder can't be written. If the
  list itself can't be read, the server doesn't start.

### Short links

With `LINK_DAYS` set, "Make a short link" under a result gives an address such as
`https://speedtest.example.com/r/k7f3qw2m`. The server keeps that result and the day the link was made, without a name or address, for
that many days or until the visitor deletes it, and the policy says so. Nothing but results can be stored.
Each visitor can make 20 an hour and have 100 (an IPv6 /48: 80 and 200), and there can be 10,000 at a time. A restart forgets who made which, so those then start again. To delete one for someone, use `/links` on
the status page's address. It also shows how many were made each day, and can delete all of a day, for when somebody fills the
list. A page that still shows a deleted one goes back to the long link. The server's log says once when it is full. The long link still works for ever and stores nothing.

With `LINK_DAYS=0` again, old links no longer open, and each is still deleted when its time is over. Until then
visitors can't delete theirs themselves.

### My homes

Look after other homes from this page, such as your parents', with a problem finder in each. In `.env`:

    HOMES=5                           # at most 100; 0 is off
    STATUS_ADDR=127.0.0.1:9090        # for the page that makes invitations
    ADMIN_PASSWORD='...'              # needed, at least 12 characters, unless SECUREADMIN is on
    CONTACT=hello@example.com         # needed for messages when a home goes silent

Open `/homes` on the status page's address and make an invitation. It works once, for 7 days. At that home, run

    ./finder pair -site=https://speedtest.example.com -invite=CODE -name="Mum's place"

Use `sudo` for a finder that is installed on Linux, and `docker exec -it finder /finder pair …` with Docker.
If the answer gets lost, run it again: the invitation still works. It shows a link and a QR code; open it on your phone or computer. Everyone with the link can see the home,
and delete it, but not change what it says. The server can't read names, speeds or outages, but sees when a home sends something and
how much. Under Details, the page says from which month the finder there is. A home counts as silent after 5 minutes: that can be an outage, a power cut or just a computer
that is off. It is deleted after 90 days without contact. A server that stands in the home it watches can't
tell anyone when that home is offline. Setting `HOMES=0` deletes nothing; delete the `homes` folder in the
data folder yourself.

`./finder pair` shows the link again. If the home was deleted on the site, `./finder pair -invite=CODE` with a new
invitation pairs it again and makes a new link. `./finder unpair` deletes the home on the site; with `-force` it only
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

With Compose, everything is in the Docker volume `data`, which `docker compose down` keeps and `docker compose down -v` deletes:

| File | Holds | Until |
|---|---|---|
| `totals.json` | counts for the status page and the daily limit, saved every 10 seconds | you delete it |
| `blocks.json` | blocked addresses | each block ends |
| `links.json` | results behind short links | each link's own end, also after you set `LINK_DAYS=0`, or deleted |
| `tests-*.jsonl` | the test log | `LOG_DAYS` |
| `names.json` | names and notes | you delete them; notes with their test |
| `homes/` | each home's encrypted results and state, and the devices that get messages | the home is deleted, or silent for 90 days |
| `homes/invites.json` | open invitations, without their codes | used, canceled or 7 days old |
| `homes/push-key.json` | this site's key for sending messages to browsers | you delete it; then messages have to be turned on again |

With `docker run`, it is in the volume that you give with `-v speedtest:/data`; without one, it goes with the
container. To copy the files out, into a new folder with the date and time in its name:

    docker compose cp speedtest:/data "./speedtest-backup-$(date +%Y-%m-%d-%H%M)"

Don't copy into a folder that is already there: the new files would end up in a `data` folder inside it, beside the old
ones. If your `speedtest-backup` from earlier has a `data` folder in it, that is the newer copy.

To put a copy back, also on a new server with your `compose.yaml` and `.env`, put its folder's name in the second line:

    docker compose create && docker compose stop
    docker run --rm --volumes-from "$(docker compose ps -aq speedtest)" --mount "type=bind,src=$PWD/speedtest-backup-2027-01-31-0930,dst=/from,readonly" alpine sh -c 'cp -a /from/. /data/ && chown -R 65532:65532 /data'
    docker compose start

With `docker run`, use `docker cp`, `docker stop speedtest`, `--volumes-from speedtest` and `docker start speedtest` instead. The
second command replaces files of the same name and leaves the others. Don't use `docker compose cp` for this: the
files would belong to another user than the server's, 65532, and then it can't read them and doesn't start.

If the clock looks wrong when the server starts, more than an hour behind the last use of this folder or more than 2 days
ahead of it, the server says so and deletes nothing old until it has run for an hour. Restarts don't begin that hour
anew. That also happens after a break of more than 2 days.

The time limits don't reach copies, so delete those yourself. A file with damaged contents is renamed to
`.damaged`, and the server starts without it. A damaged `names.json` is kept for at least 7 more days, so that you can
save names out of it. The log says until when.

## Problem finder

A separate program for a computer at home that is always on. It checks the router, the
provider, the internet and name lookups, and says which one failed. Its results can be
opened on the speed test page, which adds the provider's outages to the report.

### Installing it

On a Mac or Linux, in a terminal. The first line is for a Mac with an Apple processor;
instead of `macos-arm64` it can be `macos-intel`, `linux-amd64`, `linux-arm64` or
`linux-arm` (older Raspberry Pi):

    curl -fL -o finder https://github.com/gadgetusaf/speedtest/releases/download/finder/finder-macos-arm64
    chmod +x finder
    ./finder check             # each step once, now
    sudo ./finder install      # start it now, and with the computer

Downloaded with a browser instead, a Mac says "Apple could not verify" it and doesn't open it, because the
finder isn't signed with Apple. Click Done, not Move to Trash, and allow this one file:

    xattr -d com.apple.quarantine ~/Downloads/finder-macos-arm64
    mv ~/Downloads/finder-macos-arm64 finder

Then go on with `chmod` above.

On Windows, in PowerShell:

    curl.exe -fL -o finder.exe https://github.com/gadgetusaf/speedtest/releases/download/finder/finder-windows-amd64.exe
    .\finder.exe install

For Windows on an Arm processor, it is `finder-windows-arm64.exe`.

On Linux, `sudo ./finder install` takes along the results, alerts and pairing that you had without `sudo`, and says what it
took. Installing as administrator on Windows does the same for a finder of the same Windows account. One that another account
installed for itself stays, and starts again when that account logs in: run `.\finder.exe uninstall` there, without admin rights. If you started that finder with `./finder run`, stop it first;
while it runs, nothing is installed.

On Windows, open PowerShell with "Run as administrator" to install it for the computer. It then starts with Windows
and runs while nobody is logged in, under an account with few rights. `report`, `alert` and the like need such a
PowerShell too. Installed without admin rights, it only runs while you are logged in.
For tests inside your home, install it with `-home`: that also lets your devices through Windows' firewall.

Then `./finder report` prints what it found in the last 30 days (`-days=90` for all), and `./finder export` writes the file to open on the
page. On Linux both need `sudo`. `uninstall` removes it and keeps the results, and says where they are. Installing
again with a newer download updates it. `./finder version` says which version a download is; the log of an installed one says it at each start. Without options it keeps those from before and shows them. With any option, only
the ones you give count, and it says what changed or was dropped. `install -fresh` clears them all, and so does `uninstall`.
Going from an install for yourself to one as administrator on Windows, give them again.

Linux home servers can use Docker instead. Docker on a Mac or Windows computer can't see
the home network, so use the program there.

    docker run -d --name finder --restart unless-stopped --network host \
      --cap-drop ALL --cap-add NET_RAW -e TZ=America/New_York -v finder:/data \
      ghcr.io/gadgetusaf/speedtest-finder
    docker exec finder /finder report
    docker exec finder /finder export -o - > finder-results.json

Options go at the end, after the word `run`. Without that word it watches nothing:

    docker run -d --name finder --restart unless-stopped --network host \
      --cap-drop ALL --cap-add NET_RAW -e TZ=America/New_York -v finder:/data \
      ghcr.io/gadgetusaf/speedtest-finder run -site=https://speedtest.example.com -tests=4 -monthly-gb=20

To update it or change options, run these two, then the whole `docker run` command again. The results stay:

    docker pull ghcr.io/gadgetusaf/speedtest-finder
    docker stop finder && docker rm finder

To stay on one version or go back, put `:` and a commit's full number after the image's name. `docker exec finder /finder version`
shows the one you have, to note before an update. Versions from before
January 2027 don't have one.

### What it can tell

It also says in which hours pings got lost or slow, and where: at home, on the line or
beyond. To see where delay builds up while the connection is busy, run `./finder lag` and
start a speed test when it says so. It takes a minute, and works without installing.

After a day it also says if your usual name service is much slower than Cloudflare's, Google's
or Quad9's, and when name lookups fail, if one of those still worked. Changing it isn't free:
ad blockers, parental controls and company networks often work through the usual one.

### Speed tests

It can also test your speed at random moments, and tell whether slow hours were your own use:

    ./finder test -site=https://speedtest.example.com            # once, now; -json for scripts
    sudo ./finder install -site=https://speedtest.example.com -tests=4 -monthly-gb=20

- `-tests` is how many a day at most, up to 24. The default is none. They wait for a quiet line if the finder can
  see how busy it is.
- `-monthly-gb` is the most data they use in a month: 20 if you don't say, 0 for no limit. A fast line uses more for
  each test, so there are then fewer a day, spread over the whole month. About 20 GB allow one a day at 500 Mbps
  each way. A little is kept for tests after an outage or a low result.
- After an outage of 2 minutes or more, the next test comes within about half an hour of the internet's return, to see
  if the line is as fast as before, unless the computer is then on another network, such as a phone's hotspot. That happens at most every 3 hours, and not
  once the month's data is used up.
- A result under 80% of what is usual is tested once more after 10 minutes before it counts as low.
  [Alerts](#alerts) can tell you about those.
- Each result says if the computer was on a cable or Wi-Fi, and how fast its network port runs, if the system tells.
  In a virtual machine or through a VPN that stays unknown. Where a VPN, Wi-Fi or the port may be the reason for a low
  result, the report says so, and the report for your provider leaves out tests over Wi-Fi or through a VPN if there are others. Tests through a VPN are only compared with each other.
- Many routers count their traffic and tell it over UPnP. If yours does, the finder reads the totals
  every 10 seconds and changes nothing. If it doesn't, the report leaves this out. `-no-router` turns it off.
- If the site is far away, with a ping of 80 ms or more, the upload can read a few percent lower than on the page.
- `./finder check` says whether your router counts. This hasn't been tried with many routers yet.

### Tests inside your home

To find out whether Wi-Fi or the internet line is the limit, test inside your home:

    ./finder home -site=https://speedtest.example.com
    docker exec -it finder /finder home        # with Docker, if it was started with `run -site=...`

It opens a page on port 7575 for 15 minutes and shows a link and a QR code. A phone in your Wi-Fi tests
to this computer, which then tests its own line, and the page says which is slower. You can walk around
and compare rooms. `-home` with `run` or `install` keeps the page open, and `-port` changes the port.

- It is most useful with this computer on a cable. The page says if it isn't, or if that isn't known.
- Only devices in your home that have the link can use it. The link isn't encrypted on its way, so
  someone who can listen in on your network could use it too, to run tests.
- The line tests count towards `-monthly-gb`, and there are at most four an hour. One that
  the site refused before it used any data doesn't count. Their results are kept with the
  finder's others, and go wherever those go. They help it learn how fast your line is, but don't count as usual or low.

### Alerts

To get a message after an outage, or when the internet gets slow, set up alerts. They work with [ntfy](https://ntfy.sh), Slack,
Discord and Home Assistant; other addresses get plain text:

    ./finder alert                             # on Linux with sudo once it is installed
    docker exec -it finder /finder alert       # with Docker

It asks for the address, sends a test message, and a running finder uses it within a minute.
Run it again to see what is on, or to change it: pressing Enter keeps the address,
and without `-after` the shortest outage to tell about stays as it was.
`./finder alert -off` stops the alerts and deletes the address.

- During an outage nothing can be sent, so the message comes when the internet is back. Outages
  under 2 minutes are left out; `-after=10m` changes that. If you watch your own site, you hear
  after 2 minutes that it is down, and again when it is back.
- Messages about slow internet are off unless you say yes when asked. They need the finder's own [speed tests](#speed-tests),
  so `-tests`. You get one when two tests in a row were under 80% of usual, and one when a test is back at 80% or more.
  Tests while your home or others used the line or the site don't count as low, nor do those that someone asked for.
  The message says if the computer was on Wi-Fi or used a VPN, or if it isn't known what else your home was doing. If it stays slow
  for 30 days, that becomes the usual speed and no second message comes.
- There is at most one message every 15 minutes, with everything since the last one. If it can't
  be sent, it is tried again for a day, also after a restart.
- To hear about an outage while it lasts, or about a power cut, enter a second address when asked,
  such as a check at [Healthchecks.io](https://healthchecks.io). The finder calls it every
  5 minutes, and that service alerts you when the calls stop.
- Times in the messages name their time zone. If you change the computer's time zone, restart the finder: until then it
  goes on with the old one.
- The address works like a password, so the finder never prints, logs or exports it. It is
  kept in `alert.json` beside the results, where only the finder and administrators can read it.
  It must start with `https://`, unless it is inside your home network.
- The service learns your home's internet address and when the internet was out, and with messages about
  slow internet also your speeds. Messages don't contain names or addresses.

### Good to know

- Slow pings on the line often come from big downloads or uploads at home. Unless your router counts
  its traffic, the finder can't see those, so they don't prove a fault of the provider. Lost pings
  are stronger evidence.
- Use a cable if you can: over Wi-Fi it can't tell bad Wi-Fi from a broken router.
- `check` also says if there may be a second router in a row, or if your provider seems to share your address among
  several homes. Those are hints, as providers use such addresses inside their networks too.
- On a Mac or Linux, `check` also says if packets of full size seem to vanish on their way without an error, which can make
  some sites hang. That is a hint too, as some networks block long pings. It tries this over IPv4 only.
- If the computer sends its internet traffic through a VPN, the provider is hidden and
  the finder says so.
- `-site=https://speedtest.example.com/healthz` after `install`, `run` or `check` also
  watches your own site. If its certificate is wrong, the finder also connects to Cloudflare, Google and Quad9 over
  HTTPS, to tell a broken site from a sign-in page that answers for everyone. Such a sign-in page can count as working internet.
- It pings Cloudflare, Google and Quad9, which see your address, and looks up made-up names
  under `example.com`. It uses about 17 MB a day without speed tests. It opens no port unless you
  use `home`, and sends results nowhere unless you set up alerts or [pair it with a site](#my-homes).
- To compare name services it looks up `www.google.com`, `www.wikipedia.org` and `www.apple.com`
  every 5 minutes, at your usual service and one of those three. They see only these fixed
  names, never what anyone visits. It doesn't do this on a VPN.
- Results are updated once a minute and kept for 90 days.
- The programs aren't signed. Downloaded with a browser instead of the commands above,
  macOS and Windows warn about them. `SHA256SUMS` beside the downloads has their checksums.
- To check that a download was built from this project's code on GitHub, use [GitHub's `gh`](https://cli.github.com), signed in:
  `gh attestation verify finder --repo gadgetusaf/speedtest`, with the file's name instead of `finder` if it differs.
  Downloads from before January 2027 fail this check.
- `./finder run` watches without installing. On Linux that may need
  `sudo sysctl -w net.ipv4.ping_group_range="0 2147483647"` first.
- It watches over IPv4, and checks IPv6 beside it every 20 seconds if the computer has a usable address
  for it. If only one of them fails, it says which. Trouble with IPv6 alone isn't counted as an outage
  and sends no alert, as programs go on over IPv4. If a connection only has IPv6, everything is watched
  over that. Tests inside your home and the router's traffic count need IPv4.

## Development

Needs Go 1.27+ and Node 24+. `accuracy` also needs iperf3 and Chrome
(set `CHROME` to its binary if it isn't in the usual macOS location).

    npm start            # http://127.0.0.1:8080
    npm run dev          # live-reloading page; needs `npm start` running too
    npm test             # unit tests of the page, engine and server
    npm run test:page    # uses the page in Chrome, about 2 min
    npm run accuracy     # engine vs iperf3 on simulated links, about 50 s; add -- far for distant ones

Accuracy sets are `basic`, `fast` (gigabit and up), `far` (distant servers), `bloat` (links that queue
data, so ping under load has a known answer), `rough` (unstable links) and `http2`
(through an HTTP/2 proxy, Chrome only).
Run them one at a time: a busy computer inflates ping and can lower speeds.
Browsers are `chrome`, `firefox` and `simulator` (iPhone Safari; boot one first):

    npm run accuracy -- fast simulator
    npm run accuracy -- basic chrome full    # tests that never end early

To test from another device, run `go run . -bench -addr 0.0.0.0:8080` in
`server/` after a build, open `/bench` on that device, and the result is logged
in the terminal. Anyone on the same network can reach it while it runs.

- `engine/`: measurement engine, runs in a Web Worker
- `server/`: Go server; the built page is embedded in its binary
- `.github/workflows/check.yml`: tests every push; from `main`, also publishes the images
  and the finder's downloads
- `server/cmd/finder/`: the problem finder; `scripts/finder-net.sh` tests it on a small
  simulated network in Docker, and `scripts/finder-build.sh` builds the downloads
- `scripts/image-tag.sh`: gives an image its commit's number in the weekly run, if it has none yet
- `scripts/still-newest.sh`: keeps an old run that is started again from publishing an older version
- `scripts/page-starts.sh` and `scripts/finder-image.sh`: try both Docker images before they are published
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
shows them. The server answers with the record's number, which `web/number.ts` keeps in the browser.

`web/answer.ts` picks the one answer on the first screen, from the best evidence saved in the browser.
`web/diagnose.ts` turns a result into the grade, ratings and advice. Its limits
and where they come from are at the top of the file.

## How it measures

- 5 parallel HTTP/1.1 connections, 2 s warm-up discarded, then an average over 3 to 8 s:
  it ends once the speed and ping have settled.
- If the browser reaches the site over HTTP/2 or 3, requests would all share one
  connection, so the data goes over WebSockets instead: each has its own, unless the
  [proxy](#before-putting-it-on-the-internet) offers WebSockets over HTTP/2. Over HTTPS
  that also happens if the browser doesn't say which version it uses. If a
  proxy blocks them on HTTP/2 or 3, the test shares one connection and the page says so.
- Download is counted in the browser as bytes arrive.
- Upload is counted on the server as bytes arrive, and each ping brings the
  count back. It is sent in 4 MB pieces because Safari loads each piece into
  memory first, and in up to 16 MB where answers take long. To a server 80 ms or more away it goes over WebSockets if they get
  through, as waiting for each piece's answer reads low there.
- To spare the server's processor, Linux sends downloads from a file in memory without copying them
  (`server/payload_linux.go`), and after an upload's first 256 KB, the server waits 0.2 ms after a read that brought
  little, except near the end of a request (`server/batch.go`). With 2 ms, uploads through a WireGuard tunnel lost packets.
- Ping is the median of 50 requests on a warm connection, spread over 5 seconds so that a short
  hiccup can't decide it. "Usually 14 to 18" leaves out the lowest and the highest tenth. Slow links
  get fewer requests, at least 10. Ping is measured again during each transfer. Jitter is the typical distance from the median; pings
  far above it are counted as spikes instead.
