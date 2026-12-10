import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { fixture } from "./fixture.mjs";
import { readToken } from "../watchdog/settings.ts";

const home = await mkdtemp(join(tmpdir(), "ailoop-watchdog-browser-"));
const children = new Set();
const root = join(import.meta.dirname, "..");
let hub, browser;
async function port() {
  const net = createServer().listen(0, "127.0.0.1");
  await once(net, "listening");
  const value = net.address().port;
  await new Promise((resolve) => net.close(resolve));
  return value;
}
async function start(script, env, ready) {
  const child = spawn(process.execPath, [script], { cwd: root, env, stdio: ["ignore","pipe","inherit"] });
  children.add(child);
  child.once("exit", () => children.delete(child));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(script + " startup timeout")), 12000);
    child.once("exit", (code) => { clearTimeout(timer); reject(Error(script + " exited " + code)); });
    child.stdout.on("data", (data) => {
      if (String(data).includes(ready)) { clearTimeout(timer); resolve(); }
    });
  });
  return child;
}
async function stop(child, signal = "SIGTERM") {
  if (!children.has(child)) return;
  const closed = once(child, "exit");
  child.kill(signal);
  await closed;
}
try {
  hub = await fixture(home);
  const consolePort = await port();
  const guardPort = await port();
  const base = "http://127.0.0.1:" + consolePort;
  const supervisor = "http://127.0.0.1:" + guardPort;
  const env = { ...process.env, AGENT_AUTOLOOP_HOME: home, AUTOLOOP_CONSOLE_PORT: String(consolePort),
    AUTOLOOP_WATCHDOG_PORT: String(guardPort), AUTOLOOP_HUB_URL: "", AUTOLOOP_EVENT_ROUTES: "",
    AUTOLOOP_ROUTER_ENABLED: "false", AUTOLOOP_WATCHDOG_ALLOW_PAUSE: "0" };
  const startConsole = () => start("server/main.ts", env, "本地控制台");
  const startGuard = () => start("watchdog/main.ts", env, "Watchdog 已启动");
  let console = await startConsole();
  let guard = await startGuard();
  const headers = { authorization: "Bearer " + readToken(home), "content-type": "application/json" };
  const get = async () => (await fetch(supervisor + "/status", { headers })).json();
  const initial = await get();
  assert.equal((await fetch(supervisor + "/settings", { method: "POST", headers,
    body: JSON.stringify({ ...initial.settings, interval: 1000, failures: 1, recovery: 1 }) })).status, 200);
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem("autoloop-guide-dismissed", "true"));
  await page.goto(base + "/#router?global=watchdog");
  const dashboard = page.getByRole("region", { name: "系统监督" });
  await dashboard.getByText("HTTP 与 SQLite 可用。", { exact: false }).waitFor();
  await dashboard.getByText("流已核对至当前快照，允许空闲。", { exact: false }).waitFor();
  await stop(console);
  async function until(predicate) {
    for (let i = 0; i < 80; i++) {
      const snapshot = await get();
      if (predicate(snapshot)) return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw Error("expected Watchdog state was not observed");
  }
  const down = await until((data) => data.health.console?.state === "unreachable" && data.health.hub?.state === "healthy");
  assert.equal(down.health["console-facts"].state, "unknown");
  assert.ok(down.workers.length > 0);
  const original = down.incidents.find((entry) => entry.kind === "console-unavailable");
  assert.ok(original);
  await stop(guard, "SIGKILL");
  guard = await startGuard();
  await until((data) => data.incidents.some(({ id }) => id === original.id));
  console = await startConsole();
  await until((data) => data.incidents.some(({ id, state }) => id === original.id && state === "resolved"));
  await page.reload();
  await dashboard.getByText("控制台不可用 · 警告 · 已解决", { exact: true }).waitFor();
  await dashboard.getByText("控制台不可用 · 警告 · 已解决", { exact: true }).click();
  await dashboard.getByText("Console 当前不可访问。", { exact: true }).waitFor();
  process.stdout.write("PASS: browser, real Console/Hub, isolated Console stop/restart and Watchdog SIGKILL persistence\n");
} finally {
  await browser?.close();
  for (const child of children) await stop(child);
  await hub?.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
