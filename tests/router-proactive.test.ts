// Prevent duplicated proactive work, approval loss across restart and cross-project reuse of stored authority.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { rmSync } from "node:fs";
const requireCleanup = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { RouterHandler } from "../server/router-dispatch.ts";
import { githubCI } from "../server/router-events.ts";
import { taskPage } from "../server/router-global.ts";
import { openRouterMemory } from "../server/router-memory-store.ts";
import { createRouterMemory } from "../server/router-memory.ts";
import { createProactive, proactiveDecision, proactiveInput } from "../server/router-proactive.ts";
import { RouterError } from "../server/router.ts";
import type { OperationData } from "../server/router-global-store.ts";
import type { ProactiveInput } from "../shared/router-proactive.ts";

const repo = "fixture/game";
const scope = "e".repeat(64);
const identity = "physical-directory";
const hub = "fixture-hub";
const binding = { id: "game", scope, identity };
const secret = randomUUID() + randomUUID();
const config = async () => ({ endpoint: new URL("http://127.0.0.1:1"), key: "isolated-model-key", model: "fixture" });
const offline = async () => { throw Error("offline"); };
const signal = new AbortController().signal;

async function sandbox(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "ailoop-v080-"));
  t.after(() => { process.once("exit", () => { try { requireCleanup(home); } catch {} }); });
  return home;
}
function policy(session: string, patch: Partial<ProactiveInput> = {}): ProactiveInput {
  return { project: "game", session, name: "监控", goal: "查看测试状态", signal: "ci_failure", mode: "notify",
    repo, workflow: 23, branch: "main", interval: 60, timezone: "Asia/Shanghai", cooldown: 10, models: 1, tasks: 1,
    expires: Date.now() + 86_400_000, profile: "default", ...patch };
}
const pin = { ...binding, hub, planProof: "fixture", source: "source-rev", sessionRevision: 1 };
function complete(db: ReturnType<typeof openRouterMemory>, owner: string, run: number) {
  const id = randomUUID();
  const { entry } = db.begin(owner, id, id, "项目结果 " + run, true);
  db.decide(id, entry.lease, "ready", null, "{}", hub);
  return db.complete(id, run, run, null);
}
function github(run: number, now: number, branch = "main", workflow = 23) {
  const body = Buffer.from(JSON.stringify({
    action: "completed", repository: { full_name: repo }, workflow_run: { id: run, workflow_id: workflow, run_attempt: 1,
      updated_at: new Date(now).toISOString(), status: "completed", conclusion: "failure", head_sha: "a".repeat(40),
      head_repository: { full_name: repo }, head_branch: branch, display_title: "untrusted raw event text " + secret },
  }));
  return { body, headers: { "x-github-event": "workflow_run", "x-github-delivery": randomUUID(),
    "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex") } };
}

test("signed CI filtering gives exact subscriptions priority and reserves one strategy per delivery", async (t) => {
  const home = await sandbox(t);
  const db = openRouterMemory(home);
  t.after(() => db.close());
  const global = db.create(null, null, null, ["game"]);
  const owner = db.create("game", scope, identity);
  db.setPolicy(owner.id, "smart");
  const row = complete(db, owner.id, 1);
  const clock = Date.now();
  db.proactive.master(true, 2, clock - 2000);
  const selected = db.proactive.save(policy(global.id), pin, undefined, undefined, clock - 2000)!;
  const competing = db.proactive.save(policy(global.id), pin, undefined, undefined, clock - 1000)!;
  db.events.create(row.requestId, repo, "a".repeat(40), clock + 60000, 1, { workflow: 23, run: 12, attempt: 1 }, pin.source);
  const routes = new Map([[repo, { project: "game", secret, slow: false }]]);
  for (const [id, branch, flow] of [[12, "main", 23], [13, "main", 23], [14, "dev", 23], [15, "main", 25]] as const) {
    const { body, headers } = github(id, clock, branch, flow);
    const { event } = githubCI(routes, headers, body, clock);
    assert.ok(event);
    assert.doesNotMatch(JSON.stringify(event), /untrusted raw event text/);
    db.events.record(event, "game", false, undefined, pin.source);
    assert.equal(db.events.record(event, "game", false, undefined, pin.source).duplicate, true);
  }
  assert.throws(() => githubCI(routes, { ...github(13, clock).headers, "x-hub-signature-256": "invalid" }, github(13, clock).body), { status: 403 });
  db.proactive.collect(selected, clock + 100, hub);
  db.proactive.collect(competing, clock + 100, hub);
  const [item, extra] = db.proactive.pending();
  assert.equal(extra, undefined);
  assert.equal(JSON.parse(item.payload).run, 13);
  assert.equal(db.events.get(repo + ":12:1")?.path, "fast");
  assert.equal(db.events.get(repo + ":13:1")?.reason, "已交由主动工作策略处理。");
});

test("timer coalesces elapsed slots, survives reopen and ignores slots that passed during pause", async (t) => {
  const home = await sandbox(t);
  let db = openRouterMemory(home);
  const global = db.create(null, null, null, ["game"]);
  const now = Date.now();
  db.proactive.master(true, 2, now);
  const item = db.proactive.save(policy(global.id, { signal: "timer" }), pin, undefined, undefined, now)!;
  db.close();
  db = openRouterMemory(home);
  t.after(() => db.close());
  db.proactive.collect(db.proactive.policy(item.id)!, now + 300 * 60_000, null);
  db.proactive.collect(db.proactive.policy(item.id)!, now + 300 * 60_000, null);
  assert.equal(db.proactive.pending().length, 1);
  assert.equal(db.proactive.policy(item.id)?.next, now + 360 * 60_000);
  db.proactive.master(false, 2, now + 301 * 60_000);
  assert.equal(db.proactive.recent()[0].status, "cancelled");
  db.proactive.master(true, 2, now + 1000 * 60_000);
  assert.equal(db.proactive.policy(item.id)?.next, now + 1060 * 60_000);
  assert.equal(db.proactive.setStatus(item.id, 1, "paused"), true);
  assert.equal(db.proactive.setStatus(item.id, 1, "active"), false);
  assert.equal(db.proactive.setStatus(item.id, 2, "revoked"), true);
  assert.equal(db.proactive.setStatus(item.id, 3, "active"), false);
});

test("transactional budgets and pause preserve only the dispatch already being reconciled", async (t) => {
  const home = await sandbox(t);
  let db = openRouterMemory(home);
  const global = db.create(null, null, null, ["game"]);
  db.global.configure(global.id, ["game"], [binding], true, 0);
  const now = Date.now();
  db.proactive.master(true, 1, now - 2000);
  const selected = db.proactive.save(policy(global.id, { mode: "auto" }), pin, undefined, undefined, now - 2000)!;
  const put = (run: number) => {
    const { body, headers } = github(run, now);
    db.events.record(githubCI(new Map([[repo, { project: "game", secret, slow: false }]]), headers, body).event!, "game", false, undefined, pin.source);
    db.proactive.collect(selected, now + 100, hub);
  };
  put(22); put(23); put(24); put(25);
  const [unknown, over, model, excess] = db.proactive.pending();
  const data: OperationData = { project: "game", plan: "测试只读", objective: "只读检查", input: { kind: "execute", project_ref: "game",
    objective: "只读检查", needs_plan: false, requirements: { type: "coding", complexity: "complex", tools: [] } } };
  assert.equal(db.proactive.stage(unknown.id, data, "new"), true);
  assert.equal(db.proactive.stage(over.id, data, "new"), false);
  assert.equal(db.proactive.startModel(model.id), true);
  assert.equal(db.proactive.startModel(excess.id), false);
  const op = db.global.get(unknown.id)!;
  db.global.newOrigin(op, binding, "{}", hub);
  assert.ok(db.startDispatch(op.id, 0));
  const oldKey = db.turn(op.id)!.dispatchId;
  db.proactive.master(false, 1);
  db.close();
  db = openRouterMemory(home);
  t.after(() => db.close());
  assert.equal(db.turn(op.id)?.dispatchId, oldKey);
  assert.equal(db.proactive.authorized(op.id), false);
  assert.equal(db.global.get(op.id)?.status, "approved");
  assert.deepEqual(db.global.pending(), [op.id]);
  assert.equal(db.proactive.stage(over.id, data, "new"), false);
  assert.equal(db.proactive.recent().find(({ id }) => id === model.id)?.model, 1);
});

test("policy authorization and classifier schema reject model-provided commands and unconfirmed auto mode", () => {
  const input = policy(randomUUID(), { mode: "auto", profile: "plan:" + randomUUID() });
  assert.throws(() => proactiveInput(input), { status: 400 });
  assert.equal(proactiveInput({ ...input, authorize: true }).mode, "auto");
  assert.throws(() => proactiveInput({ ...input, authorize: true, signal: "done" }), { status: 400 });
  assert.throws(() => proactiveDecision('{"action":"propose_task","reason":"fixture","auto_execute":true}'));
  assert.throws(() => proactiveDecision('{"action":"propose_task","reason":"fixture","program":"/bin/sh"}'));
  assert.deepEqual(proactiveDecision('{"action":"notify","reason":"说明"}'), { action: "notify", reason: "说明" });
});

test("current index counts only the actual directory, while history explicitly labels the prior binding", async (t) => {
  const home = await sandbox(t);
  const db = openRouterMemory(home);
  t.after(() => db.close());
  const old = db.create("game", scope, "old");
  const current = db.create("game", scope, identity);
  const oldTask = complete(db, old.id, 1);
  const newTask = complete(db, current.id, 2);
  const opts = { bindings: [binding], projects: ["game"], before: Number.MAX_SAFE_INTEGER, limit: 10, identity: hub };
  assert.deepEqual(taskPage(db, opts, []).items.map(({ id }) => id), [newTask.requestId]);
  assert.equal(taskPage(db, opts, []).stats.total, 1);
  assert.equal(db.global.explicit(oldTask.sequence, ["game"], [binding]), undefined);
  assert.deepEqual(db.global.run(1, ["game"], hub, [binding]), []);
  const historical = taskPage(db, { ...opts, history: true }, []);
  assert.deepEqual(historical.items.map(({ id, historicalBinding }) => [id, historicalBinding]), [[oldTask.requestId, true]]);
});

test("confirmed cross-conversation continuation waits for Hub recovery without repeating the same operation", async (t) => {
  const home = await sandbox(t);
  const db = openRouterMemory(home);
  const owner = db.create("game", scope, identity);
  db.setPolicy(owner.id, "smart");
  const target = complete(db, owner.id, 1);
  const global = db.create(null, null, null, ["game"]);
  db.global.configure(global.id, ["game"], [binding], true, 0);
  const id = randomUUID();
  const { entry } = db.begin(global.id, id, id, "继续任务", true);
  db.global.propose(global.id, id, entry.lease, 1, [{
    input: { kind: "resume_task", task_ref: "T" + target.sequence, instruction: "查看进度" }, project: "game",
    objective: "查看进度", plan: "Codex", hubIdentity: hub, target: target.requestId, targetSession: owner.id, targetRevision: 1,
  }]);
  const opId = db.global.operations(id)[0].id;
  db.close();
  let accessible = false;
  let posts = 0;
  const router = {
    memoryProject: async () => identity, memoryTarget: async () => hub,
    memoryTask: async () => accessible ? { status: "done", proof: { complete: true, use: "codex", nativeSession: "native" } } : null,
    memoryControl: async (_link: unknown, _proof: unknown, _kind: unknown, _key: unknown, _input: unknown, _signal: unknown,
      beforePost?: () => Promise<boolean>) => {
      assert.equal(await beforePost?.(), true);
      posts++;
      return { event: 2, run: 2 };
    },
  } as unknown as RouterHandler;
  const memory = createRouterMemory({ home, router, config, loadHub: offline, modelKeys: async () => [] });
  const url = new URL("http://localhost/api/router/conversations/" + global.id + "/coordinate/" + id);
  try {
    const response = await memory.route("POST", url, { selected: [opId] }, signal);
    assert.match(JSON.stringify(response), /自动继续/);
    assert.equal(posts, 0);
    accessible = true;
    for (let attempt = 0; attempt < 30 && posts === 0; attempt++) await pause(100);
    assert.equal(posts, 1);
    const reader = new DatabaseSync(join(home, "router-memory", "router-memory.sqlite"), { readOnly: true });
    try { assert.equal(reader.prepare("SELECT status FROM router_task_actions WHERE request_id=?").get(opId)?.status, "accepted"); }
    finally { reader.close(); }
    await memory.route("POST", url, { selected: [opId] }, signal);
    assert.equal(posts, 1);
  } finally { await memory.close(); }
});

test("a definitive Hub identity conflict stays blocked", async (t) => {
  const home = await sandbox(t);
  const db = openRouterMemory(home);
  const owner = db.create("game", scope, identity);
  db.setPolicy(owner.id, "smart");
  const row = complete(db, owner.id, 1);
  const actionControl = await import("../server/router-task-control.ts");
  const control = actionControl.createTaskControl({ database: () => db, project: async () => ({}), clean: async (text) => text,
    router: { memoryTask: async () => { throw new RouterError(409, "不匹配"); }, memoryControl: async () => null } });
  try { await assert.rejects(control.add(db.session(owner.id)!, row.requestId, "resume_task", randomUUID(), "", false, signal), { status: 409 }); }
  finally { await control.close(); db.close(); }
});

test("project and source fingerprints, expiry and the global resume timestamp prevent stale CI claims", async (t) => {
  const home = await sandbox(t);
  const db = openRouterMemory(home);
  t.after(() => db.close());
  const now = Date.now();
  const global = db.create(null, null, null, ["game"]);
  db.proactive.master(true, 2, now - 120_000);
  const selected = db.proactive.save(policy(global.id), pin, undefined, undefined, now - 110_000)!;
  db.proactive.master(false, 2, now - 100_000);
  db.proactive.master(true, 2, now - 20_000);
  const routes = new Map([[repo, { secret, project: "game", slow: false }]]);
  for (const [run, time, source, project] of [
    [31, now - 90_000, pin.source, "game"],
    [32, now - 5_000, "rotated", "game"],
    [33, now - 5_000, pin.source, "other"],
    [34, now - 5_000, pin.source, "game"],
  ] as const) {
    const { body, headers } = github(run, time);
    db.events.record(githubCI(routes, headers, body).event!, project, false, undefined, source);
  }
  db.proactive.collect(selected, now + 100, hub);
  assert.deepEqual(db.proactive.pending().map(({ payload }) => JSON.parse(payload).run), [34]);
  db.proactive.setStatus(selected.id, selected.revision, "revoked");
  assert.equal(db.proactive.pending().length, 0);
  db.proactive.collect(selected, now + 100, hub);
  assert.equal(db.proactive.pending().length, 0);
});

test("internal task notices use changed project snapshots, ignore heartbeats and suppress proactive task recursion", async (t) => {
  const home = await sandbox(t);
  const db = openRouterMemory(home);
  t.after(() => db.close());
  const now = Date.now();
  const global = db.create(null, null, null, ["game"]);
  db.global.configure(global.id, ["game"], [binding], true, 0);
  const owner = db.create("game", scope, identity);
  const old = db.create("game", scope, "replaced");
  const current = complete(db, owner.id, 1);
  complete(db, old.id, 2);
  db.proactive.master(true, 2, now - 2000);
  const watching = db.proactive.save(policy(global.id, { signal: "done" }), pin, undefined, undefined, now - 2000)!;
  const automatic = db.proactive.save(policy(global.id, { mode: "auto" }), pin, undefined, undefined, now - 2000)!;
  const ci = github(41, now);
  const trusted = githubCI(new Map([[repo, { secret, project: "game", slow: false }]]), ci.headers, ci.body).event!;
  db.events.record(trusted, "game", false, undefined, pin.source);
  db.proactive.collect(automatic, now + 100, hub);
  const [activity] = db.proactive.pending();
  const data: OperationData = { objective: "检查", project: "game", plan: "只读", input: { kind: "execute", objective: "检查", project_ref: "game",
    needs_plan: false, requirements: { type: "coding", complexity: "complex", tools: [] } } };
  assert.ok(db.proactive.stage(activity.id, data, "new"));
  db.global.newOrigin(db.global.get(activity.id)!, binding, "{}", hub);
  db.complete(activity.id, 3, 3, null);
  db.facts.reset(hub, 1);
  assert.ok(db.facts.ingest(hub, { seq: 2, type: "heartbeat", at: now, changes: [{ table: "seen", key: "worker", row: { name: "worker" } }] }, "heartbeat"));
  db.proactive.collect(watching, now + 300, hub);
  assert.equal(db.proactive.pending().length, 0);
  for (const entry of db.facts.pending()) {
    db.facts.publish(entry.task, entry.version, { eventId: 1, runId: 1, status: "done", summary: "报告", approvals: [],
      stage: 1, assistant: "Codex", plan: "只读", finished: now, updated: now }, true);
  }
  db.proactive.collect(watching, now + 300, hub);
  db.proactive.collect(watching, now + 300, hub);
  assert.deepEqual(db.proactive.pending().map(({ payload }) => JSON.parse(payload).ref), ["T" + current.sequence]);
});

test("additive v7 migration preserves task and session IDs and keeps proactive work disabled", async (t) => {
  const home = await sandbox(t);
  let db = openRouterMemory(home);
  const owner = db.create("game", scope, identity);
  const row = complete(db, owner.id, 33);
  db.close();
  const path = join(home, "router-memory", "router-memory.sqlite");
  const previous = new DatabaseSync(path);
  previous.exec(`DROP TABLE router_proactive_activity; DROP TABLE router_proactive_policy; DROP TABLE router_proactive_settings;
    ALTER TABLE router_global_operations DROP COLUMN retry_count; PRAGMA user_version=7`);
  previous.close();
  db = openRouterMemory(home);
  try {
    assert.equal(db.turn(row.requestId)?.runId, 33);
    assert.equal(db.session(owner.id)?.directoryIdentity, identity);
    assert.equal(db.proactive.settings().enabled, 0);
    assert.equal(db.proactive.recent().length, 0);
  } finally { db.close(); }
  const integrity = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(integrity.prepare("PRAGMA user_version").get()?.user_version, 8);
    assert.equal(integrity.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  } finally { integrity.close(); }
});

test("the native read-only adapter rejects a custom command and drops model-generated scheduling receipts", async () => {
  const { default: adapter } = await import("../agent-autoloop/plugins/codex-proactive/agent.ts");
  const turn = { prompt: "", cwd: ".", contextFile: "unneeded", folder: ".", session: "synthetic", resume: null, access: "read" as const };
  assert.throws(() => adapter.command({ ...turn, program: "/arbitrary/program" }));
  assert.throws(() => adapter.command({ ...turn, access: "full" }));
  assert.throws(() => adapter.command({ ...turn, resume: "unknown" }));
  const report = "头部结果\n完整报告。\n~~~";
  const raw = [
    { type: "thread.started", thread_id: "fixture" },
    { type: "item.completed", item: { type: "agent_message", text: report + "\n```agent-autoloop\n{\"later\":[{}]}\n```" } },
    { type: "turn.completed", usage: {} },
  ].map((item) => JSON.stringify(item)).join("\n");
  const result = adapter.read(raw, 0, "");
  assert.match(result.text ?? "", /头部结果[\s\S]*完整报告/);
  assert.doesNotMatch(result.text ?? "", /agent-autoloop|later/);
});

test("one bounded model decision becomes an idempotent human-confirmed proposal", async (t) => {
  const home = await sandbox(t);
  const db = openRouterMemory(home);
  t.after(() => db.close());
  const global = db.create(null, null, null, ["game"]);
  db.global.configure(global.id, ["game"], [binding], true, 0);
  const now = Date.now();
  db.proactive.master(true, 2, now - 2000);
  db.proactive.save(policy(global.id, { mode: "propose", goal: "old synthetic " + secret }), pin, undefined, undefined, now - 2000);
  const { body, headers } = github(81, now);
  const event = githubCI(new Map([[repo, { secret, project: "game", slow: false }]]), headers, body).event!;
  db.events.record(event, "game", false, undefined, pin.source);
  let requests = 0;
  const model = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    assert.ok(!raw.includes(secret));
    requests++;
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ action: "propose_task", reason: "合规 " + secret }) } }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const addr = model.address();
  assert.ok(addr && typeof addr === "object");
  try {
    const proactive = createProactive({
      db: () => db, router: { memoryProject: async () => identity } as unknown as RouterHandler,
      events: { source: () => ({ project: "game", revision: pin.source }) } as unknown as ReturnType<typeof import("../server/router-events.ts").createRouterEvents>,
      secrets: async () => [secret], config: async () => ({ ...await config(), endpoint: new URL("http://127.0.0.1:" + addr.port) }),
      hub: () => hub,
    });
    await proactive.tick(signal);
    const [item] = db.proactive.recent();
    assert.equal(item.status, "proposed", JSON.stringify({ requests, item }));
    assert.equal(requests, 1);
    assert.ok(!item.reason.includes(secret));
    assert.equal(db.global.pending().length, 0);
    await proactive.confirm(item.id, true);
    await proactive.confirm(item.id, true);
    assert.deepEqual(db.global.pending(), [item.id]);
    await proactive.tick(signal);
    assert.equal(requests, 1);
  } finally {
    model.closeAllConnections();
    model.close();
  }
});
