import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fixture } from "./fixture.mjs";
import { createWatchdog } from "../watchdog/service.ts";
import { readToken } from "../watchdog/settings.ts";

const home = await mkdtemp(join(tmpdir(), "ailoop-worker-runtime-"));
const root = join(import.meta.dirname, "..");
let hub, worker, guard;
const children = new Set();
const fixtureFile = join(home, "worker-marker");
function start() {
  const child = spawn(process.execPath, [join(root, "services", "worker.ts")], { cwd: root,
    env: { ...process.env, AGENT_AUTOLOOP_HOME: home, AUTOLOOP_HUB_URL: "" }, stdio: "ignore", windowsHide: true });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}
async function kill(child, signal = "SIGTERM") {
  if (!child || !children.has(child)) return;
  const done = once(child, "exit");
  child.kill(signal);
  await done;
}
async function until(fn, duration = 10000) {
  const end = Date.now() + duration;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(250);
  }
  throw Error("测试运行未达到预期状态。");
}
try {
  hub = await fixture(home);
  const runtime = await import("../agent-autoloop/host/runtime.ts");
  const key = runtime.addKey("worker", "runtime-worker");
  const configPath = join(home, "config.json");
  const config = JSON.parse(await readFile(configPath,"utf8"));
  await writeFile(configPath, JSON.stringify({ ...config, worker: { name: "runtime-worker", key, capacity: 1 } }));
  const rulePath = join(home, "rules.json");
  const rules = JSON.parse(await readFile(rulePath,"utf8"));
  const script = join(home, "runtime-agent.cjs");
  await writeFile(script, 'require("node:fs").appendFileSync(' + JSON.stringify(fixtureFile) + ',String(process.pid)+"\\n"); setInterval(() => {}, 200);\n');
  rules.agents["runtime-agent"] = { name: "Runtime test", worker: "runtime-worker", use: "command", command: [process.execPath, script], timeout: 1 };
  rules.rules.push({ name: "runtime-test", to: "runtime-agent", when: { source: "local", types: ["runtime.test"] },
    cwd: home, prompt: "Isolated lifecycle test.", parallel: 1 });
  await writeFile(rulePath, JSON.stringify(rules));
  assert.equal(runtime.reloadRules().problem, undefined);
  guard = createWatchdog({ home, consolePort: 1, allowPause: false });
  guard.server.listen(0,"127.0.0.1");
  await once(guard.server,"listening");
  guard.start();
  const address = "http://127.0.0.1:" + guard.server.address().port;
  const headers = { authorization: "Bearer " + readToken(home), "content-type": "application/json" };
  const snapshot = () => fetch(address + "/status", { headers }).then((response) => response.json());
  const initial = await snapshot();
  await fetch(address + "/settings", { method: "POST", headers, body: JSON.stringify({ ...initial.settings, interval: 1000, failures: 1, recovery: 1, heartbeat: 60000 }) });
  await hub.emit("runtime.test", "one", "fixture");
  worker = start();
  const first = await until(async () => Number((await readFile(fixtureFile,"utf8").catch(() => "")).trim()));
  const run = await until(async () => (await hub.state()).runs.find(({ rule, state }) => rule === "runtime-test" && state === "claimed"));
  await kill(worker, "SIGKILL");
  const originalAlive = () => { try { process.kill(first, 0); return true; } catch { return false; } };
  assert.ok(originalAlive(), "isolated Agent must outlive the worker long enough for recovery");
  const claimed = (await hub.state()).runs.find(({ id }) => id === run.id);
  assert.equal(claimed.state, "claimed");
  const phase = await until(async () => {
    const data = await snapshot();
    return data.workers.find(({ id, state }) => id === "runtime-worker" && state === "stale");
  }, 75000);
  assert.ok(phase.runs.includes(run.id));
  worker = start();
  const finished = await until(async () => {
    const current = (await hub.state()).runs.find(({ id }) => id === run.id);
    return current.error?.includes("超过 1 分钟") && current;
  }, 30000);
  assert.ok(finished);
  const deadline = await until(async () => {
    const data = await snapshot();
    return data.incidents.find(({ kind, run: observed }) => kind === "worker-timeout-reported" && observed === run.id);
  });
  assert.equal(deadline.threshold, 60000);
  await until(() => !originalAlive());
  assert.deepEqual((await readFile(fixtureFile,"utf8")).trim().split("\n"), [String(first)]);
  console.log("PASS: actual Worker SIGKILL, isolated child stayed alive, real stale heartbeat, Watchdog deadline evidence, original ledger recovery, one-minute timeout and no second launch");
} finally {
  for (const child of [...children]) await kill(child, "SIGKILL");
  const ids = (await readFile(fixtureFile,"utf8").catch(() => "")).trim().split("\n").map(Number).filter((id) => id > 1);
  for (const id of ids) {
    // A failed assertion can leave the deliberately detached isolated command alive.
    const { execFileSync } = await import("node:child_process");
    try {
      const command = execFileSync("ps", ["-ww","-p",String(id),"-o","command="], { encoding: "utf8" });
      if (command.includes(join(home,"runtime-agent.cjs"))) process.kill(id, "SIGTERM");
    } catch {}
  }
  await guard?.close();
  await hub?.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
