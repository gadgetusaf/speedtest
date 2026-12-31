# Ideas

From a round of 20 idea workers on December 28, 2026. The owner decided on each one.
The chosen ones are all built; see `wave-10.md`. Wave 11, a test log for the owner, was not
on this list; see `wave-11.md`. `wave-12.md` has five more that need saved data, and those not chosen.

## Chosen, in the suggested build order

1. **Folded tools.** The page's tools become a short list; each row shows its latest news and
   opens in place. First, because everything below adds to the page, and the buttons of
   Wave 9's guide need to open these rows.
2. **"At least" speeds.** The owner enters the most the server can carry. A result close to that
   says "at least", and advice, plan and report stop blaming the provider for it.
   *Risk:* a wrong number misleads; the proxy counts too.
3. **Data guard.** Shows what a test will use and this month's total, with an optional limit that
   asks first and stops repeating tests. *Risk:* iPhones can't say if they are on mobile data.
4. **High contrast and no-color charts.** Dashed upload lines, patterns for outage
   locations, stronger lines for people who ask their device for more contrast.
5. **"It just froze" button.** In the drop monitor: was there trouble in the last two minutes?
   *Risk:* it misses very short losses, so it says "no trouble seen", never "not you".
6. **Is it this device?** Test on one device, scan its QR code with another and test there. The
   results travel only after the # in the link. *Risk:* older devices can be slower and healthy.
7. **Walk-around Wi-Fi test.** Tap each room's name while walking; rooms are ranked by gaps and
   slow replies. *Risk:* browsers can't read signal strength, and internet hiccups look the same.
   The server allows only a few pings a second on the drop monitor's connection.
8. **Name lookup speed.** The finder times lookups at the usual service and a public one.
   *Risk:* made-up names skip saved answers, so they look slower than everyday use.

## Maybe later

- **The day it changed:** one dated sentence, such as "since about December 12, 94 instead of 310".
- **Simple view:** one button and one plain answer in large print.
- **Stuck at a cable's limit:** notices tests that all stop just under 100 Mbps.
- **Is another plan worth it?** What a different plan would change, or not.
- **Test plan for a new or bad line:** promised speeds, which tests are missing, and the verdict.
  After "at least" speeds.
- **Complaint diary:** contacts and promises beside the outages. Together with the test plan.
- **Opening hours report:** outages while a shop was open.
- **Live Home Assistant sensors** over MQTT. After the outage alerts.
- **Broken IPv6 check** in the finder. *Built December 30, 2026.*
- **Match recorder:** `finder game` lists lag moments. After trying `finder lag` on a real line.
- **Will tonight fit?** and **Will it finish in time?** Small calculators from the last test.
- **Sounds** during a test and in the drop monitor.

## Declined

- A page showing what the site knows about you.
- A waiting line when the server is full.
- Testing two devices at the same time.
