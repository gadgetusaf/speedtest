// Do the tests notice mistakes? Makes one small fault at a time in a copy of a
// source file, runs the tests, and lists the faults that nothing caught.
//
//   node scripts/mutate.mjs web/drops.ts                       tests that import it
//   node scripts/mutate.mjs server/limits.go --max=80 --jobs=2 --run=Limits
//
// Not every fault left over is a gap: some don't change what the code does.
//
// A fault can make a loop run forever or fill the memory, so each run has little
// time and memory, and is stopped with everything it started. At most two
// copies of this tool run at a time on a computer; others wait for them.
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const [source] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const option = (name, or) => Number(process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? or);
if (!source || !/\.(ts|go)$/.test(source)) {
  console.error("Usage: node scripts/mutate.mjs FILE.ts|FILE.go [--max=60] [--jobs=2] [--run=NAME]");
  process.exit(2);
}
const only = process.argv.find((a) => a.startsWith("--run="))?.slice(6); // Go: only tests whose name matches
const go = source.endsWith(".go");
const text = readFileSync(join(root, source), "utf8");

// Spaces around operators are required, so types like Map<a, b> are left alone.
const FAULTS = [
  [/ < /g, " <= "], [/ <= /g, " < "], [/ > /g, " >= "], [/ >= /g, " > "],
  [/ && /g, " || "], [/ \|\| /g, " && "], [/ \?\? /g, " && "],
  [/ === /g, " !== "], [/ !== /g, " === "], [/ == /g, " != "], [/ != /g, " == "],
  [/ \+ /g, " - "], [/ - /g, " + "], [/ \* /g, " / "], [/ \/ /g, " * "], [/ \+= /g, " -= "],
  [/\btrue\b/g, "false"], [/\bfalse\b/g, "true"], [/\bMath\.min\b/g, "Math.max"], [/\bMath\.max\b/g, "Math.min"],
  [/(?<![\w.#"'])\d[\d_]*(?![\w.]*["'])\b/g, (n) => { const v = Number(n.replaceAll("_", "")); return String(v < 100 ? v + 1 : v * 2); }],
  [/\bif \((?!!)(\w)/g, "if (!$1"],
  [/\bcontinue\b/g, "break"],
];
/** Comments, strings, patterns and types become blanks, so that no fault lands there. */
const code = text
  .replace(/\/\*[^]*?\*\/|(?<![:"'`\\])\/\/.*/g, (m) => m.replace(/[^\n]/g, " "))
  .replace(go ? /"(?:\\.|[^"\\\n])*"|`[^`]*`/g : /"(?:\\.|[^"\\\n])*"|(?<=[(,=:&|] ?)\/(?:\\.|\[[^\]\n]*\]|[^/\\\n])+\/[a-z]*/g, (m) => m.replace(/[^\n]/g, " "))
  .replace(/^(?:export )?(?:interface|type|import)\b.*$/gm, (m) => " ".repeat(m.length));

const all = FAULTS.flatMap(([find, put]) => [...code.matchAll(find)].map((m) => {
  const to = typeof put === "string" ? m[0].replace(new RegExp(find.source), put) : put(m[0]);
  return { at: m.index, line: text.slice(0, m.index).split("\n").length, from: m[0].trim(), to: to.trim(), text: text.slice(0, m.index) + to + text.slice(m.index + m[0].length) };
})).sort((a, b) => a.at - b.at);
const max = option("max", 60);
// Evenly spread over the file if there are too many.
const chosen = all.length <= max ? all : Array.from({ length: max }, (_, i) => all[Math.floor((i * all.length) / max)]);

const tests = go ? [] : ["engine", "web", "tests/unit"].flatMap((d) => readdirSync(join(root, d)).filter((f) => f.endsWith(".test.ts")).map((f) => join(d, f)))
  .filter((f) => readFileSync(join(root, f), "utf8").includes(`/${basename(source)}`));
if (!go && !tests.length) throw new Error(`No test imports ${source}`);

const MEMORY = 1024; // MB for everything a run starts
let patience = 60_000; // ms; much less once it's known how long the tests take
const running = new Set();
/** Stops a run and everything it started: they share a group. */
const stop = (child) => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* It has ended. */ } };
process.on("exit", () => running.forEach(stop));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(1));

const read = (cmd, args) => new Promise((ok) => {
  let out = "";
  const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
  p.stdout.on("data", (d) => (out += d));
  p.on("close", () => ok(out));
  p.on("error", () => ok(""));
});
/** Stops runs that use too much memory. */
let looking = false;
const guard = setInterval(async () => {
  if (looking || !running.size) return;
  looking = true;
  const used = new Map();
  for (const line of (await read("ps", ["-axo", "pgid=,rss="])).split("\n")) {
    const [group, kb] = line.trim().split(/\s+/).map(Number);
    used.set(group, (used.get(group) ?? 0) + kb / 1024);
  }
  for (const child of running) if (used.get(child.pid) > MEMORY * (go ? 3 : 1)) stop(child); // Go's compiler needs more
  looking = false;
}, 100);

const run = (cmd, args, cwd) => new Promise((ok, no) => {
  // The system stops it after 30 s of work, even if this tool is gone by then.
  const child = spawn("/bin/sh", ["-c", 'ulimit -t 30; exec "$@"', "sh", cmd, ...args], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GOMAXPROCS: "4", GOMEMLIMIT: "1GiB" } });
  running.add(child);
  let out = "";
  const add = (d) => { if (out.length < 1 << 24) out += d; };
  child.stdout.on("data", add);
  child.stderr.on("data", add);
  const timer = setTimeout(stop, patience, child);
  child.on("error", no);
  child.on("exit", () => stop(child)); // what it left behind
  child.on("close", (status) => {
    clearTimeout(timer);
    running.delete(child);
    ok({ passed: status === 0, out });
  });
});

for (let told = false, turn = 0; ; turn++) {
  const lock = join(tmpdir(), `speedtest-mutate${turn % 2 ? "-2" : ""}.lock`);
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
    process.on("exit", () => rmSync(lock, { force: true }));
    break;
  } catch {
    let alive = true;
    try {
      const pid = Number(readFileSync(lock, "utf8"));
      if (pid) process.kill(pid, 0);
      else alive = Date.now() - statSync(lock).mtimeMs < 5000; // just being written
    } catch (e) {
      alive = e.code === "EPERM";
    }
    if (!alive) { rmSync(lock, { force: true }); continue; }
    if (turn > 0 && !told) {
      told = true;
      console.error("Waiting for other runs of this tool to finish.");
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}
const work = mkdtempSync(join(tmpdir(), "mutate-"));
async function check(copy, content) {
  if (go) {
    // Go can swap one file by itself.
    writeFileSync(join(copy, "fault.go"), content);
    writeFileSync(join(copy, "overlay.json"), JSON.stringify({ Replace: { [join(root, source)]: join(copy, "fault.go") } }));
    return run("go", ["test", "-trimpath", "-p=2", "-failfast", ...(only ? [`-run=${only}`] : []), `-overlay=${join(copy, "overlay.json")}`, "."], dirname(join(root, source)));
  }
  writeFileSync(join(copy, source), content);
  return run(process.execPath, ["--max-old-space-size=512", "--test", "--test-concurrency=2", ...tests], copy);
}

const missed = [];
let invalid = 0;
try {
  const copies = Array.from({ length: Math.min(option("jobs", 2), 4, chosen.length || 1) }, (_, i) => {
    const copy = join(work, String(i));
    cpSync(join(root, "engine"), join(copy, "engine"), { recursive: true });
    if (!go) {
      for (const d of ["web", "tests"]) cpSync(join(root, d), join(copy, d), { recursive: true });
      cpSync(join(root, "server/cmd/finder/testdata"), join(copy, "server/cmd/finder/testdata"), { recursive: true });
      cpSync(join(root, "package.json"), join(copy, "package.json"));
      symlinkSync(join(root, "node_modules"), join(copy, "node_modules"));
    }
    return copy;
  });
  const began = performance.now();
  const whole = await check(copies[0], text);
  if (!whole.passed) throw new Error(`The tests fail without any fault:\n${whole.out.slice(-3000)}`);
  patience = Math.min(patience, 5000 + 4 * (performance.now() - began));
  const left = [...chosen];
  await Promise.all(copies.map(async (copy) => {
    for (let f; (f = left.shift()); ) {
      const r = await check(copy, f.text);
      if (/\[build failed\]|^\s*SyntaxError\b(?!.*JSON)/m.test(r.out)) invalid++;
      else if (r.passed) missed.push(f);
    }
  }));
} finally {
  clearInterval(guard);
  rmSync(work, { recursive: true, force: true });
}
const tried = chosen.length - invalid;
console.log(`${source}: ${tried - missed.length} of ${tried} faults caught${all.length > max ? ` (a sample of ${all.length})` : ""}`);
for (const f of missed.sort((a, b) => a.at - b.at)) console.log(`  line ${f.line}: "${f.from}" → "${f.to}"   ${text.split("\n")[f.line - 1].trim().slice(0, 110)}`);
