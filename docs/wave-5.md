# Wave 5: right numbers on the real site, and more use over time

Written December 28, 2026, after reading all the code and testing the live site.

## What the scan found

| Finding | Evidence | In this wave |
|---|---|---|
| Behind an HTTP/2 proxy, downloads read low | 625 Mbps instead of 812 on the live site | Yes, 1 |
| The page is sent uncompressed and never cached | 83 KB of script; 32 KB compressed | Yes, 2 |
| No icon, and links have no proper preview | `rel="icon"` is empty | Yes, 2 |
| Advice says "compare with your plan" but can't do it | `web/diagnose.ts` | Yes, 3 |
| History can't tell the kitchen from the office | entries hold only a time and numbers | Yes, 4 |
| Finding out *when* it is slow means pressing a button all day | no way to repeat a test | Yes, 5 |
| No automatic checks on GitHub, no prebuilt image | no `.github` folder | Later |

## What gets built

1. **Separate connections behind HTTP/2.** HTTP/2 squeezes the test's five
   transfers into one connection. WebSockets each open their own, even then
   (checked in Chrome through an HTTP/2 proxy). The engine uses them only when it
   sees HTTP/2 or 3, so nothing changes elsewhere. If they are blocked, it falls
   back to today's way and the page says the result may be low.
   *Done when:* within 5% of iperf3 through an HTTP/2 proxy, 10 to 940 Mbps.
2. **Faster loading.** Compress the page once at startup and let browsers keep it,
   checking for a new version each visit. Add an icon and preview text.
   *Done when:* the script is under 35 KB on the wire, and a repeat visit gets 304.
3. **Your plan.** Enter the speeds you pay for; results show the share you get, and
   the advice uses it. Kept only in the browser.
4. **Named tests.** Name a test ("Kitchen", "Cable"), and compare the names side by
   side. Names stay out of share links.
5. **Repeat testing.** Every 15, 30 or 60 minutes while the page is open, for up to
   12 hours. Shows the data it will use first.

## Limits that shape it

- Everything stays in the browser: no accounts, and no new data on the server.
- Old history and old share links must still open.
- Server limits stay as they are; repeats count towards them.

## Not in this wave

- **Packet loss (WebRTC):** needs a public UDP port, which a web proxy can't pass on.
- **More regions:** needs more servers.
- **Public API and embeds:** they let other sites spend your traffic, so they need
  their own limits first.
- **GitHub checks and a prebuilt image:** useful, but separate from the features.
