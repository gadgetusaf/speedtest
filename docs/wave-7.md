# Wave 7: catch problems between tests, and make the site yours

Planned December 28, 2026. Seven features, each chosen by the site's owner.
Built the same day, in this order.

## 1. GitHub checks and a ready-made image

Every push runs the type check, all tests, `go vet` and a Docker build. Pushes to
`main` that pass also publish `ghcr.io/gadgetusaf/speedtest`, for amd64 and arm64,
tagged `latest` and with the commit, so a server can go back to an older one.
`compose.yaml` can use the image or still build its own.

- First because it protects the rest: the Docker build is untested since Wave 5.
- The image is public, like the code. The owner may have to make the package public
  once in GitHub's settings.
- *Done when:* a broken test blocks publishing, and the published image starts,
  answers its health check and serves the page.

## 2. Site name and accent color

`SITE_NAME` and `ACCENT` in `.env`. The name replaces "Speed test" in the heading, tab,
link previews, share images and reports, and on the privacy page if there is no operator.
The accent colors the Start button and icon. Chart colors stay, since they carry meaning.

- The server writes both into the page, as it does for busy ping. It refuses to start
  on a color it can't read, and picks black or white button text, whichever is clearer.
- *Done when:* a name with quotes, `<` or emoji shows correctly everywhere.

## 3. Private status page

Tests running, finished, unfinished and refused (with reasons), data used today against
the daily limit, and time since restart. Totals only, no visitor addresses, reset by a restart.

- Served beside `/metrics` on the existing separate port, off unless set up. Compose
  publishes it only on an address the owner gives. The README recommends the server's
  own 127.0.0.1 over its NetBird address: if NetBird isn't up when Docker starts, that
  address doesn't exist yet and the whole site would stay down.
- Containers on the proxy's Docker network could also reach that port.
- *Done when:* it works on the private address and the public site answers 404.

## 4. Compare two tests

Pick two tests in the history and see download, upload, ping and jitter side by side,
with the change. Changes under 10% read "about the same", as elsewhere on the page.
Two single tests can differ by luck, and the page says so.

- *Done when:* it works by keyboard and on a phone, and deleting a picked test is handled.

## 5. Connection drop monitor

Pings the server every 2 seconds for up to 12 hours while the page is open. Shows a
timeline and a list of dropouts and lag spikes with times, and adds them to the report.

- One WebSocket for the whole session. Separate requests could put over 20,000 lines
  per visitor in the proxy's log. Tests end after 90 seconds, so it needs its own
  address on the server, with limits per visitor and in total.
- When replies stop, it opens fresh connections, because an old one retries ever more
  slowly and can notice the end of a dropout far too late.
- It can't tell a home outage from a server or proxy restart, and says so. It notes
  when the device itself was offline, and ignores gaps from sleep or a paused tab.
- It pauses during speed tests, which would look like lag.
- *Done when:* cuts of 3, 10 and 60 seconds on a simulated link are each found within
  2 seconds of their real length, an hour without cuts shows none, and it holds
  through NetBird.

## 6. Installable app with offline history

Its own icon and window. Without internet it opens to saved tests and says it's offline.

- The page always asks the server first and uses the saved copy only if that fails, so
  updates and settings aren't held back. Speed test traffic never passes through it.
- *Done when:* a new version shows on the next visit, offline opening works in Chrome
  and Safari, and the accuracy checks give the same results as before.

## 7. Slow-speed alerts

Set a download limit; a repeated test below it shows a notification and is marked on
the page. Permission is asked only when alerts are turned on.

- After feature 6 because phones need it: Android sends notifications through the app's
  background script, and iPhones only allow them for sites added to the Home Screen.
- Only works while the page is open. A phone may pause it in the background.
- *Done when:* a refused permission still leaves the on-page mark working.

## Rules for all seven

- No accounts, no visitor data stored on the server, and no change to NetBird.
- Old history, backups and share links still open.
- Privacy policy and README are updated with each feature that needs it.
- Accuracy stays within 5% of iperf3.

## Left out

- **Other languages:** later, once the wording settles.
- **Shorter test:** dropped in Wave 6.
- **Status history:** 30 days of totals would need storage on the server.
