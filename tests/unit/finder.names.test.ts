// Name lookups in the problem finder's results: read, kept and put in words.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Found, type Hour, loadFound, merge, type Names, namesText, type Outage, packFound, readFinderFile, saveFound, since, unpackFound } from "../../web/finder.ts";

const H = 3_600_000;
const T = 1_800_000 * H / 1000;
const hour = (n: number, more: Partial<Hour> = {}): Hour =>
  ({ at: T + n * H, watched: H, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12, ...more });
const file = (f: Partial<Found>) => JSON.stringify({ app: "speedtest-finder", version: 1, id: "ABC", made: T + 99 * H, outages: [], hours: [hour(0)], ...f });
const names = (usual = 48, more: Partial<Names> = {}): Names => ({ services: [[36, 0, usual, usual * 2], [12, 0, 11, 20], [12, 1, 14, 22], [12, 12, 0, 0]], ...more });
const out = (n: number, more: Partial<Outage> = {}): Outage => ({ start: T + n * H, end: T + n * H + 5000, fault: "dns", ...more });

test("says the same as the finder", () => {
  const { cases } = JSON.parse(readFileSync(new URL("../../server/cmd/finder/testdata/naming.json", import.meta.url), "utf8")) as
    { cases: { name: string; hours: { count: number; names?: Names }[]; lookups: string[]; want: string[] }[] };
  assert.ok(cases.length >= 10);
  for (const c of cases) {
    const hours = c.hours.flatMap((h) => Array.from({ length: h.count }, () => h.names)).map((n, i) => hour(i, n && { names: n }));
    const outages = [out(0, { fault: "site", elsewhere: "yes" }), ...c.lookups.map((e, i) => ({ ...out(i), elsewhere: e || undefined }) as Outage)];
    assert.deepEqual(namesText({ id: "A", made: 1, hours, outages }), c.want, c.name);
  }
});

test("a file's name lookups are read, saved, backed up and merged", () => {
  const f = readFinderFile(file({ hours: [hour(0), hour(1, { names: names() }), hour(2, { names: names(5, { skipped: 3 }), providerPing: 8, steps: [[9, 0, 0], [9, 0, 0], [9, 1, 1]] })], outages: [out(0), out(1, { elsewhere: "yes" }), out(2, { elsewhere: "no" })] }))!;
  assert.deepEqual(f.hours.map((h) => h.names), [undefined, names(), names(5, { skipped: 3 })]);
  assert.deepEqual(f.outages.map((o) => o.elsewhere), [undefined, "yes", "no"]);
  let kept = "";
  const store = { getItem: () => kept, setItem: (_: string, v: string) => void (kept = v), removeItem() {} };
  saveFound(store, f);
  assert.deepEqual(loadFound(store), f);
  assert.deepEqual(merge(f, readFinderFile(file({ made: T + 100 * H, hours: [hour(3, { names: names(7) })] }))!).hours.map((h) => h.names?.services[0]![2]), [undefined, 48, 5, 7]);
  assert.equal(since(f, 1, T + 25.5 * H).hours.length, 2);
});

test("damaged name lookups are left out, and the hour stays", () => {
  const s = names().services;
  for (const bad of [null, 5, "x", [], {}, { services: 5 }, { services: s.slice(1) }, { services: [...s, s[0]] }, { services: [[1, 2, 3], ...s.slice(1)] },
    { services: [[1, 2, 5, 5], ...s.slice(1)] }, { services: [[1.5, 0, 5, 5], ...s.slice(1)] }, { services: [[3, 0, 9, 5], ...s.slice(1)] }, { services: [[3, 0, "9", 9], ...s.slice(1)] },
    { services: [[3, 0, -1, 9], ...s.slice(1)] }, { services: [[3, 0, 5, 1e9], ...s.slice(1)] }, { services: s, skipped: -1 }, { services: s, skipped: "<b>" }, { services: s, skipped: 0.5 }])
    assert.deepEqual(readFinderFile(file({ hours: [hour(0, { names: bad as Names })] }))!.hours, [hour(0)], JSON.stringify(bad));
  const odd = readFinderFile(file({ hours: [hour(0, { names: { services: s, extra: "<script>" } as Names })], outages: [out(0, { elsewhere: "<b>" as "yes" }), out(1, { elsewhere: true as unknown as "yes" })] }))!;
  assert.deepEqual(odd.hours, [hour(0, { names: { services: s } })]);
  assert.deepEqual(odd.outages, [out(0), out(1)]);
});

test("older pages still open what is saved now, and this one what they saved", () => {
  const steps = [[1800, 0, 0], [1800, 0, 0], [1800, 1, 0]];
  const plain: Found = { id: "ABC", made: T + 9 * H, outages: [], hours: [hour(0, { providerPing: 8, steps })] };
  assert.deepEqual(Object.keys(packFound(plain)), ["id", "made", "outages", "hours"]);
  const packed = packFound({ ...plain, hours: [{ ...plain.hours[0]!, names: names() }] });
  // Older pages take the last three numbers of an hour's list as the internet's pings.
  assert.deepEqual(packed.hours, packFound(plain).hours);
  assert.deepEqual(unpackFound(packFound(plain)), plain);
  for (const bad of [5, [], [5], [[1, 2]], [Array(17).fill("x")], [Array(18).fill(1)]]) assert.deepEqual(unpackFound({ ...packed, names: bad }), plain, JSON.stringify(bad));
});

test("a damaged hour doesn't give its name lookups to the next one", () => {
  const packed = packFound({ id: "ABC", made: T + 9 * H, outages: [], hours: [hour(0, { names: names(1) }), hour(1, { names: names(2) })] });
  const back = unpackFound({ ...packed, hours: [null, packed.hours[1]] })!;
  assert.deepEqual(back.hours, [hour(1, { names: names(2) })]);
});

test("90 days of results still fit", () => {
  const steps = [[1800, 10, 10], [1800, 10, 10], [1800, 10, 10]];
  const s = [[36, 1, 48.123, 1000.123], [12, 1, 11.123, 20.123], [12, 1, 14.123, 22.123], [12, 1, 19.123, 40.123]];
  const f = readFinderFile(file({ hours: Array.from({ length: 24 * 90 }, (_, i) => hour(i, { providerPing: 8.12, steps, names: { services: s } })) }))!;
  assert.equal(f.hours.length, 2160);
  assert.ok(JSON.stringify(f).length < 1_200_000 && JSON.stringify(packFound(f)).length < 500_000, `${JSON.stringify(f).length} ${JSON.stringify(packFound(f)).length}`);
});
