// Doubts about one of the two speeds inside the home, and how long a test of the line counts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Latency } from "../../engine/index.ts";
import { culprit } from "../../web/answer.ts";
import { oldLine } from "../../web/home/rooms.ts";
import { judge, type Seen, verdict } from "../../web/home/verdict.ts";

const seen = (phone: number, line: number, more: Partial<Seen> = {}): Seen =>
  ({ phone: { download: phone, upload: phone }, line: { download: line, upload: line }, how: "cable", port: 0, crowded: false, busy: false, vpn: false, slow: false, ...more });

test("about the same isn't sure if one of the two may be too low", () => {
  for (const phone of [80, 100, 125]) {
    assert.equal(judge(seen(phone, 100), "download"), "same");
    for (const [doubt, why] of [[{ slow: true }, /too slow itself/], [{ vpn: true }, /uses a VPN/], [{ slow: true, vpn: true }, /too slow itself/]] as const) {
      const v = verdict(seen(phone, 100, doubt))!;
      assert.deepEqual([v.headline, v.download, v.upload], ["This can't tell what the limit is.", "unclear", "unclear"]);
      assert.match(v.notes[0]!, why);
    }
  }
  // Each makes one of the other two answers only more certain.
  assert.equal(judge(seen(300, 100, { slow: true }), "download"), "line");
  assert.equal(judge(seen(50, 100, { vpn: true }), "download"), "wifi");
  // What was said before keeps its words.
  assert.match(verdict(seen(100, 100, { slow: true, vpn: true, busy: true }))!.notes[0]!, /using the internet at the same time/);
  assert.match(verdict(seen(93, 94, { port: 100 }))!.notes[0]!, /network port/);
});

test("a slow computer at home still shows that better Wi-Fi wouldn't help, a VPN doesn't", () => {
  const now = Date.now();
  const ping: Latency = { median: 12, min: 12, max: 14, jitter: 1, spikes: 0, count: 40 };
  const entry = { at: now, result: { ping, download: 98, upload: 98, downloadPing: ping, uploadPing: ping } };
  const line = { download: 100, upload: 100 };
  const who = (more: Partial<Seen>, phone = 100) => culprit(entry, { plan: { download: 0, upload: 0 } }, { ...seen(phone, 100, more), line, at: now }, null, "download")?.who;
  assert.equal(who({}), "line");
  assert.equal(who({ slow: true }), "line");
  assert.equal(who({ slow: true }, 60), undefined);
  for (const more of [{ vpn: true }, { slow: true, busy: true }, { slow: true, vpn: true }, { slow: true, how: "unknown" as const }]) assert.equal(who(more), undefined, JSON.stringify(more));
});

test("a line's result that others slowed isn't an old one", () => {
  const visit = (at: number) => ({ rooms: [], line: { at, download: 1, upload: 1, crowded: true, busy: true } });
  assert.equal(oldLine(visit(1e12), 1e12 + 29 * 60_000), false);
  assert.equal(oldLine(visit(1e12), 1e12 + 30 * 60_000), true);
  assert.equal(oldLine(visit(1e12), 1e12 - 31 * 60_000), true, "the clock was set back");
  assert.equal(oldLine({ rooms: [], line: null }, 1e12), false);
});
