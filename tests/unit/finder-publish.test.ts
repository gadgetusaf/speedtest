// Publishing the finder, with a pretended GitHub that has trouble.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../scripts/finder-publish.sh", import.meta.url));

/** Fails the first `bad` uploads after deleting everything and sending one file. */
function publish(bad: number, ...more: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "publish-"));
  const [bin, dist, site] = ["bin", "dist", "site"].map((d) => join(dir, d)) as [string, string, string];
  for (const d of [bin, dist, site]) mkdirSync(d);
  const names = ["finder-linux-amd64", "finder-macos-arm64", "finder-windows-amd64.exe"];
  for (const [to, what] of [[dist, "new one"], [site, "old"]] as const) {
    for (const n of names) writeFileSync(join(to, n), what);
    writeFileSync(join(to, "SHA256SUMS"), names.map((n) => `${what.slice(0, 3)}  ${n}\n`).join(""));
  }
  writeFileSync(join(dir, "bad"), String(bad));
  writeFileSync(join(bin, "gh"), `#!/bin/sh
cd "$OLDPWD" 2>/dev/null; cd "$DIST"
case "$2" in
download) cp "$SITE/SHA256SUMS" "$7/" ;;
view) for f in "$SITE"/*; do echo "$(basename "$f") $(($(wc -c <"$f"))) uploaded"; done ;;
upload)
  n=$(cat "$SITE/../bad")
  if [ "$n" -gt 0 ]; then echo $((n - 1)) >"$SITE/../bad"; rm "$SITE"/*; cp finder-linux-amd64 "$SITE/"; echo "HTTP 500" >&2; exit 1; fi
  cp ./* "$SITE/" ;;
esac
`);
  chmodSync(join(bin, "gh"), 0o755);
  const run = spawnSync("sh", [script, dist, ...more], { env: { PATH: `${bin}:${process.env.PATH}`, WAIT: "0", SITE: site, DIST: dist }, encoding: "utf8" });
  return { status: run.status, said: run.stderr, files: Object.fromEntries(readdirSync(site).map((f) => [f, readFileSync(join(site, f), "utf8")])) };
}

test("downloads that GitHub lost halfway are sent again", () => {
  const { status, files, said } = publish(2);
  assert.equal(status, 0, said);
  assert.equal(Object.keys(files).length, 4);
  for (const [name, text] of Object.entries(files)) if (name !== "SHA256SUMS") assert.equal(text, "new one", name);
});

test("trouble that stays is reported", () => {
  assert.equal(publish(9).status, 1);
});

test("without a Mac to try it on, the Mac's download and its checksum stay the old ones", () => {
  const { status, files, said } = publish(0, "no-mac");
  assert.equal(status, 0, said);
  assert.equal(files["finder-macos-arm64"], "old");
  assert.equal(files["finder-linux-amd64"], "new one");
  assert.deepEqual(files["SHA256SUMS"]!.trim().split("\n").sort(), ["new  finder-linux-amd64", "new  finder-windows-amd64.exe", "old  finder-macos-arm64"]);
});
