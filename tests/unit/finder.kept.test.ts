// What the page says once only part of the finder's results is kept, and files as
// Windows PowerShell saves them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { covered, type Found, type Hour, keptText, MAX_FINDER_FILE, merge, openFinderFile, type Outage, providerOutages } from "../../web/finder.ts";

const H = 3_600_000;
const T = 500_000 * H;
const FULL = 24 * 91;
const hour = (n: number): Hour => ({ at: T + n * H, watched: H, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12 });
const hours = (n: number, from = 0) => Array.from({ length: n }, (_, i) => hour(from + i));
const out = (n: number, seconds = 60): Outage => ({ start: T + n * H, end: T + n * H + seconds * 1000, fault: "line" });
const found = (more: Partial<Found> = {}): Found => ({ id: "ABC", made: T + 9999 * H, outages: [], hours: hours(3), ...more });

test("outages from before the hours that are kept aren't held against the provider", () => {
  const old = found({ made: T + FULL * H, hours: hours(FULL), outages: [out(1), out(2), out(500)] });
  assert.match(providerOutages(old)!.text, /It found 3 outages, 3 min in total/);
  assert.equal(keptText(old), "");
  // Ten days later the first ten days are gone, but not their outages.
  const now = merge(old, found({ hours: hours(240, FULL), outages: [out(FULL + 5)] }));
  assert.equal(now.outages.length, 4);
  assert.deepEqual(covered(now), [out(500), out(FULL + 5)]);
  assert.match(providerOutages(now)!.text, /for 91 days\. It found 2 outages, 2 min in total/);
  assert.equal(keptText(now), "2 of these outages are older than the hours that are kept here, so the time watched doesn't include them.");
});

test("one that reaches into the kept hours counts, and short results keep all", () => {
  const f = found({ hours: hours(FULL, 10), outages: [out(9, 7200)] });
  assert.deepEqual([covered(f).length, keptText(f)], [1, ""]);
  const short = found({ hours: hours(3, 10), outages: [out(1)] });
  assert.deepEqual([covered(short), keptText(short)], [short.outages, ""]);
});

test("a list of outages that was cut says so", () => {
  const many = Array.from({ length: 2000 }, (_, i) => out(1 + i / 100, 5));
  assert.match(keptText(found({ hours: hours(30), outages: many })), /^Only the latest 2000 outages are kept here\. There may have been more before .+\.$/);
  assert.equal(keptText(found({ hours: hours(30), outages: many.slice(1) })), "");
  assert.equal(keptText(found({ hours: hours(20, 5), outages: many })), "", "the cut is before the time shown");
  assert.equal(keptText(found({ hours: [] })), "");
});

test("a file that PowerShell saved as UTF-16 opens, and others are read as before", async () => {
  const text = JSON.stringify({ app: "speedtest-finder", version: 1, ...found({ outages: [out(1)] }) });
  const wide = Buffer.from(`\ufeff${text}\r\n`, "utf16le");
  assert.deepEqual(await openFinderFile(new Blob([new Uint8Array(wide)])), found({ outages: [out(1)] }));
  assert.deepEqual(await openFinderFile(new Blob([text])), found({ outages: [out(1)] }));
  assert.equal(await openFinderFile(new Blob([new Uint8Array([0xff, 0xfe, 0x7b])])), null);
  assert.equal(await openFinderFile(new Blob([text, " ".repeat(MAX_FINDER_FILE)])), null);
});
