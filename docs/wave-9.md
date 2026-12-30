# Wave 9: say what's wrong, and say it in time

Planned December 28, 2026. Three features, in build order. All three are built,
the last two on December 29.

Lag by location comes first, as the guide uses its results. Folded tools from Wave 10 comes before
the guide, whose buttons open them.

## 1. Lag and loss by location

The finder says where outages happen. This adds where the connection is slow to answer
or loses data, such as "Evenings: 40 ms extra, on the line to your provider".

It needs almost no new traffic: the finder already pings the router, the provider and the
internet together every 2 seconds, but throws the provider's times away and keeps
only one typical ping an hour for the others.

- **Every hour it also saves**, for each step: how many first pings were sent, how many
  were lost, the typical ping, and how many were laggy (60 ms or more above usual, the
  same line at which the page starts giving advice).
- **Usual** is the ping a quarter of pings stay under, in the best hour of the last day. It is kept
  separately for each of the three public services, as their distances differ. Sleep, a restart
  or a new router starts it afresh, as the computer may be on another network.
- **Placing it.** Shares over an hour are compared, never single rounds. Each ping is a
  packet of its own, so bad Wi-Fi often loses the one to the internet while the one to
  the router gets through. In a simulation with 3% loss at home, judging by single
  rounds blamed the internet in all 200 hours. Comparing shares was right in 196 and
  answered "unclear" in 4. Lag is placed the same way.
- **Steps that ignore pings.** Many routers answer pings late or not at all when they have
  better things to do. A step that lags or loses pings while the internet doesn't is
  no evidence, so it isn't used, and the answer becomes "at home or on the line".
- **A place is named** only if at least 1% was lost, or 5% lagged, and two thirds of it was
  added at that one step. Otherwise it says "unclear".
- **It isn't always the provider's fault.** Lag on the line often means this home was using
  all of it. The finder can't see that, so it says so, and the provider report lists
  loss on the line but gives lag there only with that remark.

`finder lag` checks this live. For a minute it pings the router and the internet 5 times a
second, and the provider once a second, while you run a speed test on any device at home. Then
it prints where the delay built up. As these pings don't pass the owner's proxy, they work
where the page has to hide its busy ping.

Settled while building:

- Many routers send only one reply a second to the pings that find the provider, so
  `finder lag` can't ask more often. At one every 2 seconds, the finder itself is well under it.
- If one public service is far worse than both others, that service is left out.
- Hours with fewer than 300 pings, about 10 minutes, aren't judged.

On the page, the finder's timeline gets lag and loss per hour by location, and one
sentence says when and where it is worst.

- Old files, backups and moved histories still open. Their hours simply have no lag data.
  The format keeps its version, since older pages skip fields they don't know.
- *Done when:* on the simulated network, 3% loss and 100 ms of added delay at home, on the
  line and beyond are each placed right; a router that drops a fifth of its own pings
  gets no blame; a clean network shows none; and use stays under 1% of a
  processor, 50 MB of memory and 20 MB of traffic a day.

## 2. "What's wrong?" guide (built)

One place to start. The visitor picks what bothers them:

| Choice | Looks at | If that isn't enough |
|---|---|---|
| Everything is slow | tests, plan, "When it's slow" | run a test, enter the plan |
| Slow in one room | Wi-Fi check | start the Wi-Fi check |
| It keeps dropping out | finder results, drop monitor | start the monitor, get the finder |
| Calls or games stutter | ping, spikes, lag by location | run a test, then `finder lag` |
| Slow at certain times | "When it's slow", monthly trends | repeat the test |
| Only one site or app | tests, finder's name lookups | says that a speed test can't judge other sites |

The answer has three parts: what is most likely, the evidence for it with dates, and
**one** next step with a button that goes to the right tool.

- It uses what is already saved and never asks for it again. It reads tests from the last
  30 days, or fewer if the evidence is newer, and says how old it is.
- Fixed rules, written as one function that can be tested. No AI, and nothing is sent.
- It says "likely" only with evidence, and otherwise names the one check that would tell.
  Tests taken while the server was busy are left out.
- When tools disagree, the one that sees more wins: the finder over the drop monitor, and
  the Wi-Fi check over a guess from spikes. The guide says so.
- Where the owner hides busy ping, as on the site this was built for, the guide never
  mentions a grade. It points to `finder lag` instead.
- The Wi-Fi check is only remembered until the tab closes. Its verdict will be
  kept with a date, on this device, so the guide can use it later.
- *Done when:* made-up histories for every row, with and without evidence, get the right
  answer; no answer names a culprit without evidence; and it works by keyboard, with a
  screen reader and on a phone.

## 3. Outage alerts from the finder (built)

A message on your phone, such as "The internet was out from 19:02 to 19:14 (12 min).
Your router still answered: modem, line or provider."

- **Off unless set up**, with `finder alert`. It asks for the address of a service you already
  use, sends a test message and saves the address. `finder alert -off` removes it.
- **Works with** ntfy (also your own), Slack, Discord and Home Assistant. It
  recognizes each by its address, and anything else gets plain text.
- **When.** During an outage at home nothing can be sent, so the message comes when the
  internet is back. Outages under 2 minutes are left out; `-after` changes that. A watched
  site that is down is different: that is reported after 2 minutes, and again when it's back.
- **No flood.** At most one message every 15 minutes, and what happened in between is
  put together. Unsent ones are tried again for a day, also after a restart.
- **While it is still down**, only something outside the home can tell you. Optionally the
  finder calls a second address every 5 minutes, such as a check at Healthchecks.io,
  which alerts you when the calls stop. That also covers a power cut.
- **The address is a password.** Anyone with it can send you messages. So it is typed in, not
  given as an option, since other users can see a program's options. It is saved in a file only
  the finder can read, never shown, logged or exported, and redirects aren't followed.
  It must be https, except for an address inside the home network.
- **What it gives away.** The service learns this home's address and when the internet was
  out. The message has no names or addresses. The README says today that results are sent
  nowhere; that becomes "unless you set up alerts".
- Lag alerts are left out until feature 1 has shown how often it would send them.
- *Done when:* against pretend services, each gets one correct message; a flapping connection
  sends no more than allowed; a restart neither loses nor repeats one; a search of
  logs, exports and error messages never finds the address; and one real message arrives
  on a phone. The owner chooses the service for that one.

To prove before building the rest:

- On Linux the installed finder runs as a user that systemd makes up. A file written by
  `sudo finder alert` must still be readable to it, and to nobody else.
- The same on a Mac, where the service runs as the person who installed it.

What was found and decided while building:

- Linux is proven with real systemd: a file made by root stays unreadable to the service, so
  `finder alert` gives it to the owner of the results folder. Nobody else can read it.
- If the power goes between sending a message and noting that, the message comes twice.
- An outage during which the finder restarts is told as one. If it ended unseen, the message
  says "until at least 19:14". Failed name lookups are reported too.
- `http://` works only for private addresses. NetBird's own 100.x addresses need `https://`.
- Still to try: a real message on a phone, and an installed finder with alerts on a Mac and
  on Windows.

## Rules for all three

- No accounts, no open ports, no change to NetBird, and nothing new stored on the server.
- The finder still uses only Go's standard library and runs without admin rights.
- An installed finder doesn't update itself: download it and run `install` again.
- Privacy policy and README are updated with each feature that needs it.

## Left out

- **Grading lag under load on the page, and a full call and gaming test:** these still need a
  route that skips NetBird. `finder lag` covers part of it from home.
- **Emails:** need a mail server and its password, which is a lot to keep for one message.
- **Notifications from the website:** the site would have to store who to notify.
- **Next in line:** one connection against five, "Did it help?" and a setup check for owners.
