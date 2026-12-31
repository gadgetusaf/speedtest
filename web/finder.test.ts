import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { detailText, faultText, type Found, foundText, type Kind, loadFound, merge, type Outage, type Place, places, providerOutages, providerTroubles, readFinderFile, realOutages, saveFound, sideOf, since, type Steps, testNote, testsText, troubles, troubleText } from "./finder.ts";

const T = 1_800_000_000_000 - (1_800_000_000_000 % 3_600_000);
const H = 3_600_000;
const hour = (n: number, more = {}) => ({ at: T + n * H, watched: H, rounds: 1800, lost: 9, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12, ...more });
const file = (more = {}) => JSON.stringify({ app: "speedtest-finder", version: 1, id: "ABC", made: T + 3 * H, outages: [], hours: [hour(0), hour(1), hour(2)], ...more });
const out = (start: number, seconds: number, fault: string, more = {}) => ({ start: T + start, end: T + start + seconds * 1000, fault, ...more }) as Outage;

test("reads the finder's file", () => {
  const f = readFinderFile(file({ outages: [out(9000, 65, "line"), out(1000, 3, "home", { offline: true }), out(5000, 10, "dns")] }))!;
  assert.deepEqual(f.outages.map((o) => o.fault), ["home", "dns", "line"]);
  assert.equal(foundText(f), "Watched for 3 h: 3 outages, 1 min 18 s in total. 1 at home, 1 from the line or provider, 1 other.");
  assert.equal(detailText(f), "Typical ping 12 ms to the internet and 3.0 ms to the router, with 0.5% of pings lost.");
  assert.equal(faultText(f.outages[0]!), "At home: the computer had no network");
  assert.equal(foundText(readFinderFile(file())!), "Watched for 3 h: no outages.");
});

test("refuses damaged and hostile files", () => {
  for (const bad of ["", "{", "null", "5", "[]", "{}", file().slice(0, -9), file({ app: "speedtest" }), file({ version: 2 }), file({ id: "<b>" }), file({ id: 5 }), file({ made: "x" }), file({ made: null }), file({ hours: {} }), file({ hours: [] }), file({ outages: 1 })])
    assert.equal(readFinderFile(bad), null, bad);
  const odd = readFinderFile(file({
    outages: [null, 5, "x", { start: 5, end: 1, fault: "home" }, { start: 1, end: 2, fault: "toString" }, { start: 1, end: 2, fault: "__proto__" }, { start: "1", end: 2, fault: "home" }, { start: 1, end: 1e300, fault: "home" }, { ...out(0, 1, "home"), offline: "<img src=x>", extra: "<script>" }],
    hours: [null, [], hour(0), hour(1, { watched: 1e12 }), hour(2, { rounds: 0 }), hour(3, { lost: 1801 }), hour(4, { routerPing: "3" }), hour(5, { at: -1 })],
  }))!;
  assert.deepEqual(odd.outages, [out(0, 1, "home")]);
  assert.deepEqual(odd.hours, [hour(0)]);
  const many = readFinderFile(file({ outages: Array.from({ length: 5000 }, (_, i) => out(i * 10, 1, "home")), hours: Array.from({ length: 9000 }, (_, i) => hour(i)) }))!;
  assert.ok(many.outages.length === 2000 && many.hours.length < 2200);
  assert.equal(many.outages.at(-1)!.start, T + 49_990); // the newest stay
});

test("a newer file updates, and an older one adds nothing wrong", () => {
  const old = readFinderFile(file({ made: T + 2.5 * H, outages: [out(0, 5, "home"), out(9e6, 10, "unclear")], hours: [hour(0), hour(1), hour(2, { watched: 5 })] }))!;
  const fresh = readFinderFile(file({ made: T + 4 * H, outages: [out(9e6, 60, "line")], hours: [hour(1), hour(2), hour(3)] }))!;
  for (const m of [merge(old, fresh), merge(fresh, old)]) {
    assert.deepEqual(m.outages, [out(0, 5, "home"), out(9e6, 60, "line")]);
    assert.deepEqual(m.hours, [hour(0), hour(1), hour(2), hour(3)]);
    assert.equal(m.made, T + 4 * H);
  }
  assert.deepEqual(merge(fresh, fresh), fresh);
  const other = { ...fresh, id: "OTHER" };
  assert.equal(merge(old, other), other);
});

test("blames the provider only when the router worked", () => {
  const sides = (["home", "line", "beyond", "outside", "unclear", "dns", "site"] as const).map((f) => sideOf(out(0, 1, f)));
  assert.deepEqual(sides, ["home", "provider", "provider", "provider", "other", "other", "other"]);
  assert.equal(sideOf(out(0, 1, "outside", { vpn: true })), "other");
  const f = readFinderFile(file({ outages: [out(0, 9, "home"), out(20_000, 5, "line"), out(40_000, 60, "beyond")] }))!;
  const p = providerOutages(f)!;
  assert.match(p.text, /for 3 h\. It found 2 outages, 1 min 5 s in total, in which the home router still answered/);
  assert.deepEqual(p.longest.map((o) => o.fault), ["beyond", "line"]);
  assert.match(providerOutages(readFinderFile(file())!)!.text, /found no outages beyond/);
  assert.equal(providerOutages(since(f, 1, T + 100 * 24 * H)), null);
  assert.equal(since(f, 1, T + 24.5 * H).hours.length, 3);
  assert.equal(since(f, 1, T + 26 * H).hours.length, 1);
});

test("says what couldn't be checked", () => {
  const say = (more: object) => detailText(readFinderFile(file({ hours: [hour(0, more)] }))!);
  assert.match(say({ vpn: 1800, provider: 0 }), /VPN/);
  assert.match(say({ provider: 100 }), /provider's first step/);
  assert.match(say({ router: 100, routerPing: 0 }), /internet, with.*router didn't answer/);
});

test("results are kept", () => {
  let kept: string | null = null;
  const store = { getItem: () => kept, setItem: (_: string, v: string) => void (kept = v), removeItem: () => void (kept = null) };
  const f: Found = readFinderFile(file({ outages: [out(0, 9, "home", { offline: true })], hours: Array.from({ length: 2184 }, (_, i) => hour(i)) }))!;
  saveFound(store, f);
  assert.ok(kept!.length < 150_000, `${kept!.length}`);
  assert.deepEqual(loadFound(store), f);
  saveFound(store, null);
  assert.equal(loadFound(store), null);
  for (const bad of ["{", "5", '{"hours":[1,[2]]}', '{"hours":5}']) assert.equal(loadFound({ ...store, getItem: () => bad }), null);
});

test("places loss and lag as the finder does", () => {
  const cases = JSON.parse(readFileSync(new URL("../server/cmd/finder/testdata/placing.json", import.meta.url), "utf8")) as { name: string; hours: Steps[]; loss: string[]; lag: string[] }[];
  assert.ok(cases.length > 10);
  for (const c of cases)
    for (const kind of ["loss", "lag"] as Kind[])
      assert.deepEqual(places(c.hours, kind), c[kind].map((p) => (p || null) as Place | null), `${c.name}, ${kind}`);
});

test("a fault of the lookups isn't replaced by one of the site that began with it", () => {
  const both = [out(0, 60, "dns"), out(0, 65, "site")];
  const f = readFinderFile(file({ outages: both.toReversed() }))!;
  assert.deepEqual(f.outages, both);
  assert.deepEqual(merge(f, readFinderFile(file({ made: T + 4 * H, outages: [out(0, 70, "site")] }))!).outages, [out(0, 60, "dns"), out(0, 70, "site")]);
  // The pings may blame another step later on, but it is the same outage.
  assert.deepEqual(merge(readFinderFile(file({ outages: [out(0, 5, "unclear")] }))!, readFinderFile(file({ made: T + 4 * H, outages: [out(0, 60, "line")] }))!).outages, [out(0, 60, "line")]);
});

test("a short period trusts the same steps as the finder's report", () => {
  const c = (JSON.parse(readFileSync(new URL("../server/cmd/finder/testdata/placing.json", import.meta.url), "utf8")) as { name: string; hours: Steps[]; loss: string[] }[]).find((c) => c.name === "what an earlier day shows, today")!;
  const f = readFinderFile(file({ made: T + 26 * H, hours: c.hours.map((steps, i) => hour(i * 25, { steps })) }))!;
  assert.deepEqual(troubles(since(f, 1, f.made), "loss", f).map((t) => t.place), c.loss.slice(-1));
});

test("says when and where pings get lost or slow", () => {
  const calm = { steps: [[1800, 0, 0], [1800, 0, 0], [1800, 1, 0]], providerPing: 8 };
  const line = { steps: [[1800, 0, 0], [1800, 50, 400], [1800, 52, 400]], providerPing: 8 };
  // From midnight here, two days with bad evenings.
  const midnight = new Date(2026, 5, 1).getTime();
  const hours = Array.from({ length: 48 }, (_, i) => hour(0, { at: midnight + i * H, ...([19, 20].includes(i % 24) ? line : calm) }));
  const f = readFinderFile(file({ made: midnight + 48 * H, hours }))!;
  assert.equal(troubleText(f).join(" "), "In 4 of 48 hours at least 1% of pings got lost: 4 on the line to the provider. Mostly evenings. In 4 of 48 hours at least 5% of pings took 60 ms longer than usual: 4 on the line to the provider. Mostly evenings. Slow pings on the line often come from big downloads or uploads at home, not from the provider.");
  assert.match(detailText(f), /^Typical ping 12 ms to the internet, 3\.0 ms to the router and 8\.0 ms to the provider, /);
  assert.equal(troubles(since(f, 1, f.made), "loss", f).length, 2);
  assert.match(providerTroubles(f), /^In 4 of 48 hours, at least 1% of pings got lost after the home router\. In 4 .* Heavy use at home can cause this too\.$/);
  // Saved and read back, it is the same; an older finder's hours stay without.
  const box = new Map<string, string>();
  const store = { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => void box.set(k, v), removeItem: (k: string) => void box.delete(k) };
  saveFound(store, f);
  assert.deepEqual(loadFound(store), f);
  const old = readFinderFile(file())!;
  assert.deepEqual(troubleText(old), []);
  assert.equal(providerTroubles(old), "");
  saveFound(store, old);
  assert.deepEqual(loadFound(store), old);
  // Through a VPN, what is after the router isn't blamed on the provider.
  const vpn = readFinderFile(file({ hours: [hour(0, { vpn: 1800, provider: 0, steps: [[1800, 0, 0], [0, 0, 0], [1800, 60, 0]] })] }))!;
  assert.equal(troubles(vpn, "loss")[0]!.side, "other");
  assert.equal(providerTroubles(vpn), "");
});

test("drops counts that make no sense", () => {
  for (const steps of [5, [], [[1, 2, 3]], [[1, 0, 0], [1, 0, 0], [1, 1, 1]], [[1, 0, 0], [1, 0, 0], ["1", 0, 0]], [[1, 0, 0], [1, 0, 0], [1.5, 0, 0]], [[1, 0, 0], [1, 0, 0], [-1, 0, 0]], [[1, 0, 0], [1, 0, 0], [1e9, 0, 0]]])
    assert.deepEqual(readFinderFile(file({ hours: [hour(0, { steps })] }))!.hours, [hour(0)], JSON.stringify(steps));
});

test("trouble with IPv6 alone is told, and isn't counted as an outage", () => {
  const f = readFinderFile(file({ outages: [out(0, 60, "ipv6"), out(0, 90, "ipv4")] }))!;
  assert.deepEqual(f.outages.map((o) => o.fault), ["ipv4", "ipv6"]); // both stay, though they began together
  assert.equal(foundText(f), "Watched for 3 h: 1 outage, 1 min 30 s in total. 1 other. IPv6 failed 1 time while IPv4 worked, for 1 min in total. Sites may open slowly then.");
  assert.match(foundText({ ...f, outages: [out(0, 60, "ipv6")] }), /: no outages\. IPv6 failed 1 time /);
  assert.deepEqual(f.outages.map(sideOf), ["other", "other"]);
  assert.deepEqual(realOutages(f.outages), [f.outages[0]]);
});

test("says how fast it was after outages", () => {
  const speed = (i: number, more = {}) => ({ at: T + i * 60_000, down: 100, up: 20, ping: 9, jitter: 1, data: 1e8, home: "quiet", ...more });
  const read = (...tests: object[]) => readFinderFile(file({ tests: [1, 2, 3, 4, 5].map((i) => speed(i)).concat(tests as []) }))!;
  const fine = read(speed(6, { after: true }));
  assert.match(testsText(fine), /After outages it tested 1 time, and the speed was never low twice in a row\.$/);
  assert.equal(testNote(fine.tests!.at(-1)!), "Home was quiet. After an outage");
  assert.match(testsText(read(speed(6, { after: true, low: true }), speed(7, { after: true, low: true, again: true }))), /tested 1 time, and 1 of them was low like that\.$/);
  assert.doesNotMatch(testsText(read()), /After/);
});
