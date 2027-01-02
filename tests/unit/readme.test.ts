// The README is where owners look settings up, so its tables must keep up with the code.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const file = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const [readme, compose, main] = [file("README.md"), file("compose.yaml"), file("server/main.go")];
const rows = readme.split("\n").filter((l) => l.startsWith("| ")).map((l) => l.split("|").slice(1, -1).map((cell) => cell.trim()));
const names = (cell = "") => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
/** The settings' tables have four columns, and no others do. */
const settings = rows.filter((r) => r.length === 4 && r[0] !== "In `.env`");

test("every setting of compose.yaml is in the README, beside its option", () => {
  const used = new Set([...compose.matchAll(/\$\{([A-Z_]+)/g)].map((m) => m[1]!));
  assert.ok(used.size > 20);
  for (const name of used) assert.equal(settings.filter((r) => names(r[0]).includes(name)).length, 1, name);
  const passed = [...compose.matchAll(/^ +- "(?:\$\{[A-Z_]+:\+)?-([a-z-]+)=(?:\$\{|\}\$\{)([A-Z_]+)/gm)];
  assert.ok(passed.length > 20);
  for (const [, option, name] of passed) {
    const row = settings.find((r) => names(r[0]).includes(name!))!;
    assert.equal(names(row[1])[names(row[0]).indexOf(name!)], `-${option}`, name);
  }
});

test("an older image isn't given options it doesn't know, unless they are set", () => {
  // What the first published image knew. Don't add to these: a new option goes the other way.
  const first = ["daily-gb", "max-tests", "tests-per-hour", "trust-proxy", "hide-busy-ping", "metrics-addr", "site-name", "accent", "operator", "contact", "hosting", "proxy-logs"];
  const command = compose.slice(compose.indexOf("    command:"), compose.indexOf("    environment:"));
  const lines = command.split("\n").filter((l) => l.startsWith("      - "));
  assert.ok(lines.length > 20);
  for (const l of lines) {
    if (l.startsWith(`      - "-addr=`)) continue; // the first image knew -addr; Compose now sets the host-network listen address
    if (first.some((o) => l.startsWith(`      - "-${o}=`))) continue;
    const [, name, option] = l.match(/"\$\{([A-Z_]+):\+-([a-z-]+)=/) ?? [];
    assert.equal(l, `      - "\${${name}:+-${option}=}\${${name}:--bench=false}"`);
  }
  assert.match(main, /flag\.Bool\("bench", false,/);
});

test("the command that deletes old test records finds the volume itself, and shows what is left", () => {
  const [line, ...more] = readme.split("\n").filter((l) => l.includes("rm -f /data/"));
  assert.equal(more.length, 0);
  assert.match(line!, /--volumes-from "\$\(docker compose ps -aq speedtest\)" alpine sh -c 'rm -f \/data\/tests-\*\.jsonl\* \/data\/names\.json\*; ls \/data'$/);
});

test("each backup gets a folder of its own, and is put back from a folder named like that", () => {
  const copies = [...readme.matchAll(/^ +docker compose cp speedtest:\/data (.+)$/gm)].map((m) => m[1]!);
  assert.deepEqual(copies, ['"./speedtest-backup-$(date +%Y-%m-%d-%H%M)"']);
  const back = readme.split("\n").filter((l) => l.includes("cp -a /from/. /data/"));
  assert.equal(back.length, 1);
  // A mount, as -v would make an empty folder where a name has a typo, and then put nothing back.
  assert.match(back[0]!, / --mount "type=bind,src=\$PWD\/speedtest-backup-\d{4}-\d\d-\d\d-\d{4},dst=\/from,readonly" alpine /);
});

test("with docker run, both images have steps to update, and the finder's options come after run", () => {
  for (const [image, name] of [["speedtest", "speedtest"], ["speedtest-finder", "finder"]]) {
    assert.ok(readme.includes(`\n    docker pull ghcr.io/gadgetusaf/${image}\n    docker stop ${name} && docker rm ${name}\n`), image);
  }
  const after = [...readme.matchAll(/^ +ghcr\.io\/gadgetusaf\/speedtest-finder (.+)$/gm)].map((m) => m[1]!);
  assert.ok(after.length > 0);
  for (const a of after) assert.match(a, /^run -/);
});

test("the README's tables name no setting that isn't there, and every option an owner needs", () => {
  const options = new Set([...main.matchAll(/flag\.\w+\([^"\n]*"([a-z-]+)"/g)].map((m) => m[1]!));
  const told = new Set(settings.flatMap((r) => names(r[1])).map((o) => o.slice(1)));
  for (const o of told) assert.ok(options.has(o), `-${o} isn't an option`);
  for (const o of options) if (o !== "bench" && o !== "health") assert.ok(told.has(o), `-${o} isn't in the README`);
  for (const name of settings.flatMap((r) => names(r[0]))) assert.ok(compose.includes(`\${${name}`), `${name} isn't in compose.yaml`);
});

test("links to parts of the README lead somewhere, also those from the site", () => {
  const parts = new Set([...readme.matchAll(/^#+ (.+)$/gm)].map((m) => m[1]!.toLowerCase().replace(/[^\w -]/g, "").replaceAll(" ", "-")));
  const site = ["web/Finder.svelte", "web/Homes.svelte"].map(file).join("\n");
  const links = [...readme.matchAll(/\]\(#([^)]+)\)/g), ...site.matchAll(/github\.com\/gadgetusaf\/speedtest#([\w-]+)/g)].map((m) => m[1]!);
  assert.ok(links.includes("problem-finder") && links.length > 20);
  for (const l of links) assert.ok(parts.has(l), `#${l}`);
  for (const [, path] of readme.matchAll(/\]\((?!#|https?:)([^)]+)\)/g)) assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
});

test("what a server keeps in its own folder never gets into an image", () => {
  const ignored = file(".dockerignore").split("\n");
  assert.ok(ignored.lastIndexOf("server/data") > ignored.indexOf("!server"));
});
