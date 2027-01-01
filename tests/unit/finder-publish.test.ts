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

// ---- What is tried before publishing, see .github/workflows/check.yml

const root = new URL("../../", import.meta.url);
const workflow = readFileSync(new URL(".github/workflows/check.yml", root), "utf8");
/** One job of the workflow, as text. */
const job = (name: string) => workflow.split(/^  (?=[\w-]+:$)/m).find((j) => j.startsWith(`${name}:\n`))!;

/** Runs a script with a pretended program, which finds how often it was called before in $n. */
function pretend(script: string, program: string, does: string) {
  const dir = mkdtempSync(join(tmpdir(), "pretend-"));
  writeFileSync(join(dir, program), `#!/bin/sh\nn=$(cat "${dir}/n" 2>/dev/null || echo 0); echo $((n + 1)) >"${dir}/n"\n${does}\n`);
  chmodSync(join(dir, program), 0o755);
  const run = spawnSync("sh", [fileURLToPath(new URL(`scripts/${script}`, root)), "what"], { env: { PATH: `${dir}:${process.env.PATH}`, WAIT: "0" }, encoding: "utf8" });
  return { status: run.status, said: run.stdout + run.stderr };
}

test("a page that stays blank in Chrome isn't published, but Chrome may fail to start once", () => {
  const blank = readFileSync(new URL("web/index.html", root), "utf8");
  const page = '<body><div id="app"><main><button>Start</button></main></div></body>';
  const starts = (does: string) => pretend("page-starts.sh", "google-chrome", does).status;
  assert.equal(starts(`echo '${page}'`), 0);
  assert.equal(starts(`[ "$n" = 0 ] && exit 1; echo '${page}'`), 0);
  assert.equal(starts(`cat <<'END'\n${blank}\nEND`), 1, "its scripts didn't run");
  assert.equal(starts(`echo '<body><div id="app"></div></body>'`), 1, "nothing in it");
  assert.equal(starts(`echo '${page}<p id="old">'`), 1, "stopped halfway");
  assert.equal(starts("exit 1"), 1);
  assert.match(job("image").split("docker/login-action")[0]!, /scripts\/page-starts\.sh http/);
});

test("the finder's image is started before it is published, and must keep running", () => {
  const starts = (report: string, restarts = 0) => pretend("finder-image.sh", "docker", `case "$1" in exec) ${report} ;; inspect) echo ${restarts} ;; esac`).status;
  assert.equal(starts('[ "$n" -lt 4 ] || echo "Watched for 1 min since Fri Jan 1."'), 0);
  assert.equal(starts("echo Nothing yet"), 1);
  assert.equal(starts('echo "Watched for 1 s since Fri Jan 1."'), 1, "it stopped after its first save");
  assert.equal(starts('echo "Watched for 1 min since Fri Jan 1."', 3), 1);
  const publish = job("finder-publish");
  assert.ok(publish.indexOf("scripts/finder-image.sh") > 0 && publish.indexOf("scripts/finder-image.sh") < publish.indexOf("push: true"));
  assert.match(publish, /-finder:\{1\}', github\.repository, github\.sha\)/, "and has a version to go back to");
});

test("the image is tried with the options that the README gives", () => {
  const options = (text: string) => [...text.match(/docker run -d --name [\s\S]*?-v /)![0].matchAll(/ (--(?!name)[a-z-]+ [\w-]+|-e \S+)/g)].map((m) => m[1]);
  const readme = readFileSync(new URL("README.md", root), "utf8");
  const ours = options(readFileSync(new URL("scripts/finder-image.sh", root), "utf8"));
  assert.ok(ours.length >= 5);
  assert.deepEqual(ours, options(readme.slice(readme.indexOf("Linux home servers can use Docker"))));
});

test("every case of the simulated network runs on GitHub, and no publishing waits for it yet", () => {
  const cases = readFileSync(new URL("scripts/finder-net.sh", root), "utf8").match(/CUTS:-([^}]+)\}/)![1]!.split(" ");
  const run = [...job("finder-net").matchAll(/ cuts: ([^}]+) \}/g)].flatMap((m) => m[1]!.split(" "));
  assert.deepEqual(run, cases);
  assert.doesNotMatch(workflow, /needs:.*finder-net/);
});

test("only the job with the downloads can prove where they come from, and does so after publishing them", () => {
  const publish = job("finder-publish");
  assert.ok(publish.indexOf("actions/attest@") > publish.indexOf("scripts/finder-publish.sh"));
  for (const right of ["id-token: write", "attestations: write"]) {
    assert.ok(publish.includes(right));
    assert.equal(workflow.split(right).length, 2, right);
  }
});

test("every action is pinned to a commit", () => {
  const uses = workflow.split("\n").filter((l) => /\buses:/.test(l));
  assert.ok(uses.length > 15);
  for (const l of uses) assert.match(l, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
});
