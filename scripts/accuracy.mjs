// Compares the engine with iperf3 over simulated links, about 50 s per set.
// Usage: node scripts/accuracy.mjs [basic|fast|far|bloat|rough|http2] [chrome|firefox|simulator] [full]
// Tests may end early, as on the page; `full` measures all 8 seconds.
// The simulator must already be booted; it runs one link at a time, so slower.
import { execFile, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const LIMIT = 5; // percent
const TIMEOUT = 60_000;
const SETS = {
  basic: [
    { name: "DSL", down: 10, up: 1, rtt: 40 },
    { name: "Mobile", down: 50, up: 10, rtt: 60 },
    { name: "Cable", down: 200, up: 20, rtt: 20 },
    { name: "Fiber", down: 500, up: 500, rtt: 10 },
  ],
  fast: [
    { name: "Gigabit", down: 940, up: 940, rtt: 10 },
    { name: "2.5 Gig", down: 2350, up: 2350, rtt: 5 },
    { name: "Far gigabit", down: 940, up: 940, rtt: 100 },
  ],
  // Every upload's answer takes long to come back.
  far: [
    { name: "Far gigabit", down: 940, up: 940, rtt: 100 },
    { name: "Farther", down: 500, up: 500, rtt: 250 },
  ],
  // The link queues data, so ping under load has a known right answer.
  bloat: [
    { name: "Bloated DSL", down: 20, up: 2, rtt: 40, bloat: 300 },
    { name: "Bloated cable", down: 200, up: 20, rtt: 20, bloat: 100 },
    { name: "Very bloated DSL", down: 10, up: 2, rtt: 40, bloat: 3000 },
    { name: "Unbloated cable", down: 200, up: 20, rtt: 20 },
  ],
  // Stalls are random, so one run proves little: average several.
  rough: [
    { name: "Rough mobile", down: 30, up: 8, rtt: 80, rough: true, repeat: 4 },
    { name: "Rough Wi-Fi", down: 300, up: 100, rtt: 15, rough: true, repeat: 4 },
  ],
  // Through an HTTPS proxy that speaks HTTP/2, like many real sites. Chrome only:
  // it can be told to accept the proxy's test certificate.
  http2: [
    { name: "DSL", down: 10, up: 1, rtt: 40 },
    { name: "Cable", down: 200, up: 20, rtt: 20 },
    { name: "Gigabit", down: 940, up: 940, rtt: 10 },
  ],
};
const BROWSERS = {
  chrome: {
    path: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    args: (dir, url) => ["--headless=new", "--disable-breakpad", ...(setName === "http2" ? ["--ignore-certificate-errors"] : []), `--user-data-dir=${dir}`, "--no-first-run", url],
  },
  firefox: {
    path: process.env.FIREFOX ?? "/Applications/Firefox.app/Contents/MacOS/firefox",
    args: (dir, url) => ["--headless", "--no-remote", "--profile", dir, url],
  },
  simulator: { oneAtATime: true },
};

const [setName = "basic", browserName = "chrome", length = "early"] = process.argv.slice(2);
const links = SETS[setName]?.flatMap((l) => Array.from({ length: l.repeat ?? 1 }, () => ({ ...l })));
const browser = BROWSERS[browserName];
if (!links || !browser || !["early", "full"].includes(length)) throw new Error("Usage: accuracy.mjs [basic|fast|far|bloat|rough|http2] [chrome|firefox|simulator] [full]");
// Each set has its own ports, so different sets can run side by side.
const base = 18000 + Object.keys(SETS).indexOf(setName) * 50 + Object.keys(BROWSERS).indexOf(browserName) * 300;

const children = [];
let tmp = "";
// Otherwise stopping this early would leave browsers and links running.
process.on("exit", () => {
  for (const p of children) p.kill("SIGKILL");
  if (tmp) try { rmSync(tmp, { recursive: true, force: true }); } catch { /* The system clears it one day. */ }
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(1));
const startQuiet = (cmd, args) => {
  const p = spawn(cmd, args, { stdio: "ignore" });
  children.push(p);
  return p;
};
const start = (cmd, args) => {
  const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
  p.log = "";
  p.stderr.on("data", (d) => (p.log += d));
  p.on("error", () => {}); // a program that is missing is told of by who waits for it
  children.push(p);
  return p;
};
/** Resolves with the first match for `re` on the process's stderr. */
const waitFor = (p, re, ms = 10_000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${re}`)), ms);
    const settle = (fn, v) => (clearTimeout(timer), fn(v));
    const check = () => {
      const m = p.log.match(re);
      if (m) settle(resolve, m);
    };
    p.on("error", (e) => settle(reject, e));
    p.on("exit", (code) => settle(reject, new Error(`${p.spawnfile} exited (${code}): ${p.log}`)));
    p.stderr.on("data", check);
    check();
  });

async function iperf(port, reverse) {
  // 8K blocks: the default 128K is too coarse at 1 Mbps and overstates it by ~20%.
  const args = ["-c", "127.0.0.1", "-p", port, "-P", 5, "-l", "8K", "-O", 2, "-t", 8, "-J", ...(reverse ? ["-R"] : [])];
  const { stdout } = await run("iperf3", args.map(String), { maxBuffer: 1 << 26 });
  return JSON.parse(stdout).end.sum_received.bits_per_second / 1e6;
}

async function engine(link, i) {
  const url = `${setName === "http2" ? "https" : "http"}://127.0.0.1:${link.web}/bench?auto${length === "full" ? "" : "&early"}&tag=link${i}`;
  let missing = new Promise(() => {});
  if (browserName === "simulator") await run("xcrun", ["simctl", "openurl", process.env.SIMULATOR ?? "booted", url]);
  else {
    const dir = join(tmp, `profile${i}`);
    await run("mkdir", [dir]);
    // Chrome's updater outlives it and would keep a stderr pipe open.
    const p = startQuiet(browser.path, browser.args(dir, url));
    missing = new Promise((_, no) => p.on("error", no));
  }
  const [, line] = await Promise.race([waitFor(server, new RegExp(`report (.*"tag":"link${i}".*)`), TIMEOUT), missing]);
  const { agent, report } = JSON.parse(line);
  if (report.error) throw new Error(`${link.name}: ${report.error}`);
  return { agent, ...report };
}

tmp = await mkdtemp(join(tmpdir(), "speedtest-"));
let server;
let failed = false;
try {
  await run("go", ["build", "-o", tmp, "./..."], { cwd: "server" });
  server = start(join(tmp, "speedtest"), ["-bench", "-max-tests=0", "-tests-per-hour=0", "-addr", `127.0.0.1:${base}`]);
  await waitFor(server, /listening/);
  let site = base;
  if (setName === "http2") {
    site = base + 1;
    await waitFor(start(join(tmp, "h2proxy"), [`-listen=127.0.0.1:${site}`, `-target=127.0.0.1:${base}`]), /->/);
  }
  // Each link gets its own bandwidth, so they can be measured at the same time.
  const throttle = (l, listen, target) =>
    waitFor(
      start(join(tmp, "throttle"), [
        `-listen=127.0.0.1:${listen}`,
        `-target=127.0.0.1:${target}`,
        `-down=${l.down}`,
        `-up=${l.up}`,
        `-rtt=${l.rtt}ms`,
        `-rough=${!!l.rough}`,
        `-bloat=${l.bloat ?? 0}ms`,
      ]),
      /RTT/,
    );
  await Promise.all(
    links.map(async (l, i) => {
      l.web = base + 10 + i;
      l.iperf = base + 20 + i;
      start("iperf3", ["-s", "-B", "127.0.0.1", "-p", String(base + 30 + i)]);
      await Promise.all([throttle(l, l.web, site), throttle(l, l.iperf, base + 30 + i)]);
    }),
  );

  const reference = await Promise.all(
    links.map(async (l) => ({ down: await iperf(l.iperf, true), up: await iperf(l.iperf, false) })),
  );
  let measured = [];
  if (browser.oneAtATime) for (const [i, l] of links.entries()) measured.push(await engine(l, i));
  else measured = await Promise.all(links.map(engine));

  console.log(`${setName} / ${browserName}: ${measured[0].agent}`);
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const range = (xs) => (xs.length > 1 ? `${Math.min(...xs).toFixed(0)}-${Math.max(...xs).toFixed(0)}` : "");
  const speeds = [];
  const pings = [];
  for (const l of SETS[setName]) {
    const runs = links.flatMap((x, i) => (x.name === l.name ? [{ ref: reference[i], ...measured[i] }] : []));
    for (const [dir, key] of [["down", "download"], ["up", "upload"]]) {
      const ref = runs.map((x) => x.ref[dir]);
      const ours = runs.map((x) => x.result[key]);
      const error = (mean(ours) / mean(ref) - 1) * 100;
      const pass = Math.abs(error) <= LIMIT;
      failed ||= !pass;
      speeds.push({
        link: `${l.name} ${dir}`,
        "limit Mbps": l[dir],
        "iperf3 Mbps": +mean(ref).toFixed(2),
        "engine Mbps": +mean(ours).toFixed(2),
        "error %": +error.toFixed(2),
        pass,
        seconds: +mean(runs.map((x) => x.took[key] / 1000)).toFixed(1),
        "live updates": Math.min(...runs.map((x) => x.live[key].length)),
        ...(l.repeat && { "iperf3 range": range(ref), "engine range": range(ours) }),
      });
    }
    const ping = (key) => +mean(runs.map((x) => x.result[key]?.median ?? NaN)).toFixed(1);
    pings.push({
      link: l.name,
      "added RTT ms": l.rtt,
      "ping ms": ping("ping"),
      "jitter ms": +mean(runs.map((x) => x.result.ping.jitter)).toFixed(1),
      "RTT + queue ms": l.rtt + (l.bloat ?? 0),
      "ping, download": ping("downloadPing"),
      "ping, upload": ping("uploadPing"),
      probes: Math.min(...runs.map((x) => Math.min(x.result.downloadPing?.count ?? 0, x.result.uploadPing?.count ?? 0))),
    });
  }
  if (measured.some((m) => m.result.shared)) console.log("WebSockets didn't work, so transfers shared a connection");
  console.table(speeds);
  console.table(pings);
} catch (e) {
  failed = true;
  console.error(`${setName} / ${browserName} failed: ${e.message}`);
} finally {
  // One that never started never ends either.
  const exits = children.filter((p) => p.pid).map((p) => p.exitCode ?? p.signalCode ?? new Promise((r) => p.once("exit", r)));
  for (const p of children) p.kill();
  await Promise.all(exits);
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exitCode = failed ? 1 : 0;
