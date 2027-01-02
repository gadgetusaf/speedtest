# Wave 14: a better page

Built December 30, 2026. The owner gave a free hand to make the page better. No new tools; what every visitor sees.

## What changed

- **Shorter tests.** A direction ends once, for 3 seconds after warm-up, the speed neither jumped (10% between half
  seconds) nor drifted (3%), and at least 20 pings show no queue still filling. Otherwise it takes its full 10 seconds,
  as before, and so do uploads to a server 80 ms away or more, which would read 2% lower. The rules are `steadySpeed` and `steadyPing` in `engine/stats.ts`.
- **The dial is the Start button.** The number takes its place during a test. Beyond 2.5 Gbps the dial grows to 10.
- **Live tiles** draw each curve during the test, and stay as the result.
- **"What your speed gets done"** gives times for a game, a film and photos, and how many 4K screens fit.
- **The last test** is shown to those who come back.
- **Tools are cards** in three groups: find the problem, keep watch, look back.
- **A color of its own:** the usual button is blue. `ACCENT` still replaces it.

- **Distant uploads** go over WebSockets when those get through. In pieces they read 2 to 9% low; now under 1%.
- **Whose fault it is** is said more carefully: tests slowed by others on the server, by a page in the background or by
  this server's own limit no longer count against the home or the provider, also in the printed report.
- **Every tool** was gone through: Wi-Fi check and walk, drop monitor, repeated tests, sharing, moving, help, My homes,
  the owner's pages, the finder and the server. `git log` has the details.

## Fixed after an audit

- **Lines with a long download queue** no longer fail with "it was interrupted, as when a device sleeps". The last
  answer's own delay is taken off before a gap counts as sleep, on the page and in the finder.
- **`VISITOR_GB`** limits what one visitor moves in a day: a quarter of `DAILY_GB` unless set. A test that moves
  data for more than 35 seconds is cut off once a daily limit is used up; ours need 32 at most.
- **`TRUSTED_PROXIES`** says whose `X-Forwarded-For` counts. Without it, whoever connects is believed, as before.
- **Tests in a background tab or over one connection** are remembered, and no longer count against anyone if there
  are better ones. The Wi-Fi check, the device comparison and the guide give no blame from them alone. Times of day
  and months are only compared among tests of one kind, and a helper hears of it too.
- **The finder** waits 3 seconds, not 1, before it calls silence an outage, so a full upload isn't one.

A second, deeper look found these:

- **Messages to phones** never left the Docker image, which had no root certificates. The failure also hid a silent home.
- **Open connections** have a limit: 3,000, and 500 from one visitor's own address. One computer could fill the memory.
- **Deleting** now reaches damaged files, half-written log lines and days dated in the future.
- **The finder** no longer counts sleep as part of an outage, nor splits one when the disk is slow. It keeps its results
  when the clock starts years ahead. A full line no longer counts as lost pings, as trouble with names or as a site
  that is down, unless answers take over 3 seconds.
- **A double tap** counts once where the second tap would hit something else, as with × in the list of tests.
- **Text twice as large** fits a phone; only wide tables scroll sideways. The Wi-Fi walk pauses for tests in other tabs.
- **Lines with a very long queue** get a result: a test goes on until it can compare two counts. If no ping
  came back during the download, its wait counts, so the page no longer calls such a line fine. The problem finder does the same.
- **A download that is cut off** for 5 seconds is an error, and no longer passes for a slow line.
- **Two tabs** no longer test at the same time.
- **Proxies that break WebSockets** no longer end the test. It goes on with plain requests, and says it may read low.
- **The answer and the guide** agree in more cases: a plan isn't the limit while one direction gets far less than it,
  and tests in other rooms don't count as a slow time of day.
- **Answers that come 3 to 30 seconds late** are no outage any more, as long as they keep coming. The problem finder
  says that the line is full instead.
- **Installing on Linux** takes along the results, alerts and pairing from a finder that ran without `sudo`.
- **One visitor** can have 100 short links at a time, and fill a 200th of the test log a day.
- **The status page and `/metrics`**, and with `SECUREADMIN=1` all of the owner's pages, refuse names that another website
  could point at your server. If you open them with a full name and a port, as in `http://status.example.com:9191`,
  put that name in `ADMIN_HOSTS`.
- **Publishing the finder** tries again if GitHub has trouble, and checks that every download is there. If GitHub has no
  Mac free to try it on, only the Mac's downloads wait.

## Added on January 1, 2027

- **A test of one minute** shows if the speed lasts. Off unless `LONG_TEST` is set, as it moves a lot of data.
- **Speeds in MB/s** too. On phones, two fingers now zoom over a chart as well.
- **Record numbers:** with the test log on, a test shows the number of its record, which the owner can look up.
- **Backups** bring names along, and restoring one can be undone.
- **Drop monitor sessions** are kept more safely, and earlier ones can be opened.
- **The tools load after the Start button**, so the page opens sooner.
- **For the owner:** which version runs, `TIME_ZONE` for the hours in Trends, and short links by day, to see and delete.
  The status page can stop refreshing. Older records with fuller addresses than `LOG_ADDRESSES` says give a warning.
- **The finder** can tell you about slow internet, off unless you say yes. It keeps its options when it is installed
  again, pairs again after a home was deleted, says when Wi-Fi or the network port may be the limit, checks if
  packets of full size get through, and says which version it is.
- **Before publishing**, the page and the finder's image are started, and the finder is tried on simulated networks.

## Fixed after another scan

On the page:

- **Tests on mobile data** are marked, by the browser if it can tell or by you. They no longer count for the plan, for
  what is usual, for the guide or for the provider's report. The CSV has a new last column, `mobile_data`.
- **A dropout still going on** when the page closes is kept, up to where it was last seen.
- **A blocked visitor's** drop monitor, Wi-Fi walk or help session ends and says so, and no longer shows dropouts.
- **A test named "On a cable"** gets no Wi-Fi advice, and naming a test changes its answer at once.
- **The comparison with a single download** gives no answer if the page was in the background.
- **A short link that the owner deleted** is no longer shown or copied.

On the server:

- **A wrong clock** no longer deletes homes, invitations or records after a second restart, and the day's data count goes on
  once the clock is right.
- **One IPv6 /48** can't take all places for drop monitors, help, moves and short links. Endless empty WebSocket frames
  and endless tries to delete unknown homes are stopped too.
- **The message that a home is back** is still sent after a restart.
- **The test log's pages** no longer warn of older addresses for no reason, and a long test's chart shows all of it.
- **A proxy that changes the `Host` header** breaks some tools in some browsers. The log now says so once, and the README
  says what to set.
- **Docker's health check** finds the server when `-addr` gives it another port.

In the problem finder:

- **Installing** changes nothing while another finder runs, says what it took along, and prints the options if it fails
  halfway.
- **`alert`** keeps the shortest outage to tell about, unless you give `-after`.
- **`uninstall`** names the real folder of the results on Linux.
- **Tests inside the home** notice if the home was using the line just before, and their hourly limits last over several openings of its page.

Around it:

- **Backups of the server** go into a new folder each time. Before, the README's command put a second copy inside the first,
  and restoring then brought back the older one.
- **The weekly image** gets its commit's number as a tag if an earlier run couldn't give it, so you can go back to it.
- **The check that `uninstall` stops the finder** can now fail. Before, it passed whatever happened.

## Fixed after a third scan

Every part was read again on January 1, 2027, and 136 problems were found, mostly small. What people may notice:

On the page:

- **An old tab** left open from before December 31 no longer deletes newer saved tests.
- **The answer, the guide, "What this means" and the ratings** agree in more cases. A Wi-Fi check with a cable counts
  against the provider only for a result about as fast as it was then.
- **Translated by the browser**, the page goes on updating its numbers, buttons and messages.
- **Start and stop buttons** ignore the second click of a double one, and Enter that is held down.
- **Tests in a background tab or over one connection** no longer count for usual speeds, if there are better ones.
- **The provider's report** has the drop monitor's dropouts even without speed tests, and says so if the problem finder
  couldn't tell where an outage was.
- **The Wi-Fi walk** leaves out a restart of the site, and on Android what came over mobile data.
- **Helping someone** ends for both sides more surely, and no longer misses a test started right after a reload.

On the server:

- **One visitor** behind the proxy can have 500 requests open at once (an IPv6 /48: 1,000), and no longer take all
  connections. Visitors whose address is private or unknown aren't counted.
- **Blocks** stay in force if the data folder can't be written.
- **Daily limits** count what tiny pieces of an upload really move.
- **Short links** made before `LINK_DAYS=0` are still deleted in time.
- **The owner's files** open with accents in Excel, and can't run formulas hidden behind a quote mark.

In the problem finder:

- **Blame** is right more often: restarting the router during the provider's outage, one missed check, and very full
  lines no longer move it. VPNs that replace the default route are noticed.
- **Alerts** no longer join two outages or wait for your own site to be back, and name their time zone.
- **Speed tests** wait for a quiet line more surely, aren't tried again without end, and don't compare a VPN with the line.
- **A paired home** isn't called silent after a few minutes of trouble at the proxy.
- **On Windows**, a folder that another user prepared before the install no longer stays open to them.
- **Results** survive a second start with a clock that is years ahead; old ones go an hour after the start.

Publishing goes on without a Mac, as meant before, and an old run that is started again can't publish an older version.

## What stays true

- A new visitor sees one button and two closed parts.
- The phone's test inside the home and the single download still measure for their full time. The problem finder ends
  early by the page's rule (`server/cmd/finder/speed.go`), which halves the data of scheduled tests.
- The owner's test log tells short tests by their curve, so they aren't marked "doesn't add up".
- Data limits still count with a full-length test, so the page says "up to". What was really used is counted afterwards.

## Checked

Against iperf3 on simulated links with `npm run accuracy`, and with `npm run accuracy -- basic chrome full` for tests
that never end early.
