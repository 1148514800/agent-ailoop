// A queued Run must not be claimed after maintenance starts, even by another worker or after a Hub restart.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { mkdir } from "node:fs/promises";
import { test } from "node:test";

test("Hub drains active work and retains queued work across process death", async () => {
  const home = await mkdtemp(join(tmpdir(), "ailoop-maintenance-"));
  const env = { ...process.env, AGENT_AUTOLOOP_HOME: home, AGENT_AUTOLOOP_RULES: join(home, "rules.json") };
  const temporary = createServer().listen(0, "127.0.0.1");
  await once(temporary, "listening");
  const port = (temporary.address() as { port: number }).port;
  await new Promise<void>((resolve) => temporary.close(() => resolve()));
  const node = (args: string[]) => spawn(process.execPath, args, { env, stdio: "ignore" });
  let server: ReturnType<typeof node> | undefined;
  async function kill(signal: NodeJS.Signals) {
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, "exit");
    server.kill(signal);
    await exited;
  }
  const url = "http://127.0.0.1:" + port;
  async function start() {
    server = node(["--input-type=module", "-e", `import {serve} from "./agent-autoloop/host/http.ts";serve(${port});`]);
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await fetch(url + "/healthz").catch(() => null))?.ok) return;
      await delay(50);
    }
    assert.fail("Hub failed to start");
  }
  try {
    const init = node(["scripts/hub.ts", "init", "--no-service", "--command", "node --version", "--port", String(port)]);
    assert.equal((await once(init, "exit"))[0], 0);
    const path = join(home, "rules.json");
    const rules = JSON.parse(await readFile(path, "utf8"));
    rules.channels = {};
    const agent = Object.keys(rules.agents)[0];
    rules.rules = [{ name: "fixture", to: agent, when: { source: "local", types: ["fixture"] }, cwd: home, prompt: "fixture", parallel: 2 }];
    const config = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    rules.rules[0].when.source = config.source.name;
    await writeFile(path, JSON.stringify(rules));
    await start();
    const request = (path: string, key: string, body?: object) => fetch(url + path, {
      method: body ? "POST" : "GET", headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const emit = (id: string) => request("/v1/events", config.source.key, { id, type: "fixture", subject: id, summary: "fixture" });
    const work = async (claim: string) => (await (await request("/v1/work?wait=0&claim=" + claim, config.worker.key)).json()).job;
    const gate = (phase: string, token?: string) => request("/v1/maintenance", config.owner, { phase, ...(token && { token }) });
    assert.equal((await emit("first")).status, 200);
    assert.equal((await emit("queued")).status, 200);
    const active = await work("first");
    assert.ok(active);
    assert.equal((await request("/v1/maintenance", config.worker.key, { phase: "draining" })).status, 401);
    const drain = await gate("draining");
    assert.equal(drain.status, 200);
    const { token } = await drain.json();
    assert.equal((await (await gate("draining")).json()).token, token);
    assert.equal(await work("racing"), null);
    assert.equal((await gate("frozen", token)).status, 409);
    assert.equal((await emit("during-maintenance")).status, 409);
    assert.equal((await request("/v1/runs/" + active.run + "/result", active.token, { outcome: "done", summary: "returned" })).status, 200);
    assert.equal((await gate("frozen", token)).status, 200);
    await kill("SIGKILL");
    await start();
    assert.equal(await work("after-restart"), null);
    assert.equal((await gate("normal", "wrong-token")).status, 409);
    assert.equal((await gate("normal", token)).status, 200);
    const resumed = await work("resumed");
    assert.ok(resumed);
    assert.equal((await request("/v1/runs/" + resumed.run + "/result", resumed.token,
      { outcome: "done", summary: "resumed" })).status, 200);
    const frozen = await (await gate("draining")).json();
    assert.equal((await gate("frozen", frozen.token)).status, 200);
    const consoleHome = join(home, "router-memory");
    await mkdir(consoleHome);
    const consoleDb = new DatabaseSync(join(consoleHome, "router-memory.sqlite"));
    consoleDb.exec("PRAGMA user_version=9");
    consoleDb.close();
    process.env.AGENT_AUTOLOOP_HOME = home;
    const { captureContinuity, verifyContinuity } = await import("../services/maintenance.ts");
    const snapshot = async () => ({
      hub: config, state: await (await request("/v1/state", config.owner)).json(),
    });
    const prior = await captureContinuity(await snapshot());
    await verifyContinuity(await snapshot(), prior);
    const hubDb = new DatabaseSync(join(home, "hub.db"));
    try {
      const entry = hubDb.prepare("SELECT fact FROM facts WHERE seq=1").get()!;
      const changed = JSON.stringify({ ...JSON.parse(String(entry.fact)), type: "different-history" });
      hubDb.prepare("UPDATE facts SET fact=? WHERE seq=1").run(changed);
      await assert.rejects(verifyContinuity(await snapshot(), prior), /事实锚点/);
      hubDb.prepare("UPDATE facts SET fact=? WHERE seq=1").run(entry.fact);
      hubDb.prepare("DELETE FROM facts WHERE seq=?").run(prior.sequence);
      await assert.rejects(verifyContinuity(await snapshot(), prior), /事实/);
    } finally { hubDb.close(); }
  } finally {
    await kill("SIGTERM");
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
