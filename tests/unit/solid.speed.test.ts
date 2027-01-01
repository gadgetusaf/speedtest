// The finder's speed tests through a VPN: kept, put in words, and not held against the provider.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fairTests, lowTests, packFound, plannedTests, providerTests, readFinderFile, type SpeedTest, testNote, testsText, unpackFound } from "../../web/finder.ts";

const H = 3_600_000;
const T = 500_000 * H;
const one = (n: number, more: Partial<SpeedTest> = {}): SpeedTest => ({ at: T + n * H, down: 500, up: 50, ping: 12, jitter: 1, data: 5e8, home: "quiet", how: "cable", ...more });
const read = (...tests: object[]) => readFinderFile(JSON.stringify({ app: "speedtest-finder", version: 1, id: "ABC", made: T + 99 * H, outages: [], hours: [{ at: T, watched: H, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12 }], tests }))!;
const vpn = { down: 150, up: 40, how: "unknown", vpn: true } as const;
const line = [1, 2, 3, 4, 5].map((n) => one(n));

test("tests through a VPN aren't the line's", () => {
  const f = read(...line, one(6, vpn), one(7, { ...vpn, low: true, again: true }));
  assert.deepEqual(unpackFound(JSON.parse(JSON.stringify(packFound(f)))), f);
  assert.equal(plannedTests(f).filter((t) => t.vpn).length, 2);
  assert.match(testsText(f), /^The finder ran 7 speed tests\. Typically 500 Mbps down, .* Of these, 2 went through a VPN, .* It was through a VPN, which may be the reason\./);
  assert.match(testNote(f.tests!.at(-1)!), /Through a VPN$/);
  const fair = fairTests(f);
  assert.ok(!fair.unfair && fair.found.tests!.length === 5 && !lowTests(fair.found).length);
  assert.match(providerTests(f), /^The finder ran 5 speed tests\. Typically 500 Mbps .* 2 more tests ran through a VPN and are left out here\.$/);
});

test("with no others, they aren't compared with the plan", () => {
  const all = read(one(1, vpn), one(2, vpn));
  assert.ok(fairTests(all).unfair);
  assert.match(providerTests(all), /^The finder ran 2 speed tests\. Typically 150 Mbps .* All of them ran through a VPN, which may have been the limit, so they aren't compared with the plan\.$/);
  assert.match(providerTests(read(one(1, vpn), one(2, { how: "wifi" }))), /All of them ran over Wi-Fi at home or through a VPN, which/);
  const both = providerTests(read(...line, one(6, vpn), one(7, { how: "wifi" })));
  assert.match(both, /1 more test ran over Wi-Fi at home and is left out here\. 1 more test ran through a VPN and is left out here\.$/);
});

test("older files don't say, and nonsense is dropped", () => {
  assert.equal(providerTests(read(...line)), testsText(read(...line)));
  assert.ok(!("vpn" in read({ ...one(1), vpn: "yes" }).tests![0]!));
});
