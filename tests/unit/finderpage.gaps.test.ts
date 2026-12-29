// Faults in web/finder.ts that the other tests let through.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Found, type Hour, type Kind, type Place, places, providerTroubles, readFinderFile, type Steps, troubleText } from "../../web/finder.ts";

const H = 3_600_000;
const T = 500_000 * H;
const hour = (n: number, more: Partial<Hour> = {}): Hour => ({ at: T + n * H, watched: H, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12, ...more });
const found = (...hours: Hour[]): Found => ({ id: "ABC", made: T + 100 * H, outages: [], hours });

const DEAD = [1800, 1800, 0];
const FINE = [1800, 0, 0];
const LOST = [1800, 60, 0];
const SLOW = [1800, 0, 400];
const silent: [string, Kind, Steps, Place][] = [
  ["lag on the way to the provider, past a silent router", "lag", [DEAD, SLOW, SLOW], "inside"],
  ["lag past a silent router and a provider that is fine", "lag", [DEAD, FINE, SLOW], "beyond"],
  ["lag past a router that is fine and a silent provider", "lag", [FINE, DEAD, SLOW], "after"],
  ["lag from the router on, with a silent provider", "lag", [SLOW, DEAD, SLOW], "home"],
  ["lag with both silent", "lag", [DEAD, DEAD, SLOW], "unclear"],
  ["loss on the way to the provider, past a silent router", "loss", [DEAD, LOST, LOST], "inside"],
  ["loss past a router that is fine and a silent provider", "loss", [FINE, DEAD, LOST], "after"],
  ["everything lost, though the router answered", "loss", [FINE, DEAD, DEAD], "after"],
  ["everything lost, at every step", "loss", [DEAD, DEAD, DEAD], "unclear"],
];
for (const [name, kind, steps, place] of silent)
  test(`a step that never answered places nothing: ${name}`, () => assert.deepEqual(places([steps], kind), [place]));

test("a single answer makes a step count again", () => {
  assert.deepEqual(places([[[1800, 1799, 0], SLOW, SLOW]], "lag"), ["line"]);
});

test("a provider ping of 0, as older versions saved it, is none", () => {
  const file = (h: object) => readFinderFile(JSON.stringify({ app: "speedtest-finder", version: 1, ...found(h as Hour) }));
  assert.deepEqual(file({ ...hour(0), providerPing: 0 })?.hours, [hour(0)]);
});

test("the report says 1 hour, not 1 hours", () => {
  const f = found(hour(0, { steps: [FINE, FINE, LOST] }));
  assert.equal(providerTroubles(f), "In 1 of 1 hour, at least 1% of pings got lost after the home router.");
  assert.match(troubleText(f)[0]!, /^In 1 of 1 hour at least /);
});
