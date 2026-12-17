// The Console must recover only changed tasks and cannot turn recalled history into execution authority.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { openRouterMemory } from "../server/router-memory-store.ts";
import { globalDecision, globalRecall, planData, taskPage } from "../server/router-global.ts";
import { factFrames } from "../server/router-facts.ts";
import { createRouterMemory } from "../server/router-memory.ts";
import type { RouterHandler } from "../server/router-dispatch.ts";

const proof = "test-hub";
const scope = "e".repeat(64);
const projects = ["alpha", "beta", "gamma"];
const newTurn = (db: ReturnType<typeof openRouterMemory>, session: string, content: string) => {
  const id = randomUUID();
  return db.begin(session, id, id, content, true).entry;
};
function register(db: ReturnType<typeof openRouterMemory>, session: string, run: number, content: string) {
  const row = newTurn(db, session, content);
  db.decide(row.requestId, row.lease, "ready", null, "{}", proof);
  return db.complete(row.requestId, run, run, null);
}
const snapshot = (run: number, status: "done" | "claimed" | "approval" = "done") => ({
  eventId: run, runId: run, status, summary: "checked", approvals: status === "approval" ? [{ id: run, title: "review" }] : [],
  stage: run, assistant: "Codex", plan: "Default", updated: Date.now(), finished: null,
});

test("1,000 existing tasks bootstrap locally and one new receipt jumps the historical queue across reopen", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ailoop-global-index-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let db = openRouterMemory(dir);
  try {
    const sessions = projects.map((id) => db.create(id, scope, id));
    const tasks = Array.from({ length: 1000 }, (_, index) => register(db, sessions[index % 3].id, index + 1, "objective " + index));
    const since = performance.now();
    db.facts.reset(proof, 10);
    const target = tasks[422];
    const unrelated = { seq: 11, at: 1, type: "heartbeat", changes: [{ table: "seen", key: "x", row: { name: "worker" } }] };
    const receipt = { seq: 12, at: 2, type: "result", changes: [
      { table: "runs", key: "423", row: { id: 423, lane: "task-" + target.dispatchId, subscriptions: "redacted-at-source" } },
    ] };
    assert.ok(db.facts.ingest(proof, unrelated, "beat"));
    assert.ok(db.facts.ingest(proof, receipt, "result"));
    db.close();
    db = openRouterMemory(dir);
    assert.equal(db.facts.cursor()?.seq, 12);
    assert.ok(db.facts.ingest(proof, receipt, "result"));
    assert.equal(db.facts.ingest(proof, receipt, "replacement"), false);
    assert.equal(db.facts.ingest("different-hub", { ...receipt, seq: 13 }, "other"), false);
    assert.equal(db.facts.ingest(proof, { ...receipt, seq: 14 }, "gap"), false);
    const [first] = db.facts.pending();
    assert.equal(first.task, target.requestId);
    db.facts.publish(first.task, first.version, snapshot(423), true);
    assert.equal(db.facts.pending().some(({ task }) => task === first.task), false);
    const metric = performance.now() - since;
    t.diagnostic("1000-task bootstrap, one receipt, close/reopen and publish: " + metric.toFixed(1) + " ms, 1 affected-task projection");
    const firstPage = taskPage(db, { before: Number.MAX_SAFE_INTEGER, limit: 4, identity: proof, projects: ["gamma"] }, []);
    assert.equal(firstPage.items.length, 4);
    assert.ok(firstPage.items.every(({ project }) => project === "gamma"));
    const [updatedBefore, before] = firstPage.next!.split(":").map(Number);
    const secondPage = taskPage(db, { before, updatedBefore, limit: 4, identity: proof, projects: ["gamma"] }, []);
    assert.ok(secondPage.items.every(({ id }) => !firstPage.items.some((item) => item.id === id)));
    const refreshed = taskPage(db, { search: "T" + target.sequence, before: Number.MAX_SAFE_INTEGER, limit: 4, state: "done", identity: proof }, []);
    assert.equal(refreshed.items[0].id, target.requestId);
    assert.equal(taskPage(db, { search: "T" + target.sequence, before: Number.MAX_SAFE_INTEGER, limit: 4, identity: null }, []).items[0].status, "unverified");
    for (let batch = db.facts.pending(); batch.length; batch = db.facts.pending()) {
      for (const { task, version } of batch) db.facts.publish(task, version, null, true);
    }
    const { createRouterEvents } = await import("../server/router-events.ts");
    let projectionCalls = 0;
    let modelCalls = 0;
    const events = createRouterEvents({ db: () => db, routes: new Map(), project: async () => {}, secrets: async () => [],
      config: async () => { modelCalls++; throw Error("unexpected model"); },
      control: {
        state: async (_session: unknown, task: { id: string }) => {
          projectionCalls++;
          assert.equal(task.id, target.requestId);
          return { origin: target, snapshot: { ...snapshot(423), proof: { complete: true, stage: 423 } } };
        },
        format: () => ({ canFollowUp: true }),
      } as unknown as Parameters<typeof createRouterEvents>[0]["control"],
    });
    const started = performance.now();
    const changed = { ...receipt, seq: 13 };
    assert.ok(db.facts.ingest(proof, changed, "receipt-13"));
    await events.advance(new AbortController().signal);
    assert.ok(db.facts.ingest(proof, changed, "receipt-13"));
    await events.advance(new AbortController().signal);
    assert.equal(projectionCalls, 1);
    assert.equal(modelCalls, 0);
    t.diagnostic("steady-state 1000-task receipt and duplicate: " + (performance.now() - started).toFixed(1) +
      " ms, " + projectionCalls + " projection query, " + modelCalls + " model calls");
    db.facts.dirty(target.requestId);
    const obsolete = db.facts.pending().find(({ task }) => task === target.requestId)!;
    db.facts.reset(proof, 2);
    assert.equal(db.facts.owns(obsolete.task, obsolete.version), false);
    db.facts.publish(obsolete.task, obsolete.version, snapshot(423), true);
    assert.equal(db.global.explicit(target.sequence, projects)?.snapshot, null);
    db.facts.reset("replacement", 2);
    assert.equal(db.facts.pending().length, 0);
    assert.equal(db.global.rows({ search: "T" + target.sequence, before: Number.MAX_SAFE_INTEGER, limit: 2 })[0].snapshot, null);
  } finally { db.close(); }
});

test("fact SSE decodes divided UTF-8 frames and preserves the duplicate boundary hash", async () => {
  const wire = Buffer.from('id: 1\nevent: fact\ndata: {"seq":1,"at":1,"type":"测试","changes":[]}\n\n');
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    for (const byte of wire) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const items = [];
  for await (const item of factFrames(stream)) items.push(item);
  assert.equal(items[0].fact.type, "测试");
  assert.match(items[0].fingerprint, /^[a-f0-9]{64}$/);
});

test("recall respects explicit scope and archiving; proposals freeze confirmation, target ownership and revocation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ailoop-global-grants-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = openRouterMemory(dir);
  try {
    const visible = db.create("alpha", scope, "alpha");
    const hidden = db.create("beta", scope, "beta");
    const archived = db.create("alpha", scope, "alpha");
    const a = register(db, visible.id, 1, "review alpha");
    const b = register(db, hidden.id, 2, "review beta private");
    const c = register(db, archived.id, 3, "archived alpha");
    db.setPolicy(visible.id, "smart");
    db.archive(archived.id, true);
    const global = db.create(null, null, null, ["alpha"]);
    const recall = (message: string) => globalRecall(db, ["alpha"], global.id, message, proof,
      [{ id: "alpha", name: "Alpha", rule: "alpha" }], []);
    assert.deepEqual(recall("alpha").rows.map(({ id }) => id), [a.requestId]);
    assert.equal(recall("query T" + c.sequence).rows[0].id, c.requestId);
    assert.ok(!recall("query T" + b.sequence).rows.some(({ id }) => id === b.requestId));

    const turn = newTurn(db, global.id, "continue alpha");
    assert.ok(db.global.configure(global.id, ["alpha"], [{ id: "alpha", scope, identity: "alpha" }], true, 0));
    const target = db.global.explicit(a.sequence, ["alpha"])!;
    const operation = planData({ kind: "resume_task", instruction: "finish", task_ref: "T" + a.sequence }, { id: "alpha", rule: "alpha", name: "Alpha" },
      target, db.session(visible.id)!.policyRevision);
    db.global.propose(global.id, turn.requestId, turn.lease, 1, [operation, { ...operation, project: "beta" }]);
    const [allowed, denied] = db.global.operations(turn.requestId);
    assert.equal(db.global.authorized(allowed), undefined);
    db.global.confirm(global.id, turn.requestId, [allowed.id, denied.id]);
    assert.equal(db.global.get(denied.id)?.status, "cancelled");
    const action = db.saveAction(a.requestId, allowed.id, "resume_task", "finish", false);
    assert.ok(db.startAction(action.requestId));
    assert.ok(db.global.configure(global.id, ["alpha"], [], false, 1));
    assert.equal(db.action(action.requestId)?.status, "posting");
    assert.equal(db.global.authorized(db.global.get(allowed.id)!), undefined);
    assert.equal(db.finishAction(action.requestId, "accepted", "", 8, 9).runId, 9);
    assert.equal(db.saveAction(a.requestId, allowed.id, "resume_task", "finish", false).hubKey, action.hubKey);
  } finally { db.close(); }
});

test("global protocol rejects other projects, shell parameters and repeated native task targets", () => {
  const execute = { kind: "execute", project_ref: "alpha", objective: "review", needs_plan: true,
    requirements: { type: "coding", complexity: "simple", tools: [] } };
  const decide = (...operations: object[]) => globalDecision(JSON.stringify({ action: "coordinate", operations }), ["alpha"], ["T1"]);
  assert.equal(decide(execute).action, "coordinate");
  assert.throws(() => decide({ ...execute, cwd: "/other" }), /范围外/);
  assert.throws(() => decide({ ...execute, project_ref: "beta" }), /范围外/);
  assert.throws(() => decide({ kind: "resume_task", task_ref: "T2", instruction: "continue" }), /范围外/);
  assert.throws(() => decide({ kind: "cancel_task", task_ref: "T1" }, { kind: "resume_task", task_ref: "T1", instruction: "continue" }), /范围外/);
});

test("exact global commands query three projects without calling the model or Hub history", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ailoop-global-fast-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = openRouterMemory(dir);
  for (const project of projects) register(db, db.create(project, scope, project).id, 1, project + " target");
  const session = db.create(null, null, null, projects);
  db.close();
  const memory = createRouterMemory({ home: dir, router: {
    projects: async (_signal: AbortSignal, inventoryOnly: boolean) => {
      assert.ok(inventoryOnly, "a direct query uses only the local catalog");
      return { projects: projects.map((id) => ({ id, name: id, rule: id, scope })) };
    },
    memoryProject: async (id: string) => id,
  } as unknown as RouterHandler, config: async () => { throw Error("unexpected model"); },
    loadHub: async () => { throw Error("offline"); }, modelKeys: async () => [] });
  try {
    const result = await memory.route("POST", new URL("http://localhost/api/router/conversations/" + session.id + "/messages"),
      { requestId: randomUUID(), content: "查询所有任务" }, new AbortController().signal);
    assert.match(JSON.stringify(result), /alpha target/);
    assert.match(JSON.stringify(result), /beta target/);
    assert.match(JSON.stringify(result), /gamma target/);
    assert.match(JSON.stringify(result), /状态待核对/);
  } finally { await memory.close(); }
});

test("fact consumer persists a replay anchor and records only the changed lane after reconnect", async (t) => {
  const { consumeRouterFacts, hubFingerprint } = await import("../server/router-facts.ts");
  const { setTimeout: delay } = await import("node:timers/promises");
  const dir = await mkdtemp(join(tmpdir(), "ailoop-global-sse-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hub = { url: "http://127.0.0.1:1", owner: "fixture-owner", source: { name: "local", key: "fixture-source" }, secrets: [] };
  const identity = hubFingerprint(hub)!;
  let db = openRouterMemory(dir);
  const record = db.create("alpha", scope, "alpha");
  const entry = newTurn(db, record.id, "real route");
  db.decide(entry.requestId, entry.lease, "ready", null, "{}", identity);
  db.complete(entry.requestId, 1, 1, null);
  const first = { seq: 1, at: Date.now(), type: "heartbeat", changes: [] };
  const second = { seq: 2, at: Date.now(), type: "result", changes: [
    { table: "runs", key: "1", row: { lane: "task-" + entry.dispatchId, id: 1 } },
  ] };
  let high = 1;
  let streams = 0;
  let states = 0;
  const request = (async (url: string, init: RequestInit) => {
    assert.match(String((init.headers as Record<string, string>).authorization), /^Bearer fixture-owner$/);
    if (url.endsWith("/state")) { states++; return Response.json({ seq: high }); }
    assert.ok(url.endsWith("/stream?after=0"));
    streams++;
    const list = high === 1 ? [first] : [first, second];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const fact of list) controller.enqueue(Buffer.from("id: " + fact.seq + "\nevent: fact\ndata: " + JSON.stringify(fact) + "\n\n"));
        init.signal!.addEventListener("abort", () => { try { controller.close(); } catch {} }, { once: true });
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const wait = async (seq: number) => {
    for (let i = 0; i < 100 && db.facts.cursor()?.seq !== seq; i++) await delay(5);
    assert.equal(db.facts.cursor()?.seq, seq);
  };
  let consumer = consumeRouterFacts(async () => hub, () => db.facts, request);
  try {
    consumer.start();
    await wait(1);
    const pending = db.facts.pending()[0];
    db.facts.publish(pending.task, pending.version, snapshot(1), true);
    await consumer.close();
    db.close();
    db = openRouterMemory(dir);
    assert.equal(db.facts.pending().length, 0);
    high = 2;
    consumer = consumeRouterFacts(async () => hub, () => db.facts, request);
    consumer.start();
    await wait(2);
    assert.equal(consumer.current(), identity);
    assert.deepEqual(db.facts.pending().map(({ task }) => task), [entry.requestId]);
    assert.equal(streams, 2);
    assert.equal(states, 2);
  } finally { await consumer.close(); db.close(); }
});

test("group confirmation isolates failure and looks up an unknown receipt instead of dispatching twice", async (t) => {
  const { DispatchUnknown } = await import("../server/router-dispatch.ts");
  const { RouterError } = await import("../server/router.ts");
  const dir = await mkdtemp(join(tmpdir(), "ailoop-global-group-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const counters: string[] = [];
  let gammaReceipt = false;
  let lifecycle: "done" | "claimed" | "approval" = "claimed";
  const projectList = projects.map((id) => ({ id, name: id, scope, rule: id, executionRevisions: { default: "d".repeat(64) }, execution: {
    agent: "codex", name: "Codex", use: "codex", worker: "local", model: null, effort: null, tier: null,
  } }));
  const router = {
    projects: async () => ({ projects: projectList }),
    memoryProject: async (id: string) => id,
    memoryTarget: async () => proof,
    memorySubmit: async (body: { projectId: string }, _signal: AbortSignal, _decision: unknown,
      _hubIdentity: string, authorize: () => Promise<void>, posting: () => void) => {
      await authorize();
      counters.push(body.projectId);
      if (body.projectId === "beta") throw new RouterError(409, "配置已变更。");
      posting();
      if (body.projectId === "gamma") throw new DispatchUnknown();
      return { action: "execute", eventId: 1, run: { id: 1 } };
    },
    memoryTask: async () => gammaReceipt ? { ...snapshot(3, lifecycle), proof: { complete: true } } : null,
  } as unknown as RouterHandler;
  const memory = createRouterMemory({ home: dir, router,
    config: async () => ({ endpoint: new URL("http://127.0.0.1:1"), key: "isolated-key", model: "fixture" }),
    loadHub: async () => { throw Error("offline"); }, modelKeys: async () => [],
    globalModel: async () => ({ action: "coordinate", operations: projects.map((project_ref) => ({
      kind: "execute", project_ref, objective: "read " + project_ref, needs_plan: false, requirements: { type: "coding", tools: [], complexity: "simple" },
    })) }),
  });
  const call = (path: string, body: Record<string, unknown>) =>
    memory.route("POST", new URL("http://localhost/api/router/conversations" + path), body, new AbortController().signal);
  try {
    const session = await call("", { globalProjects: projects }) as { id: string };
    const path = "/" + session.id;
    await call(path + "/scope", { projects, execution: projects });
    const id = randomUUID();
    const plan = await call(path + "/messages", { requestId: id, content: "分别读取三个项目的 README" }) as
      { operations: { id: string; status: string }[] };
    assert.equal(plan.operations.length, 3);
    await assert.rejects(call(path, { remove: true }), /协调操作/);
    assert.equal(counters.length, 0);
    // Public fields are unchanged. A hidden permission change invalidates the old proposal before submit.
    projectList.find(item => item.id === "beta")!.executionRevisions.default = "e".repeat(64);
    const coordination = path + "/coordinate/" + id;
    const confirmed = await call(coordination, { selected: plan.operations.map(({ id }) => id) }) as typeof plan;
    assert.deepEqual(confirmed.operations.map(({ status }) => status), ["accepted", "blocked", "unknown"]);
    await assert.rejects(call(path, { remove: true }), /尚未完成/);
    await call(path + "/scope", { projects, execution: [] });
    assert.deepEqual(counters, ["alpha", "gamma"]);
    // After posting, a different revision cannot trigger resubmission or prevent receipt lookup.
    projectList.find(item => item.id === "gamma")!.executionRevisions.default = "f".repeat(64);
    gammaReceipt = true;
    const reconciled = await call(coordination, {}) as typeof plan;
    assert.deepEqual(reconciled.operations.map(({ status }) => status), ["accepted", "blocked", "accepted"]);
    assert.deepEqual(counters, ["alpha", "gamma"]);
    await call(path + "/scope", { projects, execution: projects });
    const next = randomUUID();
    const fresh = await call(path + "/messages", { requestId: next, content: "再次分别读取三个项目的 README" }) as typeof plan;
    const refused = await call(path + "/coordinate/" + next, { selected: [fresh.operations[1].id] }) as typeof plan;
    assert.equal(refused.operations[1].status, "blocked");
    assert.deepEqual(counters, ["alpha", "gamma", "beta"]);
    await assert.rejects(call(path, { remove: true }), /关联任务/);
    lifecycle = "approval";
    await assert.rejects(call(path, { remove: true }), /关联任务/);
    lifecycle = "done";
    assert.deepEqual(await call(path, { remove: true }), { removed: true });
    assert.deepEqual(counters, ["alpha", "gamma", "beta"]);
  } finally { await memory.close(); }
});

test("run lookup respects the conversation cursor, accepted receipts and current action gates", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ailoop-run-index-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = openRouterMemory(dir);
  try {
    const { id } = db.create("alpha", scope, "alpha");
    db.setPolicy(id, "smart");
    const first = register(db, id, 1, "original");
    db.facts.reset(proof, 1);
    const [dirty] = db.facts.pending();
    db.facts.publish(first.requestId, dirty.version, { ...snapshot(1),
      control: { id: first.requestId, ref: "T1", title: "check", stage: 1, assistant: "Codex", actions: [],
        canResume: true, canStop: false, canFollowUp: false, canRestart: false } }, true);
    const page = (history = false) => taskPage(db, { identity: proof, before: 999, limit: 5, history }, []).items[0];
    assert.equal(page().canResume, true);
    assert.equal(page(true).canResume, false);
    const action = db.saveAction(first.requestId, randomUUID(), "resume_task", "continue", false);
    assert.ok(db.startAction(action.requestId));
    assert.equal(page().canResume, false);
    db.finishAction(action.requestId, "accepted", "", 5, 7);
    const second = register(db, id, 7, "other origin");
    assert.equal(db.byRun(id, 7, second.sequence)?.requestId, first.requestId);
    assert.equal(db.byRun(id, 7, second.sequence + 1)?.requestId, second.requestId);
    assert.equal(db.byRun(id, 7, first.sequence), undefined);
    assert.equal(db.byRun(db.create("alpha", scope, "alpha").id, 7, 999), undefined);
    db.archive(id, true);
    assert.ok(taskPage(db, { identity: proof, before: 999, limit: 5 }, []).items.every(item => !item.canResume));
  } finally { db.close(); }
});

test("global proposals bind hidden agent permissions, provider, worker and approval rules", async () => {
  const { selectGlobalPlan } = await import("../server/router-global.ts");
  const { executionVersion } = await import("../server/execution-plans.ts");
  const rule = { name: "ai-router", to: "agent", cwd: "/workspace" };
  const agent = { use: "codex", access: "read", worker: "worker", model: "baseline", effort: "low" };
  const proof = (change = {}, askFirst = ["agent"]) => {
    const revision = executionVersion(rule as never, { agents: { agent: { ...agent, ...change } }, askFirst } as never);
    return selectGlobalPlan({ id: "default", name: "test", rule: rule.name, executionRevisions: { default: revision } },
      { type: "coding", tools: [], complexity: "simple" }).planProof;
  };
  for (const change of [{ access: "full" }, { worker: "other" }, { model: "new" }, { effort: "high" }, { providerRef: "a".repeat(32) }]) {
    assert.notEqual(proof(change), proof());
  }
  assert.notEqual(proof({}, []), proof());
  assert.throws(() => selectGlobalPlan({ id: "default", name: "test", rule: rule.name,
    unavailableTiers: ["fast"], executionRevisions: { default: "a".repeat(64) } },
    { type: "coding", tools: [], complexity: "simple" }), /档位已失效/);
});

test("explicit Codex requests constrain routing without treating mentions or negations as directives", async () => {
  const { requestsCodex } = await import("../server/execution-plans.ts");
  for (const prompt of ["只读任务，用 Codex 检查入口", "指定使用codex执行", "请交给 CODEX", "让本机 Codex 检查", "Use Codex to review"]) {
    assert.equal(requestsCodex(prompt), true, prompt);
  }
  for (const prompt of ["检查 Codex 配置", "排查 Codex 登录问题", "不要使用 Codex", "别用Codex", "禁用 Codex", "do not use Codex", "使用 codexify"]) {
    assert.equal(requestsCodex(prompt), false, prompt);
  }
});

test("Codex auto never substitutes DSH, hidden manual plans or unverified capabilities", async () => {
  const { selectGlobalPlan } = await import("../server/router-global.ts");
  const codex = { agent: "alias", name: "Local", use: "codex", worker: "mac", model: "m", effort: "low", tier: null };
  const dsh = { ...codex, agent: "codex", name: "Codex", use: "dsh" };
  const project = { id: "p", name: "p", rule: "r", execution: dsh, profiles: { fast: dsh, strong: codex },
    executionRevisions: { default: "a".repeat(64), fast: "b".repeat(64), strong: "c".repeat(64) } };
  const req = { type: "coding" as const, complexity: "simple" as const, tools: [] };
  assert.equal(selectGlobalPlan(project, req).profile, "fast");
  assert.equal(selectGlobalPlan(project, req, "auto", true).profile, "strong");
  assert.equal(selectGlobalPlan({ ...project, profiles: { fast: codex, strong: codex } }, req, "auto", true).profile, "fast");
  assert.equal(selectGlobalPlan({ ...project, profiles: {}, execution: codex }, req, "auto", true).profile, "default");
  assert.throws(() => selectGlobalPlan(project, req, "fast", true), /不一致/);
  assert.throws(() => selectGlobalPlan(project, { ...req, tools: ["browser_use"] }, "auto", true), /工具能力/);
  const plan = { id: randomUUID(), name: "m", agentId: "alias", model: "m", effort: "low", tasks: [req.type],
    complexity: req.complexity, projects: ["p"], enabled: true, priority: 0, capabilities: [], execution: codex };
  for (const flags of [{ manualOnly: true }, { enabled: false }, { proactiveOnly: true }]) {
    assert.throws(() => selectGlobalPlan({ ...project, profiles: {}, plans: [{ ...plan, ...flags }] }, req, "auto", true), /没有适合.*Codex/);
  }
});

test("unified project policies sync existing and new unified sessions, pass descriptions, enforce directory identity and revoke on change", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ailoop-unified-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let alphaIdentity = "alpha-dir-v1";
  const contexts: string[] = [];
  const projectList = [
    { id: "alpha", name: "游戏盒子", scope, rule: "ai-project-alpha", executionRevisions: { default: "a".repeat(64), "plan:11111111-1111-4111-8111-111111111111": "b".repeat(64) },
      execution: { agent: "codex", name: "Codex", use: "codex", worker: "local", model: "default-m", effort: "low", tier: null },
      plans: [{ id: "11111111-1111-4111-8111-111111111111", name: "Strong", agentId: "codex", model: "strong-m", effort: "high",
        tasks: ["coding", "research", "operation", "general"], complexity: "any", projects: [], enabled: true, priority: 0, capabilities: [], globalTier: "strong",
        execution: { agent: "codex", name: "Codex", use: "codex", worker: "local", model: "strong-m", effort: "high", tier: null } }] },
    { id: "beta", name: "后端服务", scope, rule: "ai-project-beta", executionRevisions: { default: "c".repeat(64) },
      execution: { agent: "codex", name: "Codex", use: "codex", worker: "local", model: "beta-m", effort: "low", tier: null } },
  ];
  const submitted: { projectId: string; profile?: string; expectedPlan?: string }[] = [];
  const router = {
    projects: async () => ({ projects: projectList }),
    memoryProject: async (id: string) => id === "alpha" ? alphaIdentity : "beta-dir-v1",
    memoryTarget: async () => proof,
    memorySubmit: async (body: { projectId: string; executionProfile?: string }, _signal: AbortSignal, _decision: unknown,
      _hub: string, authorize: () => Promise<void>, posting: () => void, expectedPlan?: string) => {
      await authorize();
      posting();
      submitted.push({ projectId: body.projectId, profile: body.executionProfile, expectedPlan });
      return { action: "execute", eventId: submitted.length, run: { id: submitted.length } };
    },
  } as unknown as RouterHandler;
  const memory = createRouterMemory({ home: dir, router,
    config: async () => ({ endpoint: new URL("http://127.0.0.1:1"), key: "isolated-unified-key", model: "fixture" }),
    loadHub: async () => { throw Error("offline"); }, modelKeys: async () => [],
    globalModel: async (_cfg, message, context, offered, _tasks, _signal, visible) => {
      contexts.push(context);
      if (message === "你好") return { action: "reply", answer: "你好，有什么可以帮你？" };
      if (message === "汇总所有项目进展") return { action: "query", scope: "all" };
      if (message === "看看后端进度") {
        assert.ok(visible?.includes("beta"));
        return { action: "query", project_ref: "beta" };
      }
      if (message.includes("像素游戏")) {
        return { action: "coordinate", operations: [{ kind: "execute", project_ref: "alpha", objective: "新增计分板",
          needs_plan: false, requirements: { type: "coding", complexity: "simple", tools: [] } }] };
      }
      if (message.includes("接口超时")) {
        return { action: "coordinate", operations: [{ kind: "execute", project_ref: "beta", objective: "排查接口超时",
          needs_plan: true, requirements: { type: "coding", complexity: "complex", tools: [] } }] };
      }
      if (message.includes("跨项目越权")) {
        return { action: "coordinate", operations: [{ kind: "execute", project_ref: offered[0] ?? "beta", objective: "越权尝试",
          needs_plan: false, requirements: { type: "coding", complexity: "simple", tools: [] } }] };
      }
      return { action: "clarify", answer: "请说明目标项目。" };
    },
  });
  const call = (method: "GET" | "POST", suffix: string, body: Record<string, unknown> = {}): Promise<unknown> =>
    memory.route(method, new URL("http://localhost/api/router/conversations" + suffix), body, new AbortController().signal);
  try {
    // 1. Default unified session starts with visible projects, no execution grants, and auto-titles on first message.
    const unified = await call("POST", "", { unified: true }) as { id: string; title: string; policy: string; global: { projects: string[]; execution: string[]; unified?: boolean } };
    assert.equal(unified.title, "新会话");
    assert.equal(unified.policy, "chat");
    assert.equal(unified.global.unified, true);
    assert.deepEqual(unified.global.projects, ["alpha", "beta"]);
    assert.deepEqual(unified.global.execution, []);
    const hello = await call("POST", "/" + unified.id + "/messages", { requestId: randomUUID(), content: "你好" }) as { answer: string };
    assert.equal(hello.answer, "你好，有什么可以帮你？");
    const page1 = await call("GET", "/" + unified.id) as { conversation: { title: string } };
    assert.equal(page1.conversation.title, "你好");

    // 2. Unified project policy save rejects secrets and immediately syncs existing + new unified sessions.
    await assert.rejects(call("POST", "/project-policies", {
      projectId: "alpha", visible: true, action: "grant", expected: 0, description: "含密钥 sk-1234567890abcdef",
    }), /凭据/);
    const updated = await call("POST", "/project-policies", { items: [
      { projectId: "alpha", visible: true, action: "grant", expected: 0, description: "像素游戏与计分系统" },
      { projectId: "beta", visible: true, action: "grant", expected: 0, description: "订单与接口服务" },
    ] }) as { policies: { projectId: string; executionValid: boolean; updated: number; description: string }[] };
    assert.equal(updated.policies.find((p) => p.projectId === "alpha")?.executionValid, true);
    const synced = await call("GET", "/" + unified.id) as { conversation: { policy: string; global: { execution: string[] } } };
    assert.equal(synced.conversation.policy, "smart");
    assert.deepEqual(synced.conversation.global.execution, ["alpha", "beta"]);

    // 3. New unified session inherits unified grants without per-session authorization.
    const secondSession = await call("POST", "", { unified: true }) as { policy: string; global: { execution: string[] } };
    assert.equal(secondSession.policy, "smart");
    assert.deepEqual(secondSession.global.execution, ["alpha", "beta"]);

    // 4. Cross-project tasks in the SAME chat window + project description passed to model + manual tier override!
    const alphaReq = randomUUID();
    const alphaTurn = await call("POST", "/" + unified.id + "/messages", {
      requestId: alphaReq, content: "帮像素游戏加个计分板", executionProfile: "strong",
    }) as { operations: { id: string; project: string; plan: string }[] };
    assert.match(contexts.at(-1)!, /像素游戏与计分系统/);
    assert.equal(alphaTurn.operations[0].project, "alpha");
    assert.match(alphaTurn.operations[0].plan, /Strong.*strong-m/);
    const alphaConfirmed = await call("POST", "/" + unified.id + "/coordinate/" + alphaReq, {
      selected: [alphaTurn.operations[0].id],
    }) as { operations: { status: string }[] };
    assert.equal(alphaConfirmed.operations[0].status, "accepted");
    assert.equal(submitted[0].profile, "plan:11111111-1111-4111-8111-111111111111");
    assert.equal(submitted[0].expectedPlan, "manual:" + "b".repeat(64));

    // Second project task in the SAME window, with pinned manual targetProject!
    const betaReq = randomUUID();
    const betaTurn = await call("POST", "/" + unified.id + "/messages", {
      requestId: betaReq, content: "排查接口超时问题", targetProject: "beta",
      executionProfile: "default", executionRevision: "c".repeat(64),
    }) as { operations: { id: string; project: string }[] };
    assert.match(contexts.at(-1)!, /"pinnedProject":"beta"/);
    assert.match(contexts.at(-1)!, /"operations":\[/);
    assert.equal(betaTurn.operations[0].project, "beta");
    const betaConfirmed = await call("POST", "/" + unified.id + "/coordinate/" + betaReq, {
      selected: [betaTurn.operations[0].id],
    }) as { operations: { status: string }[] };
    assert.equal(betaConfirmed.operations[0].status, "accepted");
    assert.equal(submitted[1].projectId, "beta");

    // 5. Fast-path & model-based queries for all projects' progress.
    const fastQuery = await call("POST", "/" + unified.id + "/messages", {
      requestId: randomUUID(), content: "查询所有项目的任务进度",
    }) as { answer: string };
    assert.match(fastQuery.answer, /共 2 项 Task/);
    const modelQueryAll = await call("POST", "/" + unified.id + "/messages", {
      requestId: randomUUID(), content: "汇总所有项目进展",
    }) as { answer: string };
    assert.match(modelQueryAll.answer, /共 2 项 Task/);
    const modelQueryBeta = await call("POST", "/" + unified.id + "/messages", {
      requestId: randomUUID(), content: "看看后端进度",
    }) as { answer: string };
    assert.match(modelQueryBeta.answer, /共 1 项 Task/);

    // A new task may reference another project even when the old plan no longer exists.
    const alpha = alphaConfirmed.operations[0] as unknown as { taskRef: string };
    const beta = betaConfirmed.operations[0] as unknown as { conversation: string; id: string };
    projectList[0].executionRevisions.default = "f".repeat(64);
    const linked = { requestId: randomUUID(), targetProject: "beta",
      content: "请发起独立新任务，关联任务 " + alpha.taskRef + "。新的执行目标：排查接口超时" };
    const proposal = await call("POST", "/" + unified.id + "/messages", linked) as { operations: { id: string }[] };
    const result = await call("POST", "/" + unified.id + "/coordinate/" + linked.requestId, {
      selected: [proposal.operations[0].id],
    }) as { operations: { conversation: string; status: string }[] };
    assert.equal(result.operations[0].status, "accepted");
    const linkedPage = await call("GET", "/" + result.operations[0].conversation) as { turns: { relatedRef: string }[] };
    assert.equal(linkedPage.turns[0].relatedRef, alpha.taskRef);
    await call("POST", "/" + unified.id + "/messages", linked);
    assert.equal(submitted.length, 3);
    assert.equal(submitted[2].projectId, "beta");

    // A simple request explicitly names Codex. The model strips that instruction
    // from its objective. Fast is absent and the project default is DSH.
    const alphaProject = projectList[0];
    const prior = alphaProject.execution;
    alphaProject.execution = { ...prior, use: "dsh", agent: "local", name: "DSH" };
    Object.assign(alphaProject.plans![0], { globalTier: undefined, shortcut: "strong", manualOnly: true });
    const named = { requestId: randomUUID(), content: "请给像素游戏创建只读任务，用 Codex 检查计分板" };
    const namedTurn = await call("POST", "/" + unified.id + "/messages", named) as {
      operations: { id: string; plan: string; autoTier: string }[] };
    assert.match(namedTurn.operations[0].plan, /Strong.*Codex.*strong-m/);
    assert.equal(namedTurn.operations[0].autoTier, "strong");
    const confirmNamed = () => call("POST", "/" + unified.id + "/coordinate/" + named.requestId,
      { selected: [namedTurn.operations[0].id] });
    await confirmNamed();
    assert.deepEqual(submitted[3], { projectId: "alpha", profile: submitted[0].profile, expectedPlan: "auto:codex:" + "b".repeat(64) });
    alphaProject.execution = prior;

    // 6. Revoking execution in unified policies cancels pending proposals immediately, and directory change invalidates grant.
    const pendingReq = randomUUID();
    const pendingTurn = await call("POST", "/" + unified.id + "/messages", {
      requestId: pendingReq, content: "排查接口超时第二轮",
    }) as { operations: { id: string; status: string }[] };
    assert.equal(pendingTurn.operations[0].status, "proposed");
    await call("POST", "/project-policies", { projectId: "beta", visible: true, action: "revoke", expected: updated.policies.find(p => p.projectId === "beta")!.updated, description: "订单与接口服务" });
    const afterRevoke = await call("GET", "/" + unified.id) as { conversation: { global: { execution: string[] } }; turns: { requestId: string; operations?: { status: string }[] }[] };
    assert.deepEqual(afterRevoke.conversation.global.execution, ["alpha"]);
    assert.equal(afterRevoke.turns.find((item) => item.requestId === pendingReq)?.operations?.[0].status, "cancelled");

    const child = "/" + beta.conversation;
    const old = await call("GET", child) as { conversation: { policy: string } };
    assert.equal(old.conversation.policy, "chat");
    await assert.rejects(call("POST", child, { policy: "smart" }), /授权/);
    const card = child + "/tasks/" + beta.id;
    for (const kind of ["resume_task", "follow_up", "cancel_task"]) {
      await assert.rejects(call("POST", card + "/actions", {
        kind, requestId: randomUUID(), ...(kind === "follow_up" && { instruction: "核对" }),
      }), /智能执行|授权/);
    }
    await assert.rejects(call("POST", card + "/subscriptions", { stopWaiting: true }), /授权/);
    await assert.rejects(call("POST", "/" + unified.id + "/scope", { projects: ["beta"], execution: ["beta"] }), /统一项目授权/);
    const independent = await call("POST", "", { projectId: "beta", projectScope: scope, policy: "smart" }) as { policy: string };
    assert.equal(independent.policy, "smart");
    const stale = updated.policies.find(p => p.projectId === "beta")!.updated;
    const edit = { projectId: "beta", visible: true, description: "后端", expected: stale };
    await assert.rejects(call("POST", "/project-policies", { ...edit, action: "grant" }), /已变更/);
    await assert.rejects(call("POST", "/project-policies", { ...edit, allowExecution: true }));
    const latest = async () => ((await call("GET", "/project-policies")) as typeof updated).policies.find(p => p.projectId === "beta")!;
    edit.expected = (await latest()).updated;
    const race = await Promise.allSettled(["一", "二"].map(description => call("POST", "/project-policies", { ...edit, description })));
    assert.equal(race.filter(item => item.status === "fulfilled").length, 1);
    assert.equal((await latest()).executionValid, false);

    // Directory replacement invalidates alpha execution automatically.
    alphaIdentity = "alpha-dir-replaced";
    const policiesAfterMove = await call("GET", "/project-policies") as { policies: { projectId: string; allowExecution: boolean; executionValid: boolean }[] };
    const alphaPolicy = policiesAfterMove.policies.find((p) => p.projectId === "alpha")!;
    assert.equal(alphaPolicy.allowExecution, true);
    assert.equal(alphaPolicy.executionValid, false);
    const syncedAfterMove = await call("GET", "/" + unified.id) as { conversation: { policy: string; global: { execution: string[] } } };
    assert.equal(syncedAfterMove.conversation.policy, "chat");
    assert.deepEqual(syncedAfterMove.conversation.global.execution, []);
    await call("POST", "/project-policies", { projectId: "alpha", visible: true, description: "改描述",
      expected: updated.policies.find(p => p.projectId === "alpha")!.updated });
    const moved = (await call("GET", "/project-policies") as typeof updated).policies.find(p => p.projectId === "alpha")!;
    assert.equal(moved.executionValid, false);
    await call("POST", "/project-policies", { projectId: "alpha", visible: true, action: "grant", expected: moved.updated });
    assert.equal((await call("GET", "/project-policies") as typeof updated).policies.find(p => p.projectId === "alpha")!.executionValid, true);
  } finally { await memory.close(); }
});

test("revocation discards queued card actions and subscriptions across reopen", async t => {
  const dir = await mkdtemp(join(tmpdir(), "unified-revoke-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let db = openRouterMemory(dir);
  try {
    const binding = { id: "alpha", scope, identity: "alpha-dir" };
    const policy = { projectId: "alpha", scope, identity: binding.identity, visible: 1, allowExecution: 1,
      expected: 0, updated: 1, description: "" };
    db.global.saveProjectPolicies([policy], [binding]);
    const independent = db.create("alpha", scope, binding.identity);
    db.setPolicy(independent.id, "smart");
    const root = db.createUnified([binding]);
    const row = newTurn(db, root.id, "inspect");
    db.global.propose(root.id, row.requestId, row.lease, root.policyRevision, [{
      input: { kind: "execute", project_ref: "alpha", objective: "inspect", needs_plan: false,
        requirements: { type: "coding", complexity: "simple", tools: [] } },
      objective: "inspect", project: "alpha", plan: "fast",
    }]);
    const [{ id }] = db.global.operations(row.requestId);
    db.global.confirm(root.id, row.requestId, [id]);
    const child = db.global.newOrigin(db.global.get(id)!, binding, "{}", proof)!;
    db.complete(id, 1, 1, null);
    const rev = db.session(child)!.policyRevision;
    db.events.create(id, "test/repo", "a".repeat(40), Date.now() + 60000, rev);
    const queued = db.saveAction(id, randomUUID(), "follow_up", "inspect again", false);
    db.global.saveProjectPolicies([{ ...policy, expected: 1, updated: 2, allowExecution: 0, scope: null, identity: null }], [binding]);
    db.close();
    db = openRouterMemory(dir);
    assert.equal(db.session(child)?.policy, "chat");
    assert.equal(db.action(queued.requestId)?.status, "discarded");
    assert.equal(db.startAction(queued.requestId), false);
    assert.equal(db.events.list(id, "alpha").subscriptions[0].status, "revoked");
    assert.throws(() => db.events.create(id, "test/repo", "b".repeat(40), Date.now() + 60000, rev), /授权/);
    assert.equal(db.session(independent.id)?.policy, "smart");
    db.global.saveProjectPolicies([{ ...policy, expected: 2, updated: 3 }], [binding]);
    assert.equal(db.startAction(queued.requestId), false);
  } finally { db.close(); }
});
