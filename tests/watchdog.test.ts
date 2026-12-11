import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import type { ConsoleSupervision, Finding } from "../shared/watchdog.ts";
import type { State } from "../shared/types.ts";
import { defaults, readToken } from "../watchdog/settings.ts";
import { openIncidents } from "../watchdog/store.ts";
import { inspectConsole, inspectHub } from "../watchdog/monitor.ts";
import { createWatchdog } from "../watchdog/service.ts";
import { openRouterMemory } from "../server/router-memory-store.ts";

const config = { ...defaults, interval: 1000, failures: 1, recovery: 1 };
const healthFinding: Finding = { component: "console", kind: "console-unavailable", reference: "console",
  severity: "warning", threshold: 2, evidence: "连接中断" };

test("incident cycles are durable and do not resolve during a loss of evidence", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ailoop-incident-"));
  const dbPath = join(dir, "incidents.sqlite");
  let db = openIncidents(dbPath);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const scope = new Set(["console"]);
  assert.equal(db.observe([healthFinding], scope, 100, defaults).length, 0);
  const [open] = db.observe([healthFinding], scope, 200, defaults);
  assert.equal(open.count, 2);
  assert.equal(db.acknowledge(open.id, false, 300, 1000), true);
  assert.equal(db.reserve("pause:1", open.id, 400, 1000, "暂停", "测试授权"), true);
  db.close();
  db = openIncidents(dbPath);
  assert.equal(db.reserve("pause:1", open.id, 1700, 1000, "暂停", "测试授权"), false);
  db.observe([], new Set(), 1800, defaults);
  assert.equal(db.item(open.id)?.state, "acknowledged");
  db.observe([], scope, 1900, defaults);
  db.observe([], scope, 2000, defaults);
  assert.equal(db.item(open.id)?.state, "resolved");
  db.observe([healthFinding], scope, 2100, defaults);
  const [recur] = db.observe([healthFinding], scope, 2200, defaults);
  assert.notEqual(recur.id, open.id);
  assert.equal(db.page(new URLSearchParams({ state: "resolved" })).incidents[0].id, open.id);
});

test("a responsive Worker with a long running task is not a failure; aged heartbeat is linked to Run", () => {
  const now = Date.now();
  const state = { runs: [{ id: 42, state: "claimed", agent: "a", claimedAt: new Date(now - 120000).toISOString(), events: [] }],
    agents: [{ id: "a", worker: "w", use: "codex", seenAt: new Date(now - 1000).toISOString() }],
    cards: [{ id: 1, kind: "ask", state: "open", createdAt: new Date(now - 3600000).toISOString() }], totals: { running: 1 } } as unknown as State;
  const issues: Finding[] = [];
  assert.equal(inspectHub(state, "fixture", now, defaults, issues).workers[0].state, "busy");
  assert.deepEqual(issues.map(({ kind }) => kind), ["approval-wait"]);
  state.agents[0].seenAt = new Date(now - 600000).toISOString();
  issues.length = 0;
  assert.equal(inspectHub(state, "fixture", now, defaults, issues).workers[0].state, "stale");
  assert.equal(issues.find(({ kind }) => kind === "heartbeat")?.run, 42);
});

test("Console supervision reads indexed live queues across 1,000 historical tasks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ailoop-supervision-"));
  const db = openRouterMemory(dir);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const session = db.create("fixture", "scope", "identity");
  for (let i = 0; i < 1000; i++) {
    const id = "historical-" + i;
    const { entry } = db.begin(session.id, id, id, "fixture", true);
    db.decide(id, entry.lease, "ready", null, "{}", "fixture-hub");
    db.complete(id, i + 1, i + 1, null);
  }
  const wall = performance.now();
  const cpu = process.cpuUsage();
  const memory = process.memoryUsage.rss();
  for (let i = 0; i < 30; i++) assert.equal(db.supervision().queues.find(({ name }) => name === "task-control")?.size, 0);
  const used = process.cpuUsage(cpu);
  t.diagnostic("30 observations in " + (performance.now() - wall).toFixed(1) + " ms, CPU " +
    ((used.user + used.system)/1000).toFixed(1) + " ms, RSS delta " + (process.memoryUsage.rss() - memory) + " bytes");
});

test("local supervision tracks SSE recovery and identity changes and protects pause with distinct authorization", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ailoop-supervisor-"));
  let hubIdentity = "fixture-hub";
  let sequence = 1;
  let paused = false;
  let consoleOnline = true;
  let postCount = 0;
  let receiptCount = 0;
  let receiptPending = true;
  const pending = { id: "31adc6cf-083f-435f-a32f-508ebc64ac20", key: "fixture-original-operation", state: "unknown",
    retries: 0, project: "fixture", run: 8, task: null, session: null };
  let streamOpens = 0;
  const connections = new Set<import("node:http").ServerResponse>();
  const hub = createServer((req, res) => {
    if (req.url === "/healthz") return void res.end(JSON.stringify({ ok: true }));
    if (req.url === "/v1/state") return void res.end(JSON.stringify({ seq: sequence, hubIdentity, runs: [], cards: [], agents: [], totals: { queued: 0, running: 0, unknown: 0 } }));
    if (req.url?.startsWith("/v1/stream")) {
      streamOpens++;
      connections.add(res);
      res.once("close", () => connections.delete(res));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const id = sequence;
      if (!id) return void res.write(": idle\n\n");
      return void res.write("id: " + id + "\nevent: fact\ndata: " + JSON.stringify({ seq: id, at: 1, type: "test", changes: [] }) + "\n\n");
    }
    res.writeHead(404).end();
  });
  const fakeConsole = createServer(async (req, res) => {
    if (!consoleOnline) return void res.writeHead(503).end();
    if (req.url?.endsWith("/receipt")) {
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      const request = JSON.parse(Buffer.concat(parts).toString());
      assert.equal(request.id, pending.id);
      receiptCount++;
      receiptPending = false;
      return void res.end(JSON.stringify({ state: "accepted" }));
    }
    if (req.url?.endsWith("/pause")) {
      postCount++;
      paused = true;
      req.resume();
      await once(req, "end");
      return void res.destroy();
    }
    res.end(JSON.stringify({ at: Date.now(), database: true, router: "configured", coordinator: Date.now(), proactive: Date.now(),
      facts: { active: true, identity: "fixture", sequence }, master: { enabled: paused ? 0 : 1, generation: paused ? 2 : 1, parallel: 2 },
      queues: [], operations: receiptPending ? [pending] : [], conflicts: [], policies: [], complete: true,
      active: [{ id: "fixture-action", project: "fixture", state: "ready", version: "fixture-proof", violations: ["unsafe-access"] }] }));
  });
  const start = async (server: typeof hub) => {
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    return (server.address() as AddressInfo).port;
  };
  const [hubPort, consolePort] = await Promise.all([start(hub), start(fakeConsole)]);
  const service = createWatchdog({ home: dir, consolePort, allowPause: true,
    load: async () => ({ localService: true, url: "http://127.0.0.1:" + hubPort, owner: "fixture-secret-token", secrets: [] }) });
  assert.throws(() => createWatchdog({ home: dir, consolePort, allowPause: false }), /已有运行/);
  const port = await start(service.server);
  service.start();
  t.after(async () => {
    await service.close();
    for (const current of [fakeConsole, hub]) { current.close(); current.closeAllConnections(); }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const origin = "http://127.0.0.1:" + port;
  const headers = { authorization: "Bearer " + readToken(dir), "content-type": "application/json" };
  assert.equal((await fetch(origin + "/status")).status, 401);
  assert.equal((await fetch(origin + "/status", { headers: { ...headers, origin } })).status, 403);
  const get = async () => (await fetch(origin + "/status", { headers })).json();
  const until = async (predicate: (data: Awaited<ReturnType<typeof get>>) => boolean) => {
    for (let i = 0; i < 120; i++) {
      const data = await get();
      if (predicate(data)) return data;
      await delay(100);
    }
    assert.fail("expected supervision state did not appear");
  };
  assert.equal((await fetch(origin + "/settings", { headers, method: "POST", body: JSON.stringify({ ...config, unknown: 1000 }) })).status, 200);
  const healthy = await until((data) => data.health["hub-stream"]?.state === "healthy");
  const identity = healthy.identities.hub;
  assert.equal(postCount, 0);
  await until((data) => data.incidents.some((row: { kind: string; operation: string; state: string }) =>
    row.kind === "unknown-receipt" && row.operation === pending.key && row.state === "resolved"));
  assert.equal(receiptCount, 1);
  assert.doesNotMatch(JSON.stringify(healthy), /fixture-secret-token/);
  consoleOnline = false;
  await until((data) => data.health.console?.state === "unreachable" && data.health.hub.state === "healthy");
  consoleOnline = true;
  hubIdentity = "second-instance";
  sequence = 1;
  for (const open of connections) open.end();
  await until((data) => data.identities.hub !== identity && data.health["hub-stream"].state === "healthy");
  assert.ok(streamOpens >= 2);
  await fetch(origin + "/settings", { headers, method: "POST", body: JSON.stringify({ ...config, mode: "intervene", cooldown: 1000 }) });
  await until((data) => data.supervision?.master.enabled === 0);
  assert.equal(postCount, 1);
  await delay(1500);
  assert.equal(postCount, 1);
  assert.equal(receiptCount, 1);
});

test("Console rechecks revocation and master generation before accepting a pause", async (t) => {
  const { mkdir } = await import("node:fs/promises");
  const { createRouterMemory } = await import("../server/router-memory.ts");
  const dir = await mkdtemp(join(tmpdir(), "ailoop-pause-grant-"));
  await mkdir(join(dir,"watchdog"));
  const incidents = openIncidents(join(dir,"watchdog","incidents.sqlite"));
  const memory = createRouterMemory({
    home: dir, loadHub: async () => { throw Error("fixture"); }, config: async () => { throw Error("fixture"); },
    router: {} as Parameters<typeof createRouterMemory>[0]["router"], modelKeys: async () => [],
  });
  const saved = process.env.AUTOLOOP_WATCHDOG_ALLOW_PAUSE;
  t.after(async () => {
    if (saved === undefined) delete process.env.AUTOLOOP_WATCHDOG_ALLOW_PAUSE;
    else process.env.AUTOLOOP_WATCHDOG_ALLOW_PAUSE = saved;
    incidents.close();
    await memory.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const original = await memory.route("POST", new URL("http://localhost/api/router/conversations/proactive/settings"),
    { enabled: true, parallel: 2 }, AbortSignal.timeout(5000));
  assert.ok(original);
  const now = Date.now();
  const [incident] = incidents.observe([{ ...healthFinding, component: "budget", kind: "unsafe-access" }], new Set(["budget"]), now, config);
  const generation = memory.supervision().master.generation;
  const operation = "pause:" + generation;
  assert.equal(incidents.reserve(operation, incident.id, now, 1000, "fixture", "fixture"), true);
  incidents.configure({ ...config, mode: "intervene" });
  process.env.AUTOLOOP_WATCHDOG_ALLOW_PAUSE = "1";
  incidents.configure({ ...config, mode: "notify" });
  const evidence = { incident: incident.id, kind: "unsafe-access", reference: "missing",
    observed: now, generation, version: "stale-proof", hub: { config: "fixture", sequence: 1, fingerprint: "fixture" } };
  assert.equal(memory.pauseForSupervision(evidence), "changed");
  assert.equal(memory.supervision().master.enabled, 1);
});


test("supervision distinguishes budget overrun, stalled queues and recursive dispatch evidence", () => {
  const sample: ConsoleSupervision = {
    at: 0, database: true, router: "configured", coordinator: 0, proactive: 0, complete: true,
    facts: { active: true, identity: "fixture", sequence: 0 }, queues: [{ name: "coordination", size: 1, marker: "same" }],
    operations: [], conflicts: [], master: { enabled: 1, parallel: 1, generation: 1 },
    policies: [{ id: "policy", project: "game", model: 2, modelLimit: 1, tasks: 1, taskLimit: 1, unknownModels: 0, unknownTasks: 0 }],
    active: [{ id: "recursive", run: 27, project: "game", state: "ready", violations: ["proactive-recursion","repeated-classification"] }],
  };
  const queues = new Map();
  const first: Finding[] = [];
  const next: Finding[] = [];
  inspectConsole(sample, null, defaults, first, queues, 0);
  assert.deepEqual(first.map(({ kind }) => kind), ["budget-exceeded","proactive-recursion","repeated-classification"]);
  inspectConsole(sample, null, defaults, next, queues, defaults.waiting + 1);
  assert.equal(next.find(({ kind }) => kind === "backlog")?.threshold, defaults.waiting);
});

test("pause grant is bound to fresh evidence and rejected when the anomaly is repaired during verification", async (t) => {
  const { mkdir } = await import("node:fs/promises");
  const { matchPauseEvidence, withPauseGrant } = await import("../server/watchdog.ts");
  const { duplicateDeliveries, rotateRunIds } = await import("../watchdog/monitor.ts");
  const dir = await mkdtemp(join(tmpdir(), "ailoop-pause-race-"));
  await mkdir(join(dir, "watchdog"));
  const db = openIncidents(join(dir, "watchdog", "incidents.sqlite"));
  const previous = process.env.AUTOLOOP_WATCHDOG_ALLOW_PAUSE;
  process.env.AUTOLOOP_WATCHDOG_ALLOW_PAUSE = "1";
  t.after(async () => {
    if (previous === undefined) delete process.env.AUTOLOOP_WATCHDOG_ALLOW_PAUSE;
    else process.env.AUTOLOOP_WATCHDOG_ALLOW_PAUSE = previous;
    db.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const now = Date.now();
  db.configure({ ...config, mode: "intervene" });
  const [incident] = db.observe([{ ...healthFinding, kind: "unsafe-access", reference: "target", component: "budget" }], new Set(["budget"]), now, config);
  const evidence = { incident: incident.id, kind: incident.kind, reference: incident.reference, observed: now, generation: 3,
    version: "anomaly-before-repair", hub: { config: "hub", sequence: 9, fingerprint: "anchor" } };
  assert.equal(db.reserve("pause:3", incident.id, now, 1000, "fixture", "fixture", evidence), true);
  const live = { master: { enabled: 1, parallel: 2, generation: 3 },
    active: [{ id: "target", project: "test", run: 1, state: "ready", version: evidence.version, violations: ["unsafe-access"] }] };
  const attempt = () => withPauseGrant(dir, "pause:3", evidence, () => matchPauseEvidence(evidence, live) ? "paused" : "changed");
  assert.equal(attempt(), "paused");
  assert.equal(withPauseGrant(dir, "pause:3", evidence, () => {
    assert.throws(() => db.configure({ ...config, mode: "notify" }), /database is locked/);
    return "paused";
  }), "paused");
  await Promise.resolve().then(() => { live.active[0].violations = []; live.active[0].version = "repaired"; });
  assert.equal(attempt(), "changed");
  assert.equal(withPauseGrant(dir, "pause:3", { ...evidence, hub: { ...evidence.hub, config: "other" } }, () => "paused"), "declined");
  db.configure({ ...config, mode: "notify" });
  assert.equal(attempt(), "declined");
  assert.equal(db.reserve("pause:3", incident.id, now + 2000, 1000, "fixture", "fixture", evidence), false);
  assert.deepEqual(rotateRunIds([1,2,3,4,5,6], 3), [4,5,6]);
  assert.deepEqual(rotateRunIds([1,2,3,4,5,6], 5), [6,1,2]);
  const runs = [{ id: 1, rule: "main", state: "claimed" }, { id: 2, rule: "notify", state: "claimed" },
    { id: 3, rule: "main", state: "claimed" }] as State["runs"];
  assert.deepEqual(duplicateDeliveries(runs, [{ event: "27", runs: [1,2] }]), []);
  assert.deepEqual(duplicateDeliveries(runs, [{ event: "27", runs: [1,2,3] }]), [{ event: "27", rule: "main", run: 1 }]);
});
