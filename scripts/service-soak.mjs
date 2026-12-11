import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fixture } from "./fixture.mjs";

const seconds = Number(process.argv[2] ?? "45");
if (!Number.isSafeInteger(seconds) || seconds < 15 || seconds > 7 * 86400) throw Error("Run length must be between 15 and 604800 seconds.");
const home = await mkdtemp(join(tmpdir(), "ailoop-soak-"));
const root = join(import.meta.dirname, "..");
let hub, env;
const exec = promisify(execFile);
const sleep = (ms) => delay(ms);
async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function command(...args) {
  const child = spawn(process.execPath, ["services/main.ts", ...args], { cwd: root, env, stdio: ["ignore","pipe","pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "close");
  if (code !== 0) throw Error("isolated services: " + stderr.trim());
  return stdout;
}
async function size(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return (await Promise.all(entries.map((entry) => entry.isDirectory() ? size(join(path, entry.name)) :
    entry.isFile() ? stat(join(path, entry.name)).then(({ size }) => size).catch(() => 0) : 0))).reduce((a,b) => a+b,0);
}
try {
  hub = await fixture(home);
  const ports = await Promise.all([freePort(), freePort(), freePort()]);
  env = { ...process.env, AGENT_AUTOLOOP_HOME: home, AUTOLOOP_SERVICE_PORT: String(ports[0]), AUTOLOOP_CONSOLE_PORT: String(ports[1]),
    AUTOLOOP_WATCHDOG_PORT: String(ports[2]), AUTOLOOP_ROUTER_ENABLED: "false", AUTOLOOP_HUB_URL: "", AUTOLOOP_EVENT_ROUTES: "" };
  await command("start", "watchdog");
  await command("start", "console");
  const [{ key }, { url }] = await Promise.all([
    import("../watchdog/settings.ts").then(({ readToken }) => ({ key: readToken(home) })),
    Promise.resolve({ url: "http://127.0.0.1:" + ports[2] }),
  ]);
  const headers = { authorization: "Bearer " + key, "content-type": "application/json" };
  const snapshot = () => fetch(url + "/status", { headers }).then((response) => response.json());
  const current = await snapshot();
  await fetch(url + "/settings", { headers, method: "POST", body: JSON.stringify({ ...current.settings, interval: 1000, failures: 1, recovery: 1 }) });
  const start = Date.now();
  const samples = [];
  let faults = 0;
  let restarts = 0;
  let confirmedReconnects = 0;
  let seenDisconnection = false;
  const created = [];
  let duplicates = 0;
  const { source } = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
  const ingest = (id) => fetch(hub.url + "/v1/events", { method: "POST", headers: {
    authorization: "Bearer " + source.key, "content-type": "application/json",
  }, body: JSON.stringify({ id, type: "soak.unhandled", subject: id, summary: "isolated" }) }).then((response) => response.json());
  while (Date.now() - start < seconds * 1000) {
    const i = samples.length;
    if (i && i % 8 === 2) { hub.disconnect(); seenDisconnection = true; faults++; }
    if (i && i % 12 === 3) { await command("restart","console"); restarts++; }
    if (i && i % 16 === 4) { await command("restart","watchdog"); restarts++; }
    if (i % 6 === 0) {
      const first = await ingest("soak-" + i);
      const repeated = await ingest("soak-" + i);
      assert.ok(Number.isSafeInteger(first.event) && first.event === repeated.event);
      duplicates++;
      created.push(first.event);
    }
    const page = await snapshot();
    if (seenDisconnection && page.health["hub-stream"]?.state === "healthy") { confirmedReconnects++; seenDisconnection = false; }
    const status = JSON.parse(await command("status"));
    const processes = {};
    if (process.platform !== "win32") for (const component of status.components) if (component.pid) {
      const { stdout } = await exec("ps", ["-p", String(component.pid), "-o", "%cpu=,rss="]).catch(() => ({ stdout: "" }));
      const [cpu, rssKiB] = stdout.trim().split(/\s+/).map(Number);
      if (Number.isFinite(rssKiB)) processes[component.name] = { cpu, rssKiB };
    }
    const queues = page.supervision?.queues?.reduce((sum, queue) => sum + queue.size, 0) ?? null;
    samples.push({ elapsed: Date.now() - start, processes, queues,
      open: page.incidents.filter(({ state }) => state !== "resolved").length,
      resolved: page.incidents.filter(({ state }) => state === "resolved").length,
      databaseBytes: await size(join(home, "watchdog")), logBytes: await size(join(home,"service-manager","logs")) });
    await sleep(2000);
  }
  const state = await hub.state();
  const dispatched = state.runs.filter(({ events }) => events.some(({ type }) => type === "soak.unhandled")).length;
  assert.equal(dispatched, 0);
  const result = { elapsedMs: Date.now() - start, samples: samples.length, faults, restarts, confirmedReconnects,
    injectedEvents: created.length, duplicateEvents: duplicates, dispatchedFromTestEvents: dispatched, routerModelConfigured: false,
    maxRssKiB: Math.max(0, ...samples.flatMap(({ processes }) => Object.values(processes).map(({ rssKiB }) => rssKiB))),
    maxCpuSample: Math.max(0, ...samples.flatMap(({ processes }) => Object.values(processes).map(({ cpu }) => cpu))),
    first: samples[0], last: samples.at(-1) };
  console.log(JSON.stringify(result,null,2));
} finally {
  if (env) await command("shutdown").catch(() => {});
  await hub?.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
