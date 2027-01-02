import assert from "node:assert/strict";
import { test } from "node:test";
import { faultText, sideOf } from "../../web/finder.ts";

test("an outage that nobody can place mentions the VPN if there was one", () => {
  const o = { start: 1, end: 2, fault: "unclear" } as const;
  assert.equal(faultText({ ...o, vpn: true }), "Unclear, perhaps the VPN");
  assert.equal(faultText(o), "Unclear: your router doesn't answer pings");
  assert.equal(sideOf({ ...o, vpn: true }), "other");
});
