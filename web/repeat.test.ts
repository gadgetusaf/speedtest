import assert from "node:assert/strict";
import { test } from "node:test";
import { FailedError, LoadError, RefusedError } from "../engine/index.ts";
import { askAgain, dataText, gb, missed, missedText } from "./repeat.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };

test("estimates the data that repeating will use", () => {
  const r = { download: 692, upload: 188, ping, downloadPing: null, uploadPing: null };
  assert.equal(dataText(r, 30), "At your last speeds, that's up to 1.2 GB a test, or 28 GB over 12 hours.");
  assert.deepEqual([0.001, 0.25, 0.996, 3.14, 144.4].map(gb), ["under 10 MB", "250 MB", "1.0 GB", "3.1 GB", "144 GB"]);
});

test("says when and why tests of a series couldn't run", () => {
  const time = (at: number) => `${at}:00`;
  const [off, busy] = ["this device was offline", "the server was busy"];
  assert.equal(missedText([{ at: 3, why: off }], time), "Couldn't run at 3:00: this device was offline.");
  assert.equal(
    missedText([{ at: 3, why: off }, { at: 4, why: busy }, { at: 5, why: off }, { at: 6, why: off }], time),
    "Couldn't run at 3:00, 5:00 and 6:00: this device was offline. Couldn't run at 4:00: the server was busy.",
  );
  assert.equal(missed(new FailedError("x", "reach"), false).why, off);
  assert.equal(missed(new FailedError("x", "reach"), true).why, "this site couldn't be reached");
  assert.equal(missed(new FailedError("x", "site"), false).why, "this site answered with an error", "it did answer");
  assert.equal(missed(new LoadError("x"), true).why, "the page couldn't load the test");
  assert.equal(missed(new Error("x"), true).why, "the test broke off");
});

test("asks again soon after a busy moment, but once, and not after other refusals", () => {
  const refused = (reason: string, retryAfter = 30) => missed(new RefusedError({ reason, retryAfter }), true);
  for (const reason of ["busy", "client_busy"]) {
    assert.equal(askAgain(refused(reason), false, 1000, 1_800_000, 0.5), 36_000, reason);
    assert.equal(askAgain(refused(reason), true, 1000, 1_800_000, 0.5), 0, `${reason}, again`);
    assert.equal(askAgain(refused(reason, 7200), false, 1000, 1_800_000, 0.5), 0, `${reason}, after the next turn`);
  }
  for (const reason of ["hourly", "daily", "client_daily", "blocked", "new"]) assert.equal(askAgain(refused(reason), false, 0, 1e9), 0, reason);
  assert.equal(askAgain(missed(new Error("x"), true), false, 0, 1e9), 0);
});
