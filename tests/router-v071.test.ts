// Exercise the Console entry points against disposable databases and deterministic provider fixtures.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRouterMemory } from "../server/router-memory.ts";
import { openRouterMemory } from "../server/router-memory-store.ts";
import { createRouterEvents } from "../server/router-events.ts";
import type { RouterHandler } from "../server/router-dispatch.ts";

const binding = "e".repeat(64);
const catalog = ["a", "b"].map((id) => ({ id, scope: binding, name: id, rule: id }));
const fixtureConfig = async () => ({ endpoint: new URL("http://127.0.0.1:1"), key: "fixture-key", model: "fixture" });
const offline = async () => { throw Error("offline"); };

async function sandbox<T>(fn: (home: string) => Promise<T>) {
  const home = await mkdtemp(join(tmpdir(), "ailoop-v071-"));
  try { return await fn(home); }
  finally { await rm(home, { recursive: true, force: true }); }
}

test("global chat does not recycle mixed answers after visibility is revoked", () => sandbox(async (home) => {
  const calls: string[] = [];
  const router = { projects: async () => ({ projects: catalog }), memoryProject: async (id: string) => id } as unknown as RouterHandler;
  const memory = createRouterMemory({ home, router, config: fixtureConfig, loadHub: offline, modelKeys: async () => [],
    globalModel: async (_config, _text, context) => {
      calls.push(context);
      return { action: "reply", answer: calls.length === 1 ? "A 与 B 的混合标记 mixed-B-marker" : "完成" };
    } });
  const request = (suffix: string, body: object) => memory.route("POST",
    new URL("http://localhost/api/router/conversations" + suffix), body as Record<string, unknown>, new AbortController().signal);
  try {
    const { id } = await request("", { globalProjects: ["a", "b"] }) as { id: string };
    await request("/" + id + "/messages", { requestId: randomUUID(), content: "总结两个项目" });
    await request("/" + id + "/scope", { projects: ["a"], execution: [] });
    await request("/" + id + "/messages", { requestId: randomUUID(), content: "再说一次" });
    assert.doesNotMatch(calls[1], /mixed-B-marker|总结两个项目/);
  } finally { await memory.close(); }
}));

function completed(store: ReturnType<typeof openRouterMemory>, session: string, content: string, run: number) {
  const id = randomUUID();
  const { entry } = store.begin(session, id, id, content, true);
  store.decide(id, entry.lease, "ready", null, "{}", "hub");
  return store.complete(id, run, run, null);
}

test("temporary project failure does not skip a subscription proposal page", () => sandbox(async (home) => {
  const store = openRouterMemory(home);
  try {
    const session = store.create("a", binding, "a");
    const row = completed(store, session.id, "分页测试", 1);
    const seen: (number | undefined)[] = [];
    const events = createRouterEvents({ db: () => store, routes: new Map(), config: fixtureConfig, secrets: async () => [],
      project: async () => { throw Error("temporary"); },
      control: {
        state: async (_record: unknown, _task: unknown, _signal: unknown, _detailed: boolean, before: number | undefined) => {
          seen.push(before);
          return { origin: row, snapshot: { runId: 1, status: "done", proof: { complete: true, subscriptionBefore: 100,
            subscriptionRequests: [{ run: 150, created: 1, finished: 2, requests: [{}] }] } } };
        },
        format: () => ({}),
      } as unknown as Parameters<typeof createRouterEvents>[0]["control"],
    });
    await events.advance(new AbortController().signal);
    const actual = Date.now;
    try {
      Date.now = () => actual() + 20_000;
      await events.advance(new AbortController().signal);
    } finally { Date.now = actual; }
    assert.deepEqual(seen, [undefined, undefined]);
  } finally { store.close(); }
}));

test("the model response is discarded after in-flight revocation; renewed scope still respects binding, archive and redaction", () => sandbox(async (home) => {
  const db = openRouterMemory(home);
  const a = db.create("a", binding, "a-v1");
  const b = db.create("b", binding, "b-v1");
  const original = completed(db, a.id, "手机 Agent 中文界面 a-private-key", 1);
  completed(db, b.id, "手机 Agent 的 B-only-history", 2);
  db.global.saveConstraint(a.id, "先保留中文界面");
  const global = db.create(null, null, null, ["a", "b"]);
  const legacy = db.begin(global.id, randomUUID(), "legacy", "legacy-input", false).entry;
  db.decide(legacy.requestId, legacy.lease, "done", "legacy-mixed-answer", null, null);
  db.close();

  let directory = "a-v1";
  let release!: () => void;
  let entered!: () => void;
  const providerEntered = new Promise<void>((resolve) => { entered = resolve; });
  const providerRelease = new Promise<void>((resolve) => { release = resolve; });
  const contexts: string[] = [];
  const router = { projects: async () => ({ projects: catalog }), memoryProject: async (id: string) => id === "a" ? directory : "b-v1" } as unknown as RouterHandler;
  const memory = createRouterMemory({ home, router, config: fixtureConfig, loadHub: offline, modelKeys: async () => ["a-private-key"],
    globalModel: async (_cfg, message, context) => {
      contexts.push(context);
      if (message === "手机 Agent 开发情况") {
        entered();
        await providerRelease;
        return { action: "reply", answer: "late B-only-history" };
      }
      return { action: "query", task_refs: ["T" + original.sequence] };
    } });
  const request = (suffix: string, body: Record<string, unknown>, method = "POST") => memory.route(method,
    new URL("http://localhost/api/router/conversations/" + global.id + suffix), body, new AbortController().signal);
  const say = (content: string) => request("/messages", { requestId: randomUUID(), content });
  try {
    const first = say("手机 Agent 开发情况");
    await providerEntered;
    assert.match(contexts[0], /B-only-history|B-only/);
    assert.doesNotMatch(contexts[0], /legacy-mixed-answer|a-private-key/);
    await request("/scope", { projects: ["a"], execution: [] });
    release();
    assert.match(JSON.stringify(await first), /授权已变更/);
    const valid = await say("手机中文版进展") as { sources?: unknown[] };
    assert.ok(valid.sources?.length);
    assert.doesNotMatch(contexts[1], /B-only-history|a-private-key/);
    assert.match(contexts[1], /工作约束|先保留中文界面/);
    directory = "a-v2";
    await say("变化之后的记录");
    assert.doesNotMatch(contexts[2], /先保留中文界面|a-private-key|手机 Agent 中文界面/);
    directory = "a-v1";
    await request("/scope", { projects: ["a", "b"], execution: [] });
    await say("手机 Agent 最近怎么样");
    assert.match(contexts[3], /B-only-history/);
    const writer = openRouterMemory(home);
    writer.archive(a.id, true);
    writer.close();
    await say("手机中文版还有吗");
    assert.doesNotMatch(contexts[4], /先保留中文界面|手机 Agent 中文界面/);
    const page = await request("", {}, "GET");
    assert.match(JSON.stringify(page), /legacy-mixed-answer/);
    assert.doesNotMatch(JSON.stringify(page), /late B-only-history/);
  } finally { release(); await memory.close(); }
}));

test("150 proposal runs recover from partial writes, page failures, new facts, unknown actions and restart", () => sandbox(async (home) => {
  const { DatabaseSync } = await import("node:sqlite");
  let store = openRouterMemory(home);
  const owner = store.create("a", binding, "a");
  store.setPolicy(owner.id, "smart");
  const task = completed(store, owner.id, "长期任务", 1);
  store.facts.reset("hub", 10);
  const day = Date.now() + 1000;
  const receipt = (run: number) => ({ run, created: day, finished: day,
    requests: [{ type: "workflow_run.completed", repo: "owner/repo", sha: run.toString(16).padStart(40, "0"), expires_in_hours: 24 }] });
  const receipts = Array.from({ length: 150 }, (_, i) => receipt(150 - i));
  const pageReads: (number | undefined)[] = [];
  const signal = new AbortController().signal;
  let secondPageFailure = false;
  let midFailure = true;
  let currentBefore: number | undefined;
  const create = () => {
    const underlying = store.events.proposeSubscription;
    store.events.proposeSubscription = (...args) => {
      if (midFailure && args[1] === 140) throw Error("simulated process interruption");
      return underlying(...args);
    };
    return createRouterEvents({ db: () => store, routes: new Map(), config: fixtureConfig, secrets: async () => [],
      project: async () => { if (secondPageFailure && currentBefore === 87) throw Error("transient project lookup"); },
      control: {
        state: async (_owner: unknown, _task: unknown, _signal: unknown, _details: boolean, before: number | undefined) => {
          pageReads.push(before);
          currentBefore = before;
          const available = receipts.filter(({ run }) => before === undefined || run < before);
          const page = available.slice(0, 64);
          return { origin: task, snapshot: { runId: 1, status: "done", proof: { complete: true,
            subscriptionBefore: available.length > 64 ? page.at(-1)?.run : null, subscriptionRequests: page } } };
        }, format: () => ({ canFollowUp: true }),
      } as unknown as Parameters<typeof createRouterEvents>[0]["control"],
    });
  };
  const read = () => {
    const db = new DatabaseSync(join(home, "router-memory", "router-memory.sqlite"));
    try { return db.prepare("SELECT run,status FROM router_subscription_proposals ORDER BY run").all(); }
    finally { db.close(); }
  };
  const actual = Date.now;
  let now = day;
  Date.now = () => now;
  try {
    let events = create();
    await events.advance(signal);
    assert.equal(read().length, 10);
    midFailure = false;
    now += 11_000;
    await events.advance(signal);
    assert.equal(read().length, 64);
    assert.equal(store.facts.pending()[0].before, 87);
    store.close();
    store = openRouterMemory(home);
    events = create();
    secondPageFailure = true;
    await events.advance(signal);
    assert.deepEqual(pageReads, [undefined, undefined, 87]);
    assert.equal(read().length, 64);
    secondPageFailure = false;
    const action = store.saveAction(task.requestId, randomUUID(), "resume_task", "检查", false);
    assert.ok(store.startAction(action.requestId));
    store.finishAction(action.requestId, "unknown", "");
    const fact = { seq: 11, at: now, type: "result", changes: [{ table: "runs", key: "1", row: { lane: "task-" + task.dispatchId } }] };
    assert.ok(store.facts.ingest("hub", fact, "one"));
    assert.ok(store.facts.ingest("hub", fact, "one"));
    await events.advance(signal);
    assert.equal(pageReads.at(-1), undefined);
    assert.equal(read().length, 64);
    store.finishAction(action.requestId, "accepted", "known", 222, 222);
    now += 11_000;
    await events.advance(signal);
    await events.advance(signal);
    assert.equal(read().length, 128);
    store.archive(owner.id, true);
    await events.advance(signal);
    assert.equal(store.facts.pending().length, 0);
    const rows = read();
    assert.equal(rows.length, 150);
    assert.equal(new Set(rows.map(({ run }) => run)).size, 150);
    assert.ok(rows.slice(0, 22).every(({ status }) => status === "revoked"));
    assert.ok(rows.slice(22).every(({ status }) => status === "blocked"));
  } finally { Date.now = actual; store.close(); }
}));

test("Chinese mixed retrieval ranks older matches, respects dates, and returns explicit references first", (t) => sandbox(async (home) => {
  const { globalRecall } = await import("../server/router-global.ts");
  const store = openRouterMemory(home);
  try {
    const a = store.create("a", binding, "a");
    const b = store.create("b", binding, "b");
    store.rename(a.id, "AI 游戏");
    const original = Date.now;
    let game, phone, route;
    try {
      Date.now = () => +new Date(2026, 10, 2, 12);
      game = completed(store, a.id, "优化游戏角色自主决策系统", 1);
      phone = completed(store, b.id, "手机 Agent 中文界面开发", 2);
      route = completed(store, b.id, "中控台模型路由和 GitHub CI 验收", 3);
    } finally { Date.now = original; }
    const distractor = completed(store, b.id, "手机 Agent 打包和版本发布", 4);
    completed(store, a.id, "事件订阅及其他维护", 5);
    const memory = (message: string) => globalRecall(store, ["a", "b"], "", message, null,
      [{ ...catalog[0], name: "AI 游戏" }, { ...catalog[1], name: "手机 Agent" }], []).rows;
    const examples = [
      ["上次那个 NPC 自己思考的功能怎么样", game.requestId],
      ["手机 Agent 汉化进展", phone.requestId],
      ["模型选择和 GitHub 持续集成", route.requestId],
      ["2026-11-02 手机 Agent 中文界面", phone.requestId],
      ["看 T" + distractor.sequence + "，不是手机中文界面", distractor.requestId],
    ];
    for (const [query, expected] of examples) assert.equal(memory(query)[0]?.id, expected, query);
    assert.ok(memory("上次那个任务怎么样").length > 1, "ambiguous requests retain candidates");
    t.diagnostic("mixed Chinese retrieval Top-1 5/5 on five fixed fixtures, each also in Top-3");
  } finally { store.close(); }
}));

test("100-task statistics and pages exclude unavailable states, revoked sources and other projects", () => sandbox(async (home) => {
  const { taskPage } = await import("../server/router-global.ts");
  const store = openRouterMemory(home);
  try {
    const a = store.create("a", binding, "a");
    const b = store.create("b", binding, "b");
    store.setPolicy(a.id, "smart");
    const now = Date.now();
    const statuses = ["claimed", "queued", "approval", "review", "done"] as const;
    const rows = Array.from({ length: 100 }, (_, i) => completed(store, i < 75 ? a.id : b.id, "task " + i, i + 1));
    for (const [i, row] of rows.entries()) {
      if (i % 10 === 0) continue;
      const status = statuses[i % 5];
      store.facts.dirty(row.requestId, 3);
      const pending = store.facts.pending().find(({ task }) => task === row.requestId)!;
      store.facts.publish(row.requestId, pending.version, {
        eventId: i + 1, runId: i + 1, status, summary: "", approvals: status === "approval" ? [{ id: i + 1, title: "确认" }] : [],
        stage: i + 1, assistant: "", plan: "", finished: status === "done" ? now : null, updated: now,
      }, true);
    }
    const request = { type: "workflow_run.completed" as const, repo: "owner/repo", sha: "a".repeat(40), expires_in_hours: 1 };
    const source = { repo: request.repo, project: "a", secret: "fixture", enabled: 1, slow: 0, auto: 0, revision: "source-a", changed: now };
    store.events.saveSource(source, null);
    const row = rows[9];
    store.events.proposeSubscription(row.requestId, 10, 0, now, now, request, store.session(a.id)!.policyRevision,
      { status: "pending", source: source.revision });
    store.events.create(rows[8].requestId, request.repo, request.sha, now + 60000, store.session(a.id)!.policyRevision, {}, source.revision);
    store.events.create(rows[7].requestId, request.repo, request.sha, now + 5, store.session(a.id)!.policyRevision, {}, source.revision);
    const base = { projects: ["a"], identity: "hub", before: Number.MAX_SAFE_INTEGER, limit: 12 };
    assert.equal(taskPage(store, { ...base, projects: ["a", "b"] }, []).stats.total, 100);
    const page = taskPage(store, base, []);
    assert.equal(page.stats.total, 75);
    assert.equal(page.stats.unverified, 8);
    assert.equal(page.stats.completed, 15);
    assert.ok(page.stats.confirmationItems >= 16);
    assert.equal(page.items.length, 12);
    assert.ok(page.next);
    const [updatedBefore, before] = page.next!.split(":").map(Number);
    const next = taskPage(store, { ...base, updatedBefore, before }, []);
    assert.equal(next.stats.total, 75);
    assert.ok(next.items.every(({ id }) => !page.items.some((x) => x.id === id)));
    assert.equal(taskPage(store, { ...base, finishedSince: now, finishedBefore: now + 1 }, []).stats.total, 15);
    store.events.saveSource({ ...source, enabled: 0, revision: "revoked" }, source.revision);
    const revoked = taskPage(store, base, []);
    assert.equal(revoked.stats.event, 0);
    assert.equal(revoked.stats.confirmationItems, 15);
    const offline = taskPage(store, { ...base, identity: null }, []);
    assert.equal(offline.stats.unverified, 75);
    assert.equal(offline.stats.completed, 0);
  } finally { store.close(); }
}));

test("three confirmed operations recover after process termination; only missing work is submitted", () => sandbox(async (home) => {
  const { spawn } = await import("node:child_process");
  const { setTimeout: pause } = await import("node:timers/promises");
  const moduleUrl = new URL("../server/router-memory-store.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { randomUUID } from "node:crypto";
    const { openRouterMemory } = await import(process.argv[2]);
    const db = openRouterMemory(process.argv[1]);
    const projects = ["a","b","c"];
    const scope = "e".repeat(64);
    const record = db.create(null, null, null, projects);
    db.global.configure(record.id, projects, projects.map((id) => ({id,scope,identity:id})), true, 0);
    function makePlan(names, extra = () => ({})) {
      const request = randomUUID();
      const { entry } = db.begin(record.id, request, request, "seed", true);
      db.global.propose(record.id, request, entry.lease, 1, names.map((project) => ({
        project, objective: "核对 " + project, plan: "项目默认", profile: "default", planProof: "auto:" + "a".repeat(64), hubIdentity: "hub",
        input: { kind: "execute", project_ref: project, objective: "核对", needs_plan: false,
          requirements: { type: "coding", complexity: "simple", tools: [] } },
        ...extra(project)
      })));
      return request;
    }
    const unconfirmed = makePlan(["c"]);
    const invalid = makePlan(projects, (id) => id === "b" ? { hubIdentity: "different" } : id === "c" ? { planProof: "null" } : {});
    db.global.confirm(record.id, invalid, db.global.operations(invalid).map(({id}) => id));
    const request = makePlan(projects);
    const ops = db.global.operations(request);
    db.global.confirm(record.id, request, ops.map(({id}) => id));
    for (const [i, op] of ops.slice(0,2).entries()) {
      db.global.newOrigin(op, db.global.grant(record.id, op.data.project), "{}", "hub");
      db.startDispatch(op.id, 0);
      db.complete(op.id, i ? null : 11, i ? null : 111, null);
    }
    console.log(JSON.stringify({ id: record.id, request, unconfirmed, invalid, ops: ops.map(({id}) => id) }));
    setInterval(() => {}, 1000);
  `, home, moduleUrl], { stdio: ["ignore", "pipe", "inherit"] });
  const exit = new Promise((resolve) => child.once("exit", resolve));
  let output = "";
  for await (const part of child.stdout!) {
    output += part;
    if (output.includes("\n")) { child.kill("SIGKILL"); break; }
  }
  await exit;
  const { id, request, unconfirmed, invalid, ops } = JSON.parse(output) as {
    id: string; request: string; unconfirmed: string; invalid: string; ops: string[];
  };
  const prior = openRouterMemory(home);
  const lostKey = prior.turn(ops[1])!.dispatchId;
  prior.close();

  const submitted: string[] = [];
  const checked: string[] = [];
  const router = {
    memoryProject: async (id: string) => id === "a" ? "new-directory" : id,
    memoryTarget: async () => "hub",
    projects: async () => ({ projects: [...catalog, { id: "c", name: "c", scope: binding, rule: "c", executionRevisions: { default: "a".repeat(64) } }] }),
    memorySubmit: async (input: { projectId: string }, _signal: AbortSignal, _execution: unknown, _hub: string,
      authorize: () => Promise<unknown>, posting: () => void) => {
      await authorize(); posting(); submitted.push(input.projectId);
      return { action: "execute", eventId: 13, run: { id: 113 } };
    },
    memoryTask: async (link: { requestId: string; hubIdentity: string }) => {
      checked.push(link.requestId);
      assert.equal(link.hubIdentity, "hub");
      return link.requestId === lostKey ? { eventId: 12, runId: 112 } : null;
    },
  } as unknown as RouterHandler;
  const memory = createRouterMemory({ home, router, config: fixtureConfig, loadHub: offline, modelKeys: async () => [] });
  const path = "/api/router/conversations/" + id;
  const requestRoute = (method: string, suffix = "", body = {}) =>
    memory.route(method, new URL("http://localhost" + path + suffix), body, new AbortController().signal);
  try {
    memory.start();
    for (let i = 0; i < 40 && (!submitted.length || !checked.includes(lostKey)); i++) await pause(125);
    assert.deepEqual(submitted, ["c"]);
    assert.equal(checked.filter((key) => key === lostKey).length, 1);
    const acknowledgments = await Promise.all([
      requestRoute("POST", "/coordinate/" + request),
      requestRoute("POST", "/coordinate/" + request, { selected: ops }),
    ]) as { operations: { status: string }[] }[];
    assert.ok(acknowledgments.every(({ operations }) => operations.every(({ status }) => status === "accepted")));
    assert.deepEqual(submitted, ["c"]);
    const conversation = await requestRoute("GET") as { turns: { requestId: string; operations?: { status: string }[] }[] };
    assert.equal(conversation.turns.find((x) => x.requestId === unconfirmed)?.operations?.[0].status, "proposed");
    const blocked = conversation.turns.find((x) => x.requestId === invalid)?.operations;
    assert.deepEqual(blocked?.map(({ status }) => status), ["blocked", "blocked", "blocked"]);
    assert.match(JSON.stringify(blocked), /目录身份已更改.*中台身份已变更.*执行方案已变更/);
  } finally { await memory.close(); }
}));
