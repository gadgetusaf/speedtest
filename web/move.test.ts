import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { MAX_FILE } from "./backup.ts";
import { fromLink, newCode, readCode, seal, secrets, showCode, toLink, unseal } from "./move.ts";
import { qr } from "./qr.ts";

test("codes survive typing and links", () => {
  const code = newCode();
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{16}$/);
  assert.notEqual(code, newCode());
  assert.equal(readCode(` ${showCode(code).toLowerCase().replaceAll("-", " ")} `), code);
  assert.equal(readCode("oOiI-lL00-0000-0000"), "0011110000000000");
  for (const bad of ["", "ABCD", "ABCD-EFGH-JKMN-PQRSU", "ABCD-EFGH-JKMN-PQR!", "UBCD-EFGH-JKMN-PQRS"]) assert.equal(readCode(bad), null, bad);
  assert.equal(fromLink(new URL(toLink("https://example.com/", code)).hash), code);
  assert.deepEqual([fromLink("#r=1"), fromLink(""), fromLink("#move=x")], [undefined, undefined, null]);
});

test("only the right code opens it, and only if it is whole", async () => {
  const [a, b] = [await secrets("ABCDEFGHJKMNPQRS"), await secrets("ABCDEFGHJKMNPQRT")];
  assert.match(a.room, /^[0-9a-f]{32}$/);
  assert.notEqual(a.room, b.room);
  // Other versions of the page must find the same room.
  assert.equal(a.room, (await secrets("ABCDEFGHJKMNPQRS")).room);
  await assert.rejects(crypto.subtle.exportKey("raw", a.key));
  const text = JSON.stringify({ name: "Küche 🏠", tests: Array(3000).fill("same") });
  const sealed = await seal(text, a.key);
  assert.ok(sealed.length < 1000);
  assert.ok(!Buffer.from(sealed).includes("same"));
  assert.notDeepEqual(sealed, await seal(text, a.key)); // the same data never looks the same
  assert.equal(await unseal(sealed, a.key), text);
  const broken = { why: "unreadable" };
  await assert.rejects(unseal(sealed, b.key), broken);
  await assert.rejects(unseal(sealed.slice(0, -1), a.key), broken);
  for (const i of [0, 12, sealed.length - 1]) await assert.rejects(unseal(sealed.with(i, sealed[i]! ^ 1) as Uint8Array<ArrayBuffer>, a.key), broken);
  await assert.rejects(unseal(new Uint8Array(0), a.key), broken);
  await assert.rejects(unseal(await seal("0".repeat(MAX_FILE + 1), a.key), a.key), broken); // a zip bomb
});

test("QR codes stay as they were when macOS read all of them", () => {
  const all = [1, 14, 15, 26, 27, 42, 43, 62, 63, 84, 85, 106, 107, 122, 123, 152, 153, 180, 181, 213].map((n) => qr("a".repeat(n))!);
  assert.deepEqual([...new Set(all.map((m) => (m.length - 17) / 4))], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(qr("a".repeat(214)), null);
  const dots = all.map((m) => m.map((r) => r.map(Number).join("")).join("\n")).join("\n\n");
  assert.equal(createHash("sha256").update(dots).digest("hex"), "93403020437ceff8d9b4d23d885418afc612da2109fdc9d5d6e79f85034c41cb");
});
