// What is published when GitHub has no Mac free, when an earlier run left gaps, or when an old run is started again.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const workflow = readFileSync(new URL(".github/workflows/check.yml", root), "utf8");
const job = (name: string) => workflow.split(/^  (?=[\w-]+:$)/m).find((j) => j.startsWith(`${name}:\n`))!;
const script = (name: string) => fileURLToPath(new URL(`scripts/${name}`, root));

/** The job's condition, worked out as GitHub does, for a push to main. */
function publishes(mac: { result: string; began?: string }, finder = "success", stopped = false, event = "push", ref = "refs/heads/main") {
  const text = job("finder-publish").match(/^    if: >-\n((?: {6}.*\n)+)/m)![1]!.replaceAll("needs.finder-mac", "needs.mac");
  const needs = { finder: { result: finder }, mac: { result: mac.result, outputs: { began: mac.began ?? "" } } };
  const has = (all: string[], one: string) => all.includes(one);
  return new Function("needs", "github", "cancelled", "contains", "fromJSON", `return ${text}`)(needs, { event_name: event, ref }, () => stopped, has, JSON.parse) as boolean;
}

test("without a free Mac the rest is published, whatever GitHub calls that, but a failure on a Mac stops all", () => {
  assert.equal(publishes({ result: "success", began: "1" }), true);
  for (const result of ["failure", "cancelled"]) {
    assert.equal(publishes({ result }), true, `no Mac: ${result}`);
    assert.equal(publishes({ result, began: "1" }), false, `on a Mac: ${result}`);
  }
  assert.equal(publishes({ result: "skipped" }, "skipped"), false, "the tests failed");
  assert.equal(publishes({ result: "failure" }, "failure"), false);
  assert.equal(publishes({ result: "success", began: "1" }, "success", true), false, "somebody stopped it");
  assert.equal(publishes({ result: "success", began: "1" }, "success", false, "pull_request"), false);
  assert.equal(publishes({ result: "success", began: "1" }, "success", false, "push", "refs/heads/other"), false);
});

test("a Mac says that it began before anything there can fail", () => {
  const mac = job("finder-mac");
  assert.match(mac, /^ {6}began: \$\{\{ steps\.began\.outputs\.yes \}\}$/m);
  const first = mac.split(/^ {6}- /m)[1]!;
  assert.match(first, /^id: began\n/);
  assert.match(first, /^ {8}run: echo yes=1 >>"\$GITHUB_OUTPUT"$/m);
  assert.match(first, /^ {8}working-directory: \.$/m, "the job's own folder isn't there yet");
});

const NAMES = ["finder-linux-amd64", "finder-macos-arm64", "finder-macos-intel"];
/** Publishes without a Mac over a release that lacks these. */
function repair(lacks: string[], trouble = "") {
  const dir = mkdtempSync(join(tmpdir(), "repair-"));
  const [bin, dist, site, out] = ["bin", "dist", "site", "out"].map((d) => join(dir, d)) as [string, string, string, string];
  for (const d of [bin, dist, site]) mkdirSync(d);
  for (const [to, what] of [[dist, "new"], [site, "old"]] as const) {
    for (const n of NAMES) if (to === dist || !lacks.includes(n)) writeFileSync(join(to, n), what);
    if (to === dist || !lacks.includes("SHA256SUMS")) writeFileSync(join(to, "SHA256SUMS"), NAMES.map((n) => `${what}  ${n}\n`).join(""));
  }
  writeFileSync(join(bin, "gh"), `#!/bin/sh
[ "$2" = "${trouble}" ] && exit 1
case "$2" in
download) cp "${site}/SHA256SUMS" "$7/" ;;
view) for f in "${site}"/*; do echo "$(basename "$f") $(($(wc -c <"$f"))) uploaded"; done ;;
upload) cp ./* "${site}/" ;;
esac
`);
  chmodSync(join(bin, "gh"), 0o755);
  const run = spawnSync("sh", [script("finder-publish.sh"), dist, "no-mac"], { env: { PATH: `${bin}:${process.env.PATH}`, WAIT: "0", GITHUB_OUTPUT: out }, encoding: "utf8" });
  return { status: run.status, said: run.stderr, missing: existsSync(out) && /^missing=./m.test(readFileSync(out, "utf8")), files: Object.fromEntries(readdirSync(site).map((f) => [f, readFileSync(join(site, f), "utf8")])) };
}

test("without a Mac, what an earlier run lost is repaired as far as it can be, and the rest isn't passed over", () => {
  const whole = repair([]);
  assert.deepEqual([whole.status, whole.missing], [0, false], whole.said);

  const sums = repair(["SHA256SUMS", "finder-linux-amd64"]);
  assert.equal(sums.status, 0, sums.said);
  assert.equal(sums.files["finder-linux-amd64"], "new");
  assert.equal(sums.files["SHA256SUMS"], "new  finder-linux-amd64\n", "no checksum for a program that it doesn't belong to");
  assert.equal(sums.missing, true, "the Mac's downloads have no checksums");

  const mac = repair(["finder-macos-arm64"]);
  assert.equal(mac.status, 0, "or the proof for the others would be left out");
  assert.equal(mac.files["finder-linux-amd64"], "new");
  assert.equal(mac.missing, true);
  assert.match(mac.said, /finder-macos-arm64 or its checksum isn't there/);
});

test("checksums that are there but can't be had now are never thrown away", () => {
  for (const trouble of ["view", "download"]) {
    const { status, files } = repair([], trouble);
    assert.notEqual(status, 0, trouble);
    assert.equal(files["SHA256SUMS"], NAMES.map((n) => `old  ${n}\n`).join(""), trouble);
  }
});

test("a missing download for the Mac turns the run red, after all else is done", () => {
  const last = job("finder-publish").trimEnd().split(/^ {6}- /m).at(-1)!;
  assert.match(last, /^ {8}if: steps\.downloads\.outputs\.missing\n {8}run: exit 1$/m);
  assert.match(job("finder-publish"), /^ {8}id: downloads\n(?: {8,}.*\n)*? {10}scripts\/finder-publish\.sh /m);
});

test("an old run that is started again can't put an older version back", () => {
  const newest = (answer: string) => {
    const dir = mkdtempSync(join(tmpdir(), "newest-"));
    writeFileSync(join(dir, "gh"), `#!/bin/sh\n[ "$*" = "api repos/me/it/commits/main --jq .sha" ] || exit 2\n${answer}\n`);
    chmodSync(join(dir, "gh"), 0o755);
    const run = spawnSync("sh", [script("still-newest.sh")], { env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "me/it", GITHUB_SHA: "abc" }, encoding: "utf8" });
    return { status: run.status, said: run.stderr };
  };
  assert.equal(newest("echo abc").status, 0);
  const old = newest("echo def");
  assert.equal(old.status, 1);
  assert.match(old.said, /moved on to def/);
  assert.notEqual(newest("exit 1").status, 0, "nobody knows");
  assert.notEqual(newest("").status, 0);

  for (const [name, when] of [
    ["finder-publish", "github.run_attempt > 1"],
    ["image", "github.run_attempt > 1 && github.event_name != 'pull_request' && github.ref == 'refs/heads/main'"],
  ] as const) {
    const steps = job(name).split(/^ {6}- /m);
    const at = steps.findIndex((s) => s.includes("scripts/still-newest.sh"));
    assert.ok(at > 0, name);
    assert.ok(steps[at]!.includes(`        if: ${when}\n`), name);
    assert.ok(steps[at]!.includes("GH_TOKEN: ${{ github.token }}"), name);
    assert.ok(at < steps.findIndex((s) => s.includes("docker/login-action@")), `${name}: before it can publish anything`);
  }
});
