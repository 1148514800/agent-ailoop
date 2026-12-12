import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createBackup, restoreBackup } from "../services/backup.ts";

test("live WAL backup encrypts databases and restores data to a vacant isolated directory", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "ailoop backup 测试-"));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(base, "data");
  await mkdir(join(home, "router-memory"), { recursive: true });
  const path = join(home, "router-memory", "router-memory.sqlite");
  const db = new DatabaseSync(path);
  const credential = randomBytes(32).toString("hex");
  const passphrase = "fixture private backup passphrase";
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA user_version=9; CREATE TABLE sessions(id INTEGER PRIMARY KEY, receipt TEXT);");
    db.prepare("INSERT INTO sessions VALUES(1,?)").run(credential);
    await writeFile(join(home,"config.json"), JSON.stringify({ owner: credential }));
    const redacted = join(base, "diagnostic");
    assert.equal((await createBackup(home, redacted)).includesData, false);
    assert.doesNotMatch(await readFile(join(redacted, "manifest.json"), "utf8"), new RegExp(credential));
    const encrypted = join(base, "encrypted");
    const selectedRules = join(base, "custom.json");
    await writeFile(selectedRules, "{}");
    await writeFile(selectedRules + ".router-plans.json", "[]");
    await mkdir(join(home, "worker", "runs", "fixture"), { recursive: true });
    await writeFile(join(home, "worker", "runs", "fixture", "entry.json"), "{}");
    const priorRules = process.env.AGENT_AUTOLOOP_RULES;
    process.env.AGENT_AUTOLOOP_RULES = selectedRules;
    let backup: Awaited<ReturnType<typeof createBackup>>;
    try { backup = await createBackup(home, encrypted, passphrase); }
    finally {
      if (priorRules === undefined) delete process.env.AGENT_AUTOLOOP_RULES;
      else process.env.AGENT_AUTOLOOP_RULES = priorRules;
    }
    assert.ok((await readdir(encrypted)).every(name => /^(manifest\.json|\d+\.bin)$/.test(name)));
    assert.equal(backup.files.find(({ name }) => name.endsWith(".sqlite"))?.schema, 9);
    assert.equal((await readFile(join(encrypted, "0.bin"))).includes(Buffer.from(credential)), false);
    await assert.rejects(restoreBackup(encrypted, join(base,"bad"), "fixture wrong backup passphrase"));
    await assert.rejects(restoreBackup(encrypted, home, passphrase), /不存在/);
    const manifest = join(encrypted, "manifest.json");
    await writeFile(manifest, JSON.stringify({ ...backup, files: backup.files.slice(0, -1) }));
    await assert.rejects(restoreBackup(encrypted, join(base, "truncated"), passphrase), /清单认证/);
    await writeFile(manifest, JSON.stringify(backup));
    db.exec("INSERT INTO sessions VALUES(2,'after backup')");
    const restored = join(base, "restored");
    await restoreBackup(encrypted, restored, passphrase);
    assert.equal(await readFile(join(restored, "custom-rules", "rules.json.router-plans.json"), "utf8"), "[]");
    assert.equal(await readFile(join(restored, "worker", "runs", "fixture", "entry.json"), "utf8"), "{}");
    const copy = new DatabaseSync(join(restored,"router-memory","router-memory.sqlite"), { readOnly: true });
    try {
      assert.equal(copy.prepare("SELECT receipt FROM sessions WHERE id=1").get()?.receipt, credential);
      assert.equal(copy.prepare("SELECT count(*) AS n FROM sessions").get()?.n, 1);
      assert.equal(db.prepare("SELECT count(*) AS n FROM sessions").get()?.n, 2);
    } finally { copy.close(); }
  } finally { db.close(); }
});

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("separate service manager restarts its Watchdog and leaves a foreign listener untouched", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "ailoop service 测试-"));
  const [manager, consolePort, watchdog] = await Promise.all([freePort(), freePort(), freePort()]);
  const env = { ...process.env, AGENT_AUTOLOOP_HOME: home, AUTOLOOP_SERVICE_PORT: String(manager),
    AUTOLOOP_CONSOLE_PORT: String(consolePort), AUTOLOOP_WATCHDOG_PORT: String(watchdog), AUTOLOOP_HUB_URL: "" };
  const program = join(import.meta.dirname, "..", "services", "main.ts");
  async function command(...args: string[]) {
    const child = spawn(process.execPath, [program, ...args], { env, stdio: ["ignore","pipe","pipe"], windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    const [code] = await once(child, "close");
    return { code, out, err };
  }
  const foreign = createServer().listen(consolePort, "127.0.0.1", () => {});
  await once(foreign, "listening");
  foreign.on("connection", (socket) => socket.end("HTTP/1.1 503 Busy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
  t.after(async () => {
    await command("shutdown");
    foreign.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  assert.equal((await command("start","console")).code, 1);
  assert.equal(foreign.listening, true);
  // One signed status read must describe one Hub revision. The next read must fetch fresh facts.
  const calls: string[] = [];
  const probe = (await import("node:http")).createServer((req, res) => {
    calls.push(req.url!);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/healthz" ? { ok: true, commit: "fixture" }
      : { seq: calls.length, runs: [{ state: "claimed" }], agents: [] }));
  }).listen(0, "127.0.0.1");
  await once(probe, "listening");
  try {
    const port = (probe.address() as { port: number }).port;
    await writeFile(join(home, "config.json"), JSON.stringify({ url: "http://127.0.0.1:" + port, owner: "fixture" }));
    for (const seq of [2, 4]) {
      const status = JSON.parse((await command("status")).out);
      assert.equal(calls.length, seq);
      assert.equal(status.hub.sequence, seq);
      assert.equal(status.work.running, 1);
    }
  } finally {
    probe.close();
    probe.closeAllConnections();
    await rm(join(home, "config.json"), { force: true });
  }
  const start = await command("start","watchdog");
  assert.equal(start.code, 0, start.err);
  const view = async () => JSON.parse((await command("status")).out).components.find(({ name }: { name: string }) => name === "watchdog");
  const initial = await view();
  assert.equal(initial.ownership, "managed");
  assert.equal(initial.health, "ready");
  process.kill(initial.pid, "SIGKILL");
  let next = initial;
  for (let i = 0; i < 30; i++) {
    await delay(200);
    next = await view();
    if (next.pid && next.pid !== initial.pid && next.health === "ready") break;
  }
  assert.ok(next.pid && next.pid !== initial.pid);
  assert.equal((await command("stop","watchdog")).code, 0);
  await delay(2500);
  assert.equal((await view()).health, "down");
});


test("manager replacement leaves a surviving previously managed Watchdog alone", async () => {
  const home = await mkdtemp(join(tmpdir(), "ailoop-manager-loss-"));
  const [managerPort, consolePort, watchdogPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const program = join(import.meta.dirname, "..", "services", "main.ts");
  const env = { ...process.env, AGENT_AUTOLOOP_HOME: home, AUTOLOOP_SERVICE_PORT: String(managerPort),
    AUTOLOOP_CONSOLE_PORT: String(consolePort), AUTOLOOP_WATCHDOG_PORT: String(watchdogPort), AUTOLOOP_HUB_URL: "" };
  let manager: ReturnType<typeof spawn> | undefined;
  let watchdog: number | undefined;
  const enter = () => manager = spawn(process.execPath, [program, "run"], { env, stdio: "ignore", windowsHide: true });
  const cli = async (...args: string[]) => {
    const command = spawn(process.execPath, [program, ...args], { env, stdio: ["ignore","pipe","pipe"], windowsHide: true });
    const output = new Promise<string>((resolve) => {
      let data = "";
      command.stdout.on("data", chunk => { data += chunk; });
      command.stdout.on("end", () => resolve(data));
    });
    const [code] = await once(command, "close");
    const data = await output;
    return { code, output: JSON.parse(data.slice(data.lastIndexOf("\n{") + 1) || "null") };
  };
  const view = async () => {
    for (let attempt = 0; attempt < 30; attempt++) {
      const { output } = await cli("status");
      if (output.components) return output;
      await delay(100);
    }
    assert.fail("manager status unavailable");
  };
  const stop = async (child: ReturnType<typeof spawn> | undefined) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child,"exit");
    child.kill("SIGKILL");
    await exited;
  };
  try {
    enter();
    await view();
    assert.equal((await cli("start","watchdog")).code, 0);
    watchdog = (await view()).components.find((item: { name: string }) => item.name === "watchdog").pid;
    assert.ok(watchdog);
    await stop(manager);
    const observed = await fetch("http://127.0.0.1:" + watchdogPort + "/status");
    assert.equal(observed.status, 401);
    enter();
    const recovered = (await view()).components.find((item: { name: string }) => item.name === "watchdog");
    assert.equal(recovered.ownership, "external");
    assert.equal(recovered.previousInstance, true);
    assert.equal((await cli("stop","watchdog")).code, 0);
    assert.equal((await fetch("http://127.0.0.1:" + watchdogPort + "/status")).status, 401);
  } finally {
    await stop(manager);
    if (watchdog) {
      // The first manager reported this PID for the isolated fixture while it owned the live child.
      try { process.kill(watchdog, "SIGTERM"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      for (let attempt = 0; attempt < 30; attempt++) {
        if (!await fetch("http://127.0.0.1:" + watchdogPort + "/status").catch(() => null)) break;
        await delay(100);
      }
    }
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
