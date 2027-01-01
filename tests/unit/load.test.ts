// What the page offers when the tools couldn't be loaded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reloadHelps } from "../../web/load.ts";

const MINE = "/assets/index-a1.js";
const page = (script: string, status = 200) => async () => new Response(`<script type="module" src="${script}"></script>`, { status });

test("opening the page again is offered once the site has another version", async () => {
  assert.equal(await reloadHelps(MINE, 1, page("/assets/index-b2.js")), true);
  assert.equal(await reloadHelps(MINE, 1, page(MINE)), false);
});
test("it is offered too if another try failed though the site answers, as some browsers remember a failure", async () => {
  assert.equal(await reloadHelps(MINE, 2, page(MINE)), true);
});
test("it never is while the site can't be reached, as the page would be lost", async () => {
  for (const tries of [1, 2, 9]) {
    assert.equal(await reloadHelps(MINE, tries, () => Promise.reject(new TypeError("Failed to fetch"))), false);
    assert.equal(await reloadHelps(MINE, tries, page("", 503)), false);
  }
});
