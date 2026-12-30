# Ideas, round two

From six idea workers on December 30, 2026. The owner asked for the best features without
holding to the earlier limits (no accounts, nothing about visitors on the server, no new ports, no outside packages).
**Chosen by the owner the same day:** 1, 4, 5, 6, 9, 11 and 13. The plan is in `wave-13.md`. The rest isn't
to be built without asking. "Workers" is how many of the six proposed it independently.
Sizes compare the ideas with each other. Outside facts come from the workers' research unless marked *checked*.

## The list

### Find the real problem

1. **Test inside the home.** Workers: 3. Large.
   The finder, on a cabled computer at home, becomes a second test point. One picture shows "phone to home: 180" and
   "home to internet: 920", so the Wi-Fi is the limit.
   *Why:* a study of over 50 homes found Wi-Fi was always the limit on lines above 800 Mbps
   ([study](https://arxiv.org/abs/2311.05499)).
   *Breaks:* the finder opens no port. *Risk:* a small computer or a slow network port measures itself. Browsers restrict
   how a website reaches devices at home, so the finder should serve the page itself.
2. **Call and game rehearsal.** Workers: 3. Large.
   For 30 seconds the page sends traffic like a call's or a game's and counts what gets lost: "3 short freezes, all while
   uploading". Later you can hear a voice clip as your line would deliver it.
   *Why:* today's pings hide loss as delay. Cloudflare's engine measures loss only with an extra relay server (*checked*).
   *Breaks:* no new ports, no outside packages. *Risk:* it needs a public UDP port that skips NetBird. Without one it
   can't work. It may also give an honest busy ping, which NetBird's delay hides today.
3. **Second opinion from another server.** Workers: 3. Medium, plus a second server's cost.
   After a slow result: "slow to both, so probably your side" or "only this server is slow".
   *Breaks:* one server. *Risk:* the second server may be the slow one, and it sees visitors' addresses.
4. **One big download against many.** Workers: 1. Small.
   "All together 900, one download alone 210" explains why a game downloads slower than the test says.
   *Breaks:* nothing. *Risk:* distance or the proxy can cause the gap, so it never says "throttled".

### Look after a home all the time

5. **My homes.** Workers: 3. Large; the base for 6 to 8, 15 and 16.
   Scan a code once, and the finder at home, at your parents' or at the office shows up on your phone, live, with
   outages, scheduled speed tests that wait for a quiet line, and a message when a home goes silent.
   *Why:* checking from several places is among the most wanted features of Uptime Kuma, a similar tool: 419 votes (*checked*).
   *Breaks:* the finder sends results nowhere; nothing about homes on the server. *Risk:* it records when homes are
   online. A server inside the watched home can't report that home's outage. Tests on fast lines use a lot of data.
6. **Was it us?** Workers: 2. Medium.
   The finder reads the router's traffic counter: "your home was using 92% of the line" or "the line was slow while your
   home was quiet".
   *Why:* the README names this as the finder's blind spot. Home Assistant reads the same counters (*checked*).
   *Breaks:* the finder reads no other devices. *Risk:* some routers give wrong numbers or none, so unknown never counts as quiet.
7. **Home internet screen.** Workers: 1. Medium.
   An old tablet shows home, router, provider and internet live, and keeps working in an outage: "Provider problem
   since 19:02; your Wi-Fi is fine".
   *Breaks:* the finder opens no port. *Risk:* anyone at home can see it.
8. **Careful self-repair.** Workers: 1. Medium.
   With a smart plug, the finder restarts the modem only when that could help, and stops if it never does.
   *Breaks:* the finder only watches. *Risk:* it can cut phone or alarm lines, or interrupt an update. Off by default.

### A better page

9. **One clear answer.** Workers: 1. Large.
   A redesign: one button, then one sentence such as "Your internet is fine; your Wi-Fi is the weak part" and one next
   step. Numbers and tools come second. All wording moves to one place, ready for translations. A quick answer after a few seconds can follow.
   *Why:* in a study of 2,500 people, most didn't know what latency or packet loss mean
   ([study](https://cups.cs.cmu.edu/broadband/CyLabBroadbandReport24Oct22ExecSum.pdf)).
   *Breaks:* today's layout. *Risk:* one sentence can be wrong, so "can't tell yet, do this" must be a normal answer.
10. **Fix my lag, step by step.** Workers: 1. Medium.
    Exact numbers to enter in your router, a new test, the next number, and at the end "lag down from 180 to 12 ms".
    *Why:* other tests grade the problem and leave the fixing to you.
    *Breaks:* nothing. *Risk:* many providers' routers lack the setting, so it checks that first. Where the owner hides
    busy ping, as with NetBird, it can't measure lag until 2 exists.
11. **Help someone from afar.** Workers: 2. Medium.
    Send your mother a link. She presses one button, you watch her test and choose the next step for her.
    *Breaks:* one person per page. *Risk:* scammers could misuse it, so only fixed steps, no free text or remote control.
12. **AI repair helper.** Workers: 1. Large, with a running cost.
    Describe the problem in your own words and language. It asks, picks the next check and drafts the message to your
    provider. The page works out every fact; the AI may only use those and reviewed steps.
    *Breaks:* nothing sent to others. *Risk:* wrong advice. Off unless the owner adds a key and a spending cap.

### Wi-Fi and proof

13. **Real Wi-Fi signal on iPhone.** Workers: 1. Small to medium.
    An Apple Shortcut reads signal strength and channel, and hands them to the Wi-Fi walk. No app needed.
    *Why:* apps can't read it, but Shortcuts can since iOS 17 (the Shortcut part is *checked*, at a third party).
    *Breaks:* nothing. *Risk:* single readings, not live. Needs a try on a real iPhone first.
14. **Heat map on your floor plan.** Workers: 1. Medium.
    Photograph or sketch a plan, tap where you stand, and it colors in. A second walk shows before and after moving the router.
    *Breaks:* walks aren't saved. *Risk:* colors between points suggest more than was measured. Best after 13 or 1.
15. **Proof for your provider.** Workers: 2. Medium.
    A guided series of tests by a regulator's rules, and a report with results the server has signed.
    *Why:* Germany asks for 30 tests on 3 days within 14 days.
    *Breaks:* results stay in the browser. *Risk:* supporting evidence, never official proof.
16. **Outage circle.** Workers: 1. Large; needs 5.
    An invited group of homes: "4 of 5 homes on this provider lost the line at 19:02".
    *Breaks:* no data about homes on the server. *Risk:* outage times can show when nobody is home. Useful from about three homes.

## Suggested order

- **10 and 4** first where busy ping is measured: strong help, and nothing old breaks.
- **1**, because it answers the most common question directly.
- **9**, once 1 gives it something certain to say.
- **5, then 6**, which turn a test into a service.
- **2** starts with a short trial on the real server, as everything depends on the UDP port.

## Good, but smaller or later

- **Answer in seconds:** stops early when a yes or no is enough. Fits into 9.
- **IPv4 against IPv6**, once 3 exists.
- **Results in Home Assistant, Homepage or Grafana**, and a weekly message. After 5.
- **Modem health:** signal errors before outages. Every modem needs its own reader, so it is never finished.
- **Android app** with live signal and roaming. Only if people use the walk.
- **Wi-Fi recorder** in the finder for laptops.
- **Comparing with others** by share of plan. Most sites have too few visitors to say anything.
- **Low-lag lane check (L4S):** for few people today. Needs 2.

## Rejected by the workers

- **"Is my provider slowing down Netflix?"** Two workers: a browser can't imitate that traffic, so it would accuse without proof.
- **Public outage map and provider ranking:** a small site would mostly map its own visitors.
- **Full iPhone app:** Apple doesn't give apps the Wi-Fi signal, which would be the best reason for one.
- **A yearly "Wrapped":** people don't share their connection the way they share music.
