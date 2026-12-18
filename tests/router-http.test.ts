// Requests with a local session must route through the real hub with separate event lanes and stable deduplication.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { loadHub } from "../server/hub.ts";
import { routerConfig } from "../server/router.ts";
import { parseRouterRules } from "../server/router-rule-config.ts";
import { rulesRevision } from "../agent-autoloop/protocol/rules.ts";
import { hubClient } from "../agent-autoloop/protocol/client.ts";

const home = await mkdtemp(join(tmpdir(), "autoloop-router-test-"));
process.env.AGENT_AUTOLOOP_HOME = home;
process.env.AGENT_AUTOLOOP_RULES = join(home, "rules.json");
// Set the fixture paths before loading any module that can import the bundled host.
const { createConsole } = await import("../server/proxy.ts");
const { createRouter } = await import("../server/router-dispatch.ts");
const codexHome = join(home, "codex");
process.env.CODEX_HOME = codexHome;
await mkdir(codexHome);
const rule = { name: "ai-router", when: { source: "workstation", types: ["router.task.*"] }, to: "lab", cwd: home, prompt: "测试。", parallel: 1 };
const rules = { sources: { workstation: { name: "工作站" }, other: { name: "其他来源" } }, agents: {
  lab: { name: "试验", use: "command", command: ["node", "--version"], worker: "offline-worker" },
}, channels: {}, rules: [rule] };
await writeFile(process.env.AGENT_AUTOLOOP_RULES, JSON.stringify(rules));
const hubRuntime = await import("../agent-autoloop/host/runtime.ts");
const { serve } = await import("../agent-autoloop/host/http.ts");
const hub = serve(0);
const owner = hubRuntime.addKey("owner", "owner");
const source = hubRuntime.addKey("source", "workstation");
const modelKey = "router-test-provider-key";
let modelCalls = 0;
const model = createServer(async (req, res) => {
  modelCalls++;
  assert.equal(req.headers.authorization, "Bearer " + modelKey);
  assert.equal(req.url, "/v1/chat/completions");
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString();
  assert.ok(!raw.includes(owner) && !raw.includes(source) && !raw.includes(modelKey));
  const [system, { content: message }] = JSON.parse(raw).messages;
  const useProfiles = system.content.includes("允许的执行档位：fast");
  const profile = message.includes("无权档位") ? "arbitrary-model" : message.includes("重构") ? "strong" : "fast";
  const named = message.startsWith("方案测试") || message.startsWith("飞书测试");
  const requirements = message.includes("研究") ? { type: "research", tools: [], complexity: "complex" }
    : message.includes("浏览器") ? { type: "operation", tools: ["browser_use"], complexity: "simple" }
      : { type: "coding", tools: [], complexity: "simple" };
  const decision = message === "你好" || message === "检查模型回应" ? {
    action: "reply", needs_plan: false, answer: message === "你好" ? "你好，有什么可以帮你？" : modelKey + " " + source,
  } : { action: "execute", needs_plan: message.includes("重构") || message.includes("简单但要规划"), answer: "",
    ...(useProfiles && { execution_profile: profile }), ...(named && { requirements }),
  };
  res.end(JSON.stringify({ choices: [{ message: { content: message === "非法" ? "bad json" : JSON.stringify(decision) } }] }));
});
function address(server: Server) { return "http://127.0.0.1:" + (server.address() as AddressInfo).port; }
let base: string, hubUrl: string, cookie: string, csrf: string, consoleServer: Server;
let key = modelKey;
const options = { loadHub, config: async () => routerConfig({
  AUTOLOOP_ROUTER_ENABLED: "true", AUTOLOOP_ROUTER_API_KEY: key,
  AUTOLOOP_ROUTER_BASE_URL: address(model) + "/v1", AUTOLOOP_ROUTER_MODEL: "fixture-model",
}) };
before(async () => {
  if (!hub.listening) await once(hub, "listening");
  hubUrl = address(hub);
  await writeFile(join(home, "config.json"), JSON.stringify({ url: hubUrl, owner, source: { name: "workstation", key: source } }));
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  consoleServer = createConsole({ loadHub, router: createRouter(options) });
  await new Promise<void>((resolve) => consoleServer.listen(0, "127.0.0.1", resolve));
  base = address(consoleServer);
  const session = await fetch(base + "/api/session");
  cookie = session.headers.get("set-cookie")!.split(";")[0];
  csrf = (await session.json()).csrf;
});
after(async () => {
  for (const server of [consoleServer, model, hub]) {
    if (!server?.listening) continue;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  hubRuntime.db.close();
  await rm(home, { recursive: true, force: true });
});

const post = (message: string, requestId = randomUUID(), headers: Record<string, string> = { cookie, "x-console-csrf": csrf }) =>
  fetch(base + "/api/router/message", {
    method: "POST", headers: { origin: base, "content-type": "application/json", ...headers }, body: JSON.stringify({ message, requestId }),
  });
const state = () => hubRuntime.stateOf();
const routerRuns = () => state().runs.filter((run) => run.rule === "ai-router");

test("missing session, invalid CSRF and foreign origins never reach the model", async () => {
  assert.equal((await post("你好", randomUUID(), {})).status, 401);
  assert.equal((await post("你好", randomUUID(), { cookie })).status, 403);
  assert.equal((await post("你好", randomUUID(), { cookie, "x-console-csrf": csrf, origin: "https://another.invalid" })).status, 403);
  assert.equal(modelCalls, 0);
  assert.equal((await fetch(base + "/api/feishu/status")).status, 401);
  assert.deepEqual(await fetch(base + "/api/feishu/status", { headers: { cookie } }).then((response) => response.json()),
    { entry: "disabled", receive: "unverified", error: null });
});

test("retiring the built-in workspace requires its current scope and prevents direct dispatch", async () => {
  const headers = { cookie, origin: base, "content-type": "application/json", "x-console-csrf": csrf };
  const list = async () => (await (await fetch(base + "/api/router/projects", { headers })).json()).projects;
  const send = (path: string, body: object) => fetch(base + "/api/router/" + path, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  const file = process.env.AGENT_AUTOLOOP_RULES!;
  const original = await readFile(file, "utf8");
  const { scope } = (await list()).find((p: { id: string }) => p.id === "default");
  const retire = (scope: string) => send("projects/remove", { projectId: "default", scope });
  try {
    assert.equal((await retire("stale")).status, 409);
    assert.equal((await retire(scope)).status, 200);
    assert.equal((await retire(scope)).status, 200);
    assert.ok(!(await list()).some((p: { id: string }) => p.id === "default"));
    const result = await send("task", { requestId: randomUUID(), projectId: "default", needsPlan: false, message: "已移除" });
    assert.equal(result.status, 409);
    assert.match((await result.json()).error, /移除/);
    assert.equal(await readFile(file, "utf8"), original);
    assert.equal(routerRuns().length, 0);
  } finally { await rm(file + ".router-projects.json", { force: true }); }
});

test("model options expose only distinct visible model IDs from the local Codex cache", async () => {
  const endpoint = base + "/api/router/model-options";
  const fetchOptions = () => fetch(endpoint, { headers: { cookie } });
  assert.equal((await fetch(endpoint)).status, 401);
  assert.deepEqual(await (await fetchOptions()).json(), { models: [] });

  const file = join(codexHome, "models_cache.json");
  await writeFile(file, JSON.stringify({
    identity: { token: owner },
    models: [
      { visibility: "list", slug: "available-model", display_name: source },
      { visibility: "list", slug: "available-model" },
      { visibility: "hide", slug: "hidden-model" },
      { visibility: "list", slug: "--config" },
      { visibility: "list", slug: source },
      { visibility: "list", slug: "provider/other-model" },
    ],
  }));
  assert.deepEqual(await (await fetchOptions()).json(), { models: ["available-model", "provider/other-model"] });
  await writeFile(file, "{invalid");
  assert.deepEqual(await (await fetchOptions()).json(), { models: [] });
});

test("direct replies and invalid model decisions do not create hub events", async () => {
  const before = state().seq;
  const chat = await post("你好");
  assert.equal(chat.status, 200);
  assert.deepEqual(await chat.json(), { action: "reply", needs_plan: false, answer: "你好，有什么可以帮你？" });
  assert.equal((await post("非法")).status, 502);
  assert.equal(state().seq, before);
  assert.deepEqual(routerRuns(), []);
});

test("simple and complex requests create independently deduplicated runs while the worker is offline", async () => {
  const requestId = randomUUID();
  const simple = await (await post("帮我修改 README 中的错别字", requestId)).json();
  const before = modelCalls;
  const again = await (await post("帮我修改 README 中的错别字", requestId)).json();
  assert.equal(modelCalls, before);
  assert.deepEqual(again, simple);
  const restarted = createRouter(options);
  assert.deepEqual(await restarted({ requestId, message: "帮我修改 README 中的错别字" }, new AbortController().signal), simple);
  const complex = await (await post("帮我重构调度模块并测试")).json();
  assert.equal(simple.status, "submitted");
  assert.equal(simple.needs_plan, false);
  assert.equal(complex.needs_plan, true);
  assert.equal(simple.run.state, "queued");
  assert.equal(complex.run.state, "queued");
  assert.notEqual(complex.eventId, simple.eventId);
  assert.notEqual(complex.run.id, simple.run.id);
  const runs = routerRuns();
  const first = runs.find((run) => run.id === simple.run.id)!;
  const second = runs.find((run) => run.id === complex.run.id)!;
  assert.deepEqual([first.events[0].type, second.events[0].type], ["router.task.direct", "router.task.plan"]);
  assert.equal(first.events[0].subject, "task-" + requestId);
  assert.equal(runs.length, 2);
  assert.equal((await post("另一条消息", requestId)).status, 409);
  assert.equal(state().agents[0].online, false);
});

test("the registered worker can claim both Router runs and receives the planning event in its job", async () => {
  const key = hubRuntime.addKey("worker", "offline-worker");
  const worker = hubClient(hubUrl, key);
  for (const [index, run] of [...routerRuns()].reverse().entries()) {
    const { job } = await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true });
    assert.equal(job.run, run.id);
    assert.equal(job.context.events[0].type, index === 0 ? "router.task.direct" : "router.task.plan");
    assert.equal(routerRuns().find(({ id }) => id === run.id)?.state, "claimed");
    assert.equal(state().agents[0].online, true);
    await worker.result(job.run, job.token, { outcome: "done", summary: "已验收领取" });
  }
});

test("a paused event is recorded for replay without claiming that work started", async () => {
  hubRuntime.execute("pauseRule", ["ai-router", "owner", {}]);
  const request = randomUUID();
  const paused = await (await post("修改 README", request)).json();
  assert.equal(paused.status, "paused");
  assert.equal(paused.run, null);
  assert.ok(paused.eventId > 0);
  const { paused: { since } } = hubRuntime.execute("resumeRule", ["ai-router"]);
  const replay = () => fetch(hubUrl + "/v1/rules/ai-router/replay", {
    method: "POST", headers: { authorization: "Bearer " + owner, "content-type": "application/json" },
    body: JSON.stringify({ since }),
  });
  const result = await (await replay()).json();
  assert.deepEqual(result.events, [paused.eventId]);
  assert.deepEqual((await (await replay()).json()).runs, []);
  const run = result.runs[0];
  const task = await fetch(hubUrl + "/v1/runs/" + run + "/task?anchor=" + paused.eventId + "&anchorKey=router-" + request + "&reports=1",
    { headers: { authorization: "Bearer " + owner } });
  assert.equal(task.status, 200);
  assert.equal((await task.json()).stage.id, run);
  const history = await fetch(base + "/api/runs/" + run + "/why?view=router", { headers: { cookie } });
  assert.equal((await history.json()).message, "修改 README");
  hubRuntime.execute("cancel", [run]);
});

test("replay rejects an edited Router assignment over HTTP and retains the original paused event", async () => {
  const disk = process.env.AGENT_AUTOLOOP_RULES!;
  const saved = await readFile(disk, "utf8");
  const headers = { authorization: "Bearer " + owner, "content-type": "application/json" };
  hubRuntime.execute("pauseRule", ["ai-router", "owner", {}]);
  const paused = await (await post("修改 README")).json();
  const { paused: { since } } = hubRuntime.execute("resumeRule", ["ai-router"]);
  try {
    const edited = JSON.parse(saved);
    edited.agents.lab.worker = "other-worker";
    await writeFile(disk, JSON.stringify(edited));
    assert.deepEqual(hubRuntime.reloadRules(), {});
    const response = await fetch(hubUrl + "/v1/rules/ai-router/replay", {
      method: "POST", headers, body: JSON.stringify({ since }),
    });
    assert.equal(response.status, 409);
    assert.match(await response.text(), /重新提交/);
    const outcome = await fetch(hubUrl + "/v1/events/" + paused.eventId, { headers: { authorization: "Bearer " + source } });
    const event = await outcome.json();
    assert.equal(event.event, paused.eventId);
    assert.deepEqual(event.paused, ["ai-router"]);
    assert.deepEqual(event.runs, []);
  } finally {
    await writeFile(disk, saved);
    hubRuntime.reloadRules();
  }
});

test("bad disk rules stop execution before the event is recorded", async () => {
  const disk = process.env.AGENT_AUTOLOOP_RULES!;
  for (const [badRules, message] of [
    [[], /缺少 ai-router/],
    [[{ ...rule, when: { ...rule.when, source: "other" } }], /source\.name/],
    [[{ ...rule, when: { ...rule.when, types: ["router.task.direct"] } }], /router\.task\.plan/],
    [[{ ...rule, to: "missing" }], /已登记的 Agent/],
    [[rule, { ...rule, name: "generic-event", when: { source: "workstation", types: ["*"] } }], /其他规则/],
    [[{ ...rule, parallel: 2 }], /parallel: 1/],
  ] as const) {
    await writeFile(disk, JSON.stringify({ ...rules, rules: badRules }));
    hubRuntime.reloadRules();
    const events = state().sources.find(({ id }) => id === "workstation")?.events;
    const response = await post("修改一个错字");
    assert.ok(response.status >= 400);
    assert.match((await response.json()).error, message);
    assert.equal(state().sources.find(({ id }) => id === "workstation")?.events, events);
  }
  await writeFile(disk, JSON.stringify(rules));
  hubRuntime.reloadRules();
});

test("a missing or differently configured live rule cannot pass disk validation", async () => {
  const activeFile = process.env.AGENT_AUTOLOOP_RULES!;
  const alternate = join(home, "console-rules.json");
  for (const active of [
    { ...rules, rules: [] },
    { ...rules, rules: [{ ...rule, parallel: 2 }] },
  ]) {
    await writeFile(activeFile, JSON.stringify(active));
    await writeFile(alternate, JSON.stringify(rules));
    hubRuntime.reloadRules();
    const seq = state().seq;
    process.env.AGENT_AUTOLOOP_RULES = alternate;
    try {
      const response = await post("修改一个错字");
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, /中台.*生效/);
    } finally { process.env.AGENT_AUTOLOOP_RULES = activeFile; }
    assert.equal(state().seq, seq);
  }
  await writeFile(activeFile, JSON.stringify(rules));
  hubRuntime.reloadRules();
});

test("a Source key assigned to another source cannot create an event", async () => {
  const config = join(home, "config.json");
  const other = hubRuntime.addKey("source", "other");
  await writeFile(config, JSON.stringify({ url: hubUrl, owner, source: { name: "workstation", key: other } }));
  const seq = state().seq;
  try {
    const response = await post("修改一个错字");
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /凭据.*来源/);
    assert.equal(state().seq, seq);
  } finally {
    await writeFile(config, JSON.stringify({ url: hubUrl, owner, source: { name: "workstation", key: source } }));
  }
});

test("a guarded event with a stale rule revision is rejected without recording it", async () => {
  const { rulesRevision } = await hubClient(hubUrl, owner).state();
  const disk = process.env.AGENT_AUTOLOOP_RULES!;
  await writeFile(disk, JSON.stringify({ ...rules, rules: [] }));
  hubRuntime.reloadRules();
  const seq = state().seq;
  try {
    const result = await fetch(hubUrl + "/v1/events", {
      method: "POST", headers: { authorization: "Bearer " + source, "content-type": "application/json",
        "x-autoloop-source": "workstation", "x-autoloop-rules-revision": rulesRevision },
      body: JSON.stringify({ id: randomUUID(), type: "router.task.direct" }),
    });
    assert.equal(result.status, 409);
    assert.equal(state().seq, seq);
  } finally {
    await writeFile(disk, JSON.stringify(rules));
    hubRuntime.reloadRules();
  }
});

test("credentials cannot enter model inputs or leak through returned answers and errors", async () => {
  const before = modelCalls;
  assert.equal((await post("这段凭据 " + source)).status, 400);
  assert.equal(modelCalls, before);
  const reply = await (await post("检查模型回应")).text();
  assert.ok(reply.includes("[已隐藏]"));
  for (const value of [modelKey, source, owner]) assert.ok(!reply.includes(value));
  key = "";
  const error = await post("你好");
  assert.equal(error.status, 503);
  assert.match(await error.text(), /AUTOLOOP_ROUTER_API_KEY/);
});

test("project discovery, dispatch and restart recovery preserve project and planning isolation", async () => {
  const added = { ...rule, name: "ai-project-game-box", cwd: join(home, "game-box"), when: {
    source: "workstation", types: ["router.project.game-box.direct", "router.project.game-box.plan"],
  }};
  await mkdir(added.cwd);
  const file = process.env.AGENT_AUTOLOOP_RULES!;
  const save = async (configured: typeof rules) => {
    await writeFile(file, JSON.stringify(configured));
    assert.deepEqual(hubRuntime.reloadRules(), {});
  };
  await save({ ...rules, rules: [rule, added] });
  const headers = { cookie, origin: base, "content-type": "application/json", "x-console-csrf": csrf };
  const projects = () => fetch(base + "/api/router/projects", { headers }).then(r => r.json());
  const submit = (body: object, path = "task", requestHeaders = headers) => fetch(base + "/api/router/" + path, {
    method: "POST", headers: requestHeaders, body: JSON.stringify(body),
  });
  assert.equal((await fetch(base + "/api/router/projects")).status, 401);
  assert.deepEqual((await projects()).projects.map((project: { id: string; error?: string }) => [project.id, project.error]), [
    ["default", undefined], ["game-box", undefined],
  ]);

  const direct = { requestId: randomUUID(), projectId: "default", message: "检查默认项目", needsPlan: false };
  const plan = { requestId: randomUUID(), projectId: "game-box", message: "检查另一个项目", needsPlan: true };
  const before = modelCalls;
  assert.equal((await submit(plan, "task", { ...headers, "x-console-csrf": "" })).status, 403);
  const a = await (await submit(direct)).json();
  const b = await (await submit(plan)).json();
  assert.equal(a.status, "submitted", JSON.stringify(a));
  assert.equal(b.status, "submitted", JSON.stringify(b));
  assert.equal(a.run.state, "queued");
  assert.equal(b.run.state, "queued");
  assert.equal(modelCalls, before);
  assert.notEqual(a.run.id, b.run.id);
  assert.equal(key, "");

  const restarted = createRouter(options);
  const signal = new AbortController().signal;
  await rm(join(home, "router-requests", plan.requestId + ".event.json"));
  process.env.AGENT_AUTOLOOP_RULES = join(home, "unavailable.json");
  try { assert.deepEqual(await restarted(plan, signal, "direct"), b); }
  finally { process.env.AGENT_AUTOLOOP_RULES = file; }
  await assert.rejects(restarted({ ...plan, projectId: "default" }, signal, "direct"), { status: 409 });
  await assert.rejects(restarted({ ...plan, needsPlan: false }, signal, "direct"), { status: 409 });
  await assert.rejects(restarted({ requestId: plan.requestId, projectId: plan.projectId, message: plan.message }, signal), { status: 409 });

  key = modelKey;
  try {
    const eventCount = state().sources[0].events;
    const reply = await (await submit({ requestId: randomUUID(), projectId: "game-box", message: "你好" }, "message")).json();
    assert.equal(reply.action, "reply");
    assert.equal(state().sources[0].events, eventCount);
    const c = await (await submit({ requestId: randomUUID(), projectId: "game-box", message: "修改说明" }, "message")).json();
    assert.equal(c.status, "submitted", JSON.stringify(c));
    const worker = hubClient(hubUrl, hubRuntime.addKey("worker", "offline-worker"));
    for (const [result, cwd, type] of [
      [a, home, "router.task.direct"],
      [b, added.cwd, "router.project.game-box.plan"],
      [c, added.cwd, "router.project.game-box.direct"],
    ]) {
      const { job } = await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true });
      assert.equal(job.run, result.run.id);
      assert.equal(job.rule.cwd, cwd);
      assert.equal(job.context.events[0].type, type);
      await worker.result(job.run, job.token, { outcome: "done" });
    }
    const historyUrl = base + "/api/runs/" + b.run.id + "/why?view=router";
    assert.equal((await fetch(historyUrl)).status, 401);
    const history = await fetch(historyUrl, { headers: { cookie } }).then((response) => response.json());
    assert.equal(history.projectId, "game-box");
    assert.equal(history.message, plan.message);
    assert.equal(history.run.state, "done");
    assert.equal(history.execution.agent, "lab");
    assert.equal(history.needsPlan, true);
    assert.equal(history.projectScope, (await projects()).projects.find(({ id }: { id: string }) => id === "game-box").scope);
    await save({ ...rules, rules: [rule, { ...added, cwd: codexHome }] });
    assert.notEqual(history.projectScope, (await projects()).projects.find(({ id }: { id: string }) => id === "game-box").scope);
    const beforeMovedSubmit = state().sources[0].events;
    const wrongDirectory = await submit({ ...plan, requestId: randomUUID(), projectScope: history.projectScope });
    assert.equal(wrongDirectory.status, 409);
    assert.match((await wrongDirectory.json()).error, /项目目录已变更/);
    assert.equal(state().sources[0].events, beforeMovedSubmit);
    assert.deepEqual(await fetch(historyUrl, { headers: { cookie } }).then((response) => response.json()), history);
    await save({ ...rules, rules: [rule, added] });

    const beforeFailures = state().sources[0].events;
    for (const patch of [{ projectId: "../game-box" }, { projectId: "missing" }, { cwd: home }, { needsPlan: "true" }]) {
      assert.ok((await submit({ ...plan, requestId: randomUUID(), ...patch })).status >= 400);
    }
    const invalidProjects: [typeof rule[], RegExp][] = [
      [[rule, { ...added, cwd: join(home, "missing") }], /工作目录/],
      [[{ ...rule, when: { ...rule.when, types: ["router.*"] } }, added], /其他规则/],
    ];
    for (const [badRules, error] of invalidProjects) {
      await save({ ...rules, rules: badRules });
      assert.match((await projects()).projects.find((project: { id: string }) => project.id === "game-box").error, error);
      assert.match((await (await submit({ ...plan, requestId: randomUUID() })).json()).error, error);
    }
    const stale = join(home, "stale.json");
    await writeFile(stale, JSON.stringify({ ...rules, rules: [rule, added] }));
    process.env.AGENT_AUTOLOOP_RULES = stale;
    try { assert.match((await (await submit({ ...plan, requestId: randomUUID() })).json()).error, /中台当前生效/); }
    finally { process.env.AGENT_AUTOLOOP_RULES = file; }
    assert.equal(state().sources[0].events, beforeFailures);
  } finally { await save(rules); }
});

test("web projects load into the Hub, execute through registered agents and retire without removing records", async () => {
  const workspace = await mkdtemp(join(process.platform === "win32" ? homedir() : tmpdir(), "router-managed-projects-"));
  const directory = join(workspace, "existing");
  await mkdir(directory);
  const marker = join(directory, "keep.txt");
  await writeFile(marker, "保留工程");
  const file = process.env.AGENT_AUTOLOOP_RULES!;
  const original = await readFile(file, "utf8");
  const originalMode = (await stat(file)).mode & 0o777;
  const list = () => fetch(base + "/api/router/projects", { headers: { cookie } }).then(r => r.json());
  const headers = { cookie, origin: base, "content-type": "application/json", "x-console-csrf": csrf };
  const send = (path: string, body: object, requestHeaders = headers) => fetch(base + "/api/router/" + path, {
    method: "POST", headers: requestHeaders, body: JSON.stringify(body),
  });
  const create = { name: "Game Box 扩展", directory, agentId: "lab" };
  key = "";
  const before = modelCalls;
  try {
    const unauth = await fetch(base + "/api/router/project-options");
    assert.equal(unauth.status, 401);
    const choices = await fetch(base + "/api/router/project-options", { headers: { cookie } }).then(r => r.json());
    assert.deepEqual(choices.agents, [{ id: "lab", name: "试验" }]);
    assert.equal((await send("projects", create, { ...headers, "x-console-csrf": "" })).status, 403);
    assert.equal((await send("projects/remove", { projectId: "default" })).status, 400);
    for (const patch of [
      { directory: "relative" }, { directory: join(workspace, "missing") }, { directory: directory + "/../existing" },
      { agentId: "other" }, { name: " " },
    ]) assert.equal((await send("projects", { ...create, ...patch })).status, 400);
    const link = join(workspace, "system");
    await symlink(process.platform === "win32" ? process.env.SystemRoot! : "/etc", link, "junction");
    assert.equal((await send("projects", { ...create, directory: link })).status, 400);
    assert.equal(await readFile(file, "utf8"), original);

    const duplicate = { ...create, name: "并发项目" };
    const [made, other, also] = await Promise.all([
      send("projects", create), send("projects", duplicate), send("projects", duplicate),
    ]);
    assert.equal(made.status, 200, JSON.stringify(await made.clone().json()));
    assert.deepEqual([other.status, also.status].sort(), [200, 409]);
    const { projectId } = await made.json();
    assert.equal(projectId, "game-box");
    assert.equal((await send("projects", { ...create, name: "Game Box" })).status, 409);
    const current = await readFile(file, "utf8");
    const blob = JSON.parse(current);
    assert.deepEqual(blob.rules[0], JSON.parse(original).rules[0]);
    assert.equal(blob.rules.length, 3);
    const registered = blob.rules.find((rule: { name: string }) => rule.name === "ai-project-game-box");
    assert.equal(registered.cwd, await realpath(directory));
    assert.equal(registered.to, "lab");
    assert.equal(registered.when.source, "workstation");
    assert.equal((await stat(file)).mode & 0o777, originalMode);
    assert.equal(state().rulesRevision, rulesRevision(parseRouterRules(current)));
    assert.ok((await list()).projects.some((p: { id: string; name: string }) => p.id === projectId && p.name === create.name));

    const task = { requestId: randomUUID(), projectId, message: "检查新项目", needsPlan: false };
    const queued = await (await send("task", task)).json();
    assert.ok(queued.run && queued.run.state === "queued", JSON.stringify(queued));
    const remove = () => send("projects/remove", { projectId });
    assert.match((await (await remove()).json()).error, /1 个未完成任务/);
    const worker = hubClient(hubUrl, hubRuntime.addKey("worker", "offline-worker"));
    const claim = async () => (await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true })).job;
    const job = await claim();
    assert.equal(job.run, queued.run.id);
    assert.equal(job.rule.cwd, await realpath(directory));
    assert.match((await (await remove()).json()).error, /1 个未完成任务/);
    await worker.result(job.run, job.token, { outcome: "done", summary: "验收通过", ask: [
      { title: "确认", text: "继续吗", options: ["继续", "停止"] }
    ] });
    assert.match((await (await remove()).json()).error, /1 个待回答审批/);
    const ownerClient = hubClient(hubUrl, owner);
    const card = state().cards.find((card) => card.rule === registered.name)!;
    await ownerClient.answer(card.id, { choice: 0 });
    const follow = await claim();
    assert.equal(follow.rule.name, registered.name);
    await worker.result(follow.run, follow.token, { outcome: "done", later: [{
      key: "project-review", at: new Date(Date.now() + 3600_000).toISOString(), about: "稍后复查"
    }] });
    assert.match((await (await remove()).json()).error, /1 个待复查事项/);
    // Fire the review timer with the fixture clock.
    const future = Date.now() + 3601_000;
    hubRuntime.tick(future);
    const due = hubRuntime.execute("claimNext", ["offline-worker", randomUUID()], future + 1);
    assert.equal(due.rule.name, registered.name);
    hubRuntime.execute("finish", [due.run, due.token, { outcome: "done" }], future + 2);
    assert.equal((await remove()).status, 200);
    assert.ok(!(await list()).projects.some((p: { id: string }) => p.id === projectId));
    assert.equal(await readFile(file, "utf8"), current);
    assert.equal(await readFile(marker, "utf8"), "保留工程");
    assert.equal((await send("task", { ...task, requestId: randomUUID() })).status, 409);
    assert.equal((await (await send("task", task)).json()).run.id, job.run);
    assert.ok((await ownerClient.why(job.run)).length > 0);

    const manual = JSON.parse(current);
    manual.rules.push({ ...registered, name: "catch-other", when: { source: "workstation", types: ["router.project.conflict.*"] } });
    await writeFile(file, JSON.stringify(manual));
    assert.deepEqual(hubRuntime.reloadRules(), {});
    const overlap = await send("projects", { ...create, name: "Conflict" });
    assert.equal(overlap.status, 409);
    assert.match((await overlap.json()).error, /其他规则/);
    assert.equal((await send("projects/remove", { projectId: "catch-other" })).status, 409);
    const alternate = join(home, "unwatched-rules.json");
    await writeFile(alternate, JSON.stringify(manual));
    process.env.AGENT_AUTOLOOP_RULES = alternate;
    try {
      const unconfirmed = await send("projects", { ...create, name: "Reload Proof" });
      assert.equal(unconfirmed.status, 503);
      assert.match((await unconfirmed.json()).error, /已保存，但未能确认中台加载/);
      assert.ok(JSON.parse(await readFile(alternate, "utf8")).rules.some((r: { name: string }) => r.name === "ai-project-reload-proof"));
      assert.ok(!state().lines.some((r) => r.name === "ai-project-reload-proof"));
    } finally { process.env.AGENT_AUTOLOOP_RULES = file; }
    assert.equal(modelCalls, before);
  } finally {
    await writeFile(file, original);
    hubRuntime.reloadRules();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("versioned profiles reach the Worker with the selected model, effort and project directory", async () => {
  const disk = process.env.AGENT_AUTOLOOP_RULES!;
  const original = await readFile(disk, "utf8");
  const config = JSON.parse(original);
  const project = { ...rule, to: "profile-codex" };
  config.rules = [project];
  config.agents["profile-codex"] = { name: "Codex", use: "codex", worker: "profile-worker", access: "read", maxActive: 1 };
  await writeFile(disk, JSON.stringify(config));
  hubRuntime.reloadRules();
  const previousKey = key;
  key = "";
  const headers = { cookie, origin: base, "content-type": "application/json", "x-console-csrf": csrf };
  const api = (path: string, body?: object) => fetch(base + "/api/router/" + path, {
    headers, ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  const save = (profile: string, model: string, effort: string) => api("projects/profile", { projectId: "default", profile, model, effort });
  const dispatch = (executionProfile: string, needsPlan: boolean, requestId = randomUUID()) =>
    api("task", { projectId: "default", requestId, executionProfile, needsPlan, message: "验证执行参数" });
  try {
    const missing = await (await api("agent-models")).json();
    assert.equal(missing.agents["profile-codex"].model, null);
    assert.equal(missing.agents["profile-codex"].effort, null);
    assert.equal((await dispatch("fast", false)).status, 409);
    assert.equal((await dispatch("auto", false)).status, 400);
    assert.equal((await api("task", { projectId: "default", requestId: randomUUID(), executionProfile: null, needsPlan: false, message: "校验档位" })).status, 400);
    assert.equal((await save("fast", "--config", "low")).status, 400);
    assert.equal((await save("fast", "verified-fast", "turbo")).status, 400);
    assert.equal((await save("strong", "verified-strong", "high")).status, 200);
    assert.equal((await save("fast", "verified-fast", "low")).status, 200);
    const list = await (await api("projects")).json();
    assert.equal(list.projects[0].profiles.fast.model, "verified-fast");
    assert.equal(state().ruleExecutionOverrides, true);
    const current = await readFile(disk, "utf8");
    const overlapping = JSON.parse(current);
    overlapping.rules.push({ ...project, name: "profile-catch-all", when: { source: "workstation", types: ["router.profile.*"] } });
    await writeFile(disk, JSON.stringify(overlapping));
    hubRuntime.reloadRules();
    assert.equal((await save("fast", "verified-fast", "low")).status, 409);
    assert.equal((await dispatch("fast", false)).status, 409);
    await writeFile(disk, current);
    hubRuntime.reloadRules();

    const id = randomUUID();
    const calls = modelCalls;
    const fast = await (await dispatch("fast", true, id)).json();
    const strong = await (await dispatch("strong", false)).json();
    assert.equal(modelCalls, calls);
    assert.equal(fast.execution.model, "verified-fast");
    assert.equal(strong.execution.effort, "high");
    assert.equal((await dispatch("strong", true, id)).status, 409);
    assert.equal((await save("fast", "updated-fast", "medium")).status, 200);
    assert.deepEqual(JSON.parse(await readFile(disk, "utf8")).agents, config.agents);
    const retry = await createRouter(options)({ projectId: "default", requestId: id, executionProfile: "fast", needsPlan: true, message: "验证执行参数" }, new AbortController().signal, "direct");
    assert.deepEqual(retry, fast);
    const worker = hubClient(hubUrl, hubRuntime.addKey("worker", "profile-worker"));
    for (const [result, model, effort, suffix] of [[fast, "verified-fast", "low", ".plan"], [strong, "verified-strong", "high", ".direct"]]) {
      const { job } = await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true });
      assert.equal(job.run, result.run.id);
      assert.equal(job.agent.id, "profile-codex");
      assert.equal(job.agent.model, model);
      assert.equal(job.agent.effort, effort);
      assert.equal(job.agent.access, "read");
      assert.equal(job.rule.cwd, project.cwd);
      assert.ok(job.context.events[0].type.endsWith(suffix));
      if (result === fast) {
        const concurrent = await worker.work({ claim: randomUUID(), wait: 0, running: [job.run], capacity: true });
        assert.ok(!concurrent.job);
      }
      await worker.result(job.run, job.token, { outcome: "done" });
    }

    const queued = await (await dispatch("strong", true)).json();
    const ownerClient = hubClient(hubUrl, owner);
    await ownerClient.cancel(queued.run.id);
    assert.equal(state().runs.find(({ id }) => id === queued.run.id)?.state, "cancelled");
    assert.ok((await ownerClient.why(queued.run.id)).length > 0);

    key = modelKey;
    const auto = (message: string, executionProfile = "auto", requestId = randomUUID()) =>
      api("message", { projectId: "default", requestId, executionProfile, message });
    const beforeInvalid = state().seq;
    assert.equal((await auto("无权档位")).status, 502);
    assert.equal(state().seq, beforeInvalid);
    for (const [message, choice, expected, model, effort, plan] of [
      ["检查 README", "auto", "fast", "updated-fast", "medium", false],
      ["简单但要规划", "auto", "fast", "updated-fast", "medium", true],
      ["分析并重构模块", "auto", "strong", "verified-strong", "high", true],
      ["分析并重构模块", "fast", "fast", "updated-fast", "medium", true],
    ] as const) {
      const requestId = randomUUID();
      const before = modelCalls;
      const response = await auto(message, choice, requestId);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.execution_profile, expected);
      assert.equal(result.needs_plan, plan);
      assert.equal((await (await auto(message, choice, requestId)).json()).run.id, result.run.id);
      assert.equal(modelCalls, before + 1);
      const { job } = await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true });
      assert.equal(job.run, result.run.id);
      assert.equal(job.agent.model, model);
      assert.equal(job.agent.effort, effort);
      assert.equal(job.rule.cwd, project.cwd);
      if (expected !== "strong") {
        await worker.result(job.run, job.token, { outcome: "done" });
        continue;
      }
      await worker.result(job.run, job.token, { outcome: "failed", error: "临时错误" });
      assert.equal(state().runs.find(({ id }) => id === job.run)?.state, "queued");
      assert.equal((await save("strong", "new-strong", "xhigh")).status, 200);
      const deferred = state().runs.find(({ id }) => id === job.run)!;
      const retryTime = Date.parse(deferred.notBefore) + 100;
      const retried = hubRuntime.execute("claimNext", ["profile-worker", randomUUID()], retryTime);
      assert.equal(retried.run, job.run);
      assert.equal(retried.agent.model, model);
      assert.equal(retried.agent.effort, effort);
      assert.equal(retried.rule.cwd, project.cwd);
      hubRuntime.execute("finish", [retried.run, retried.token, { outcome: "done" }], retryTime + 1);
    }

    assert.equal((await save("fast", "", "")).status, 200);
    const inherited = await (await dispatch("fast", false)).json();
    const { job } = await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true });
    assert.equal(job.run, inherited.run.id);
    assert.equal(inherited.execution.model, null);
    assert.equal(inherited.execution.effort, null);
    assert.equal(job.agent.model, undefined);
    assert.equal(job.agent.effort, undefined);
    await worker.result(job.run, job.token, { outcome: "done" });
  } finally {
    key = previousKey;
    await writeFile(disk, original);
    hubRuntime.reloadRules();
  }
});

test("global tiers respect native overrides, worker boundaries, session checks and stale revisions", async () => {
  const file = process.env.AGENT_AUTOLOOP_RULES!;
  const original = await readFile(file, "utf8");
  const sidecar = file + ".router-plans.json";
  const prior = await readFile(sidecar, "utf8").catch(() => null);
  const config = JSON.parse(original);
  config.agents.primary = { name: "Primary", use: "codex", worker: "profile-worker", access: "read" };
  config.agents.other = { ...config.agents.primary, name: "Other", worker: "other-worker" };
  config.rules = [{ ...rule, to: "primary" }, { ...rule, name: "ai-project-other", to: "other",
    when: { source: rule.when.source, types: ["router.project.other.*"] } }];
  const api = (path: string, body?: object, token = csrf) => fetch(base + "/api/router/" + path, {
    headers: { cookie, origin: base, "content-type": "application/json", "x-console-csrf": token },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  const draft = { id: "", globalTier: "fast", name: "Global", model: "shared-model", agentId: "primary", effort: "low",
    tasks: ["coding", "general", "research", "operation"], complexity: "any", priority: 0, enabled: true, projects: [] };
  try {
    await writeFile(file, JSON.stringify(config));
    hubRuntime.reloadRules();
    assert.equal((await api("projects/profile", { projectId: "default", profile: "fast", model: "own", effort: "low" })).status, 200);
    assert.equal((await api("plans", { ...draft, projects: ["other"] })).status, 400);
    assert.equal((await api("plans", draft)).status, 200);
    assert.equal((await api("plans", draft)).status, 409);
    const { globalTiers: [global], projects: [primary, other] } = await (await api("projects")).json();
    assert.equal(primary.profiles.fast.model, "own");
    assert.equal(primary.plans.length, 0);
    assert.equal(other.error, undefined);
    assert.equal(other.plans.length, 0);
    assert.equal((await api("plans", { ...draft, id: global.plan.id, previousRevision: "stale" })).status, 409);
    const source = { projectId: "default", scope: primary.scope, tier: "fast", inherit: true,
      revision: global.revision, localRevision: primary.executionRevisions.fast };
    assert.equal((await api("plans/source", source, "wrong")).status, 403);
    assert.equal((await api("plans/source", { ...source, scope: other.scope })).status, 409);
    assert.equal((await api("plans/source", { ...source, localRevision: "stale" })).status, 409);
    assert.equal((await api("plans/source", source)).status, 200);
    const inherited = (await (await api("projects")).json()).projects[0];
    assert.equal(inherited.plans[0].execution.model, "shared-model");
    assert.equal((await api("plans/source", { ...source, inherit: false })).status, 200);
    const restored = (await (await api("projects")).json()).projects[0];
    assert.equal(restored.plans.length, 0);
    assert.equal(restored.profiles.fast.model, "own");
  } finally {
    await writeFile(file, original);
    if (prior === null) await rm(sidecar, { force: true }); else await writeFile(sidecar, prior);
    hubRuntime.reloadRules();
  }
});

test("named plans bind each Run to the selected agent revision and reject unverified computer tools", async () => {
  const disk = process.env.AGENT_AUTOLOOP_RULES!;
  const config = JSON.parse(await readFile(disk, "utf8"));
  key = modelKey;
  config.agents["fixture-dsh"] = { name: "DSH", use: "dsh", worker: "plans-worker", access: "read",
    model: "assistant-default", effort: "low", providerRef: "a".repeat(32) };
  config.agents["fixture-codex"] = { name: "Codex", use: "codex", worker: "plans-worker", access: "edit" };
  await writeFile(disk, JSON.stringify(config));
  assert.deepEqual(hubRuntime.reloadRules(), {});
  const headers = { cookie, origin: base, "content-type": "application/json", "x-console-csrf": csrf };
  const send = async (path: string, body: object) => {
    const response = await fetch(base + "/api/router/" + path, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: response.status, result: await response.json() };
  };
  const make = { id: "", name: "快速编程", agentId: "fixture-codex", model: "test-model", effort: "low",
    tasks: ["coding"], complexity: "simple", projects: ["default"], enabled: true, priority: 50 };
  const fast = await send("plans", make);
  assert.equal(fast.status, 200, fast.result.error);
  const research = { ...make, name: "深度研究", agentId: "fixture-dsh", model: "", effort: "",
    tasks: ["research"], complexity: "complex" };
  assert.equal((await send("plans", { ...research, model: "unsupported" })).status, 400);
  const deep = await send("plans", research);
  assert.equal(deep.status, 200, deep.result.error);

  const request = { requestId: randomUUID(), projectId: "default", executionProfile: "auto", message: "方案测试 编程" };
  const queued = await send("message", request);
  assert.equal(queued.status, 200, queued.result.error);
  assert.equal(queued.result.planName, make.name);
  const researchRun = await send("message", { ...request, requestId: randomUUID(), message: "方案测试 研究" });
  assert.equal(researchRun.status, 200, researchRun.result.error);
  assert.equal(researchRun.result.planName, research.name);
  const workerKey = hubRuntime.addKey("worker", "plans-worker");
  await writeFile(join(home, "config.json"), JSON.stringify({ url: hubUrl, owner, source: { name: "workstation", key: source },
    worker: { name: "plans-worker", key: workerKey } }));
  const custom = { ...research, name: "DSH 网关", model: "partner/model", effort: "high", tasks: ["general"],
    provider: { api: "openai-completions", baseURL: "http://192.168.1.20:8000/v1", key: "test-provider-secret",
      thinkingFormat: "deepseek", effortValue: "max" } };
  for (const [baseURL, reason] of [
    ["ftp://gateway.invalid", /HTTP/], ["http://user:private-value@gateway.invalid", /凭据/],
    ["http://gateway.invalid?key=private-value", /查询参数/], ["https://gateway.invalid/#private-value", /锚点/],
    ["http://", /地址/], ["http:///path", /地址/],
  ] as const) {
    const invalid = await send("plans", { ...custom, provider: { ...custom.provider, baseURL } });
    assert.equal(invalid.status, 400);
    assert.match(invalid.result.error, reason);
    assert.ok(!invalid.result.error.includes("private-value"));
  }
  const configured = await send("plans", custom);
  assert.equal(configured.status, 200, configured.result.error);
  assert.equal((await send("plans", { ...custom, id: configured.result.id, provider: {
    ...custom.provider, key: "", baseURL: custom.provider.baseURL.replace("http:", "https:"),
  } })).status, 400);
  const plans = await fetch(base + "/api/router/plans", { headers }).then((res) => res.text());
  assert.ok(!plans.includes(custom.provider.key));
  assert.ok(!(await readFile(disk, "utf8")).includes(custom.provider.key));
  const customTask = await send("task", { ...request, requestId: randomUUID(), needsPlan: false,
    executionProfile: "plan:" + configured.result.id, requirements: { type: "general", tools: [], complexity: "simple" } });
  assert.equal(customTask.status, 200, customTask.result.error);
  assert.equal(customTask.result.execution.model, custom.model);
  assert.equal((await send("plans", { ...custom, id: configured.result.id, provider: {
    ...custom.provider, key: "", baseURL: "https://different.invalid/v1",
  } })).status, 400);
  assert.equal((await send("plans", { ...custom, id: configured.result.id, effort: "low", provider: {
    ...custom.provider, key: "", effortValue: "",
  } })).status, 200);
  const count = state().runs.length;
  assert.equal((await send("message", { ...request, requestId: randomUUID(), message: "方案测试 操作浏览器" })).status, 409);
  assert.equal((await send("task", { ...request, requestId: randomUUID(), needsPlan: false,
    executionProfile: "plan:" + fast.result.id,
    requirements: { type: "coding", tools: ["desktop_use"], complexity: "simple" } })).status, 409);
  assert.equal((await send("plans/verify", { id: fast.result.id, runId: queued.result.run.id, tool: "browser_use" })).status, 409);
  assert.equal(state().runs.length, count);

  assert.equal((await send("plans", { ...make, id: fast.result.id, model: "another-model" })).status, 200);
  assert.equal((await send("plans", { ...research, id: deep.result.id, enabled: false })).status, 200);
  assert.equal((await send("message", request)).result.run.id, queued.result.run.id);
  const worker = hubClient(hubUrl, workerKey);
  const codex = (await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true })).job;
  assert.equal(codex.run, queued.result.run.id);
  assert.equal(codex.agent.id, "fixture-codex");
  assert.equal(codex.agent.model, "test-model");
  assert.equal(codex.agent.effort, "low");
  assert.equal(codex.agent.access, "edit");
  await worker.result(codex.run, codex.token, { outcome: "failed", error: "测试重试" });
  const dsh = (await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true })).job;
  assert.equal(dsh.run, researchRun.result.run.id);
  assert.equal(dsh.agent.id, "fixture-dsh");
  assert.equal(dsh.agent.model, undefined);
  assert.equal(dsh.agent.effort, undefined);
  assert.equal(dsh.agent.providerRef, undefined);
  assert.equal(dsh.agent.access, "read");
  await worker.result(dsh.run, dsh.token, { outcome: "done" });
  const legacyWorker = await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true });
  assert.equal(legacyWorker.job, null);
  const customWorkerJob = (await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true, providers: true })).job;
  assert.equal(customWorkerJob.run, customTask.result.run.id);
  assert.equal(customWorkerJob.agent.model, custom.model);
  assert.notEqual(customWorkerJob.agent.providerRef, config.agents["fixture-dsh"].providerRef);
  assert.equal(customWorkerJob.agent.effort, "high");
  const providerFolder = join(home, "dsh-routes", customWorkerJob.agent.providerRef!);
  assert.ok((await readFile(join(providerFolder, "route.yml"), "utf8")).includes(custom.provider.baseURL));
  assert.ok((await readFile(join(providerFolder, "route.yml"), "utf8")).includes('"reasoningEffort": "high"'));
  assert.ok(!(await readFile(join(providerFolder, "route.yml"), "utf8")).includes(custom.provider.key));
  if (process.platform !== "win32") {
    assert.equal((await stat(join(providerFolder, ".credentials.yaml"))).mode & 0o077, 0);
  }
  await worker.result(customWorkerJob.run, customWorkerJob.token, { outcome: "done" });
  const now = Date.parse(state().runs.find((run) => run.id === codex.run)!.notBefore) + 10;
  const retry = hubRuntime.execute("claimNext", ["plans-worker", randomUUID()], now);
  assert.equal(retry.run, codex.run);
  assert.equal(retry.agent.model, "test-model");
  assert.equal(retry.agent.access, "edit");
  hubRuntime.execute("finish", [retry.run, retry.token, { outcome: "done" }], now + 1);

  await writeFile(join(home, "config.json"), JSON.stringify({ url: hubUrl, owner, source: { name: "workstation", key: source },
    worker: { name: "plans-worker", key: workerKey } }));
  const browserPlan = await send("plans", { ...make, name: "浏览器验证", tasks: ["operation"] });
  assert.equal(browserPlan.status, 200, browserPlan.result.error);
  const probe = await send("plans/probe", { id: browserPlan.result.id, projectId: "default", tool: "browser_use" });
  assert.equal(probe.status, 200, probe.result.error);
  const probeJob = (await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true })).job;
  assert.equal(probeJob.run, probe.result.run.id);
  const session = randomUUID();
  await worker.result(probeJob.run, probeJob.token, { outcome: "done", session, summary: "声称工具已用" });
  const verify = () => send("plans/verify", { id: browserPlan.result.id, runId: probeJob.run, tool: "browser_use" });
  assert.equal((await verify()).status, 409);
  const output = join(home, "worker", "runs", probeJob.run + "-1");
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "stdout-1.log"), [
    { type: "thread.started", thread_id: session },
    { type: "item.completed", item: { type: "mcp_tool_call", server: "playwright", tool: "browser_snapshot", status: "completed", result: { content: [] } } },
  ].map((record) => JSON.stringify(record)).join("\n"));
  assert.equal((await verify()).status, 409, "a snapshot alone does not prove browser interaction");
  const prompt = probeJob.context.events[0]!.detail!;
  const url = prompt.match(/http:\/\/[^ ]+\/router-browser-check\/[a-f0-9]{32}/)?.[0];
  const token = prompt.match(/输入 ([a-f0-9]{32})/)?.[1];
  assert.ok(url && token);
  const form = await new Promise<string>((resolve, reject) => {
    const req = httpRequest(url, { method: "POST", headers: { origin: new URL(url).origin,
      "sec-fetch-mode": "navigate", "content-type": "application/x-www-form-urlencoded" } }, async (response) => {
      try {
        assert.equal(response.statusCode, 200);
        let raw = "";
        for await (const chunk of response) raw += chunk;
        resolve(raw);
      } catch (error) { reject(error); }
    });
    req.on("error", reject).end(new URLSearchParams({ proof: token }).toString());
  });
  const resultToken = form.match(/<p>([a-f0-9]{32})<\/p>/)?.[1];
  assert.ok(resultToken);
  const call = (tool: string, args: unknown, output = "成功") => ({
    type: "item.completed", item: { type: "mcp_tool_call", server: "playwright", tool,
      arguments: args, status: "completed", result: { content: [{ text: output }] } },
  });
  await writeFile(join(output, "stdout-1.log"), [
    { type: "thread.started", thread_id: session },
    call("browser_navigate", { url }), call("browser_type", { text: token }),
    call("browser_click", {}), call("browser_snapshot", {}, resultToken),
  ].map((record) => JSON.stringify(record)).join("\n"));
  assert.deepEqual(await verify(), { status: 200, result: { capabilities: ["browser_use"] } });
  const verifiedRun = await send("message", { ...request, requestId: randomUUID(), message: "方案测试 操作浏览器" });
  assert.equal(verifiedRun.result.planName, "浏览器验证");
  const browserJob = (await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true })).job;
  assert.equal(browserJob.run, verifiedRun.result.run.id);
  await worker.result(browserJob.run, browserJob.token, { outcome: "done" });

});

test("reused DSH providers isolate selected models, gateway credentials and queued versions", async () => {
  const oldHome = process.env.DSH_HOME;
  const dshHome = join(home, "fixture-dsh");
  const folder = join(dshHome, "profiles", "web");
  process.env.DSH_HOME = dshHome;
  await mkdir(folder, { recursive: true });
  const secrets = ["fixture-native-key-a", "fixture-native-key-b"];
  let patch = JSON.stringify([{ id: "llm-pi-ai", config: { providers: {
    alfa: { api: "openai-completions", baseURL: "https://alfa.invalid", apiKeyEnv: "FIXTURE_A",
      defaultInput: ["text"], defaultContextWindow: 32000, defaultMaxTokens: 4000,
      compat: { supportsDeveloperRole: false, maxTokensField: "max_completion_tokens" }, models: [
        { id: "model-one", input: ["text", "image"], contextWindow: 64000, maxTokens: 1200,
          compat: { maxTokensField: "max_tokens" }, reasoningEfforts: { off: null, low: "minimal", high: "high" } },
        { id: "model-two", reasoningEfforts: false },
    ] },
    blocked: { api: "openai-completions", baseURL: "https://blocked.invalid", apiKeyEnv: "FIXTURE_A",
      headers: { Authorization: "private-fixture-header" }, models: [{ id: "model-one" }] },
    unsafe: { api: "openai-completions", baseURL: "http://internal.invalid/v1?key=private-query", apiKeyEnv: "FIXTURE_B",
      models: [{ id: "model-two" }] },
    beta: { api: "openai-completions", baseURL: "http://beta.invalid:8000/v1", apiKeyEnv: "FIXTURE_B",
      models: [{ id: "model-two", reasoningEfforts: { high: "max" } }] },
  } } }]);
  const patchFile = join(folder, "cordis.patch.yml");
  await writeFile(patchFile, patch);
  const profiles = join(dshHome, "profiles");
  const custom = join(profiles, "research_2026");
  const corrupt = join(profiles, "broken");
  const linkFile = join(profiles, "linked-file");
  const outside = join(home, "external-dsh-profile");
  await Promise.all([custom, corrupt, linkFile, outside].map((dir) => mkdir(dir)));
  const customPatch = patch.replace("model-one", "custom-model");
  await writeFile(join(custom, "cordis.patch.yml"), customPatch);
  await writeFile(join(corrupt, "cordis.patch.yml"), "[invalid");
  await writeFile(join(outside, "cordis.patch.yml"), customPatch);
  if (process.platform !== "win32") {
    await symlink(outside, join(profiles, "linked-directory"), "dir");
    await symlink(join(outside, "cordis.patch.yml"), join(linkFile, "cordis.patch.yml"), "file");
  }
  await writeFile(join(dshHome, ".credentials.yaml"), JSON.stringify({ version: 1, refs: { FIXTURE_A: secrets[0], FIXTURE_B: secrets[1] } }), { mode: 0o600 });
  const headers = { cookie, origin: base, "content-type": "application/json", "x-console-csrf": csrf };
  const send = async (path: string, body?: object) => {
    const response = await fetch(base + "/api/router/" + path, { headers, ...(body && { method: "POST", body: JSON.stringify(body) }) });
    const result = await response.text();
    for (const secret of secrets) assert.ok(!result.includes(secret));
    return { status: response.status, result: JSON.parse(result) };
  };
  try {
    const { result } = await send("plans");
    const catalog = result.dshCatalog;
    assert.deepEqual([...new Set(catalog.map((entry: { profile: string }) => entry.profile))], ["research_2026", "web"]);
    const alfa = catalog.find((entry: { profile: string; id: string }) => entry.profile === "web" && entry.id === "alfa");
    const beta = catalog.find((entry: { id: string }) => entry.id === "beta");
    const unsafe = catalog.find((entry: { id: string }) => entry.id === "unsafe");
    assert.match(unsafe.reason, /查询参数/);
    assert.equal(beta.reason, undefined);
    assert.equal(beta.plainHttp, true);
    assert.ok(!alfa.plainHttp);
    assert.deepEqual(alfa.models, [{ id: "model-one", efforts: ["off", "low", "high"] }, { id: "model-two", efforts: [] }]);
    assert.ok(JSON.stringify(catalog).includes("custom-model"));
    for (const privateValue of ["private-query", "internal.invalid", "beta.invalid", "alfa.invalid", "FIXTURE_A", "private-fixture-header", "Authorization", "max_completion_tokens"]) {
      assert.ok(!JSON.stringify(catalog).includes(privateValue));
    }
    const make = { id: "", name: "本机第一模型", agentId: "fixture-dsh", model: "model-one", effort: "low",
      tasks: ["research"], complexity: "any", projects: ["default"], enabled: true, priority: 100,
      provider: { existing: { profile: "web", id: "alfa" } } };
    assert.equal((await send("plans", { ...make, effort: "xhigh" })).status, 400);
    assert.equal((await send("plans", { ...make, provider: { existing: { profile: "../external-dsh-profile", id: "alfa" } } })).status, 400);
    const incompatible = await send("plans", { ...make, provider: { existing: { profile: "web", id: "blocked" } } });
    assert.equal(incompatible.status, 409);
    assert.match(incompatible.result.error, /自定义 HTTP 请求头/);
    const old = await send("plans", make);
    assert.equal(old.status, 200, old.result.error);
    const next = await send("plans", { ...make, name: "本机第二模型", model: "model-two", effort: "",
      provider: { existing: { profile: "web", id: "alfa" } } });
    assert.equal(next.status, 200, next.result.error);
    const run = (id: string) => send("task", { requestId: randomUUID(), projectId: "default", executionProfile: "plan:" + id,
      needsPlan: true, message: "读取测试数据", requirements: { type: "research", tools: [], complexity: "complex" } });
    const runs = [await run(old.result.id), await run(next.result.id)];
    patch = patch.replace('"defaultContextWindow":32000', '"defaultContextWindow":48000');
    await writeFile(patchFile, patch);
    assert.equal((await send("plans", { ...make, id: old.result.id })).status, 200);
    runs.push(await run(old.result.id));
    const switched = await send("plans", { ...make, id: old.result.id, model: "model-two", effort: "high",
      provider: { existing: { profile: "web", id: "beta" } } });
    assert.equal(switched.status, 200, switched.result.error);
    runs.push(await run(old.result.id));
    const expected = [["model-one", "low", "alfa", "minimal", 32000], ["model-two", undefined, "alfa", undefined, 32000],
      ["model-one", "low", "alfa", "minimal", 48000], ["model-two", "high", "beta", "max", undefined]] as const;
    const worker = hubClient(hubUrl, JSON.parse(await readFile(join(home, "config.json"), "utf8")).worker.key);
    const refs = new Set();
    let originalRef: string | undefined;
    for (const [i, response] of runs.entries()) {
      assert.equal(response.status, 200, response.result.error);
      const job = (await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true, providers: true })).job;
      const [model, effort, gateway, mapped, capacity] = expected[i]!;
      assert.equal(job.run, response.result.run.id);
      assert.deepEqual([job.agent.id, job.agent.model, job.agent.effort, job.rule.cwd], ["fixture-dsh", model, effort, home]);
      assert.ok(job.rule.prompt.includes(".plan") && job.rule.prompt.includes("context.json"));
      assert.equal(job.context.events[0].type.endsWith(".plan"), true);
      assert.ok(job.agent.providerRef);
      refs.add(job.agent.providerRef);
      const directory = join(home, "dsh-routes", job.agent.providerRef);
      const imported = JSON.parse(await readFile(join(directory, "route.yml"), "utf8"))[1].config.providers[gateway];
      assert.equal(imported.baseURL, gateway === "beta" ? "http://beta.invalid:8000/v1" : "https://alfa.invalid");
      assert.equal(imported.defaultContextWindow, capacity);
      assert.equal(imported.models[0].reasoningEfforts?.[effort!], mapped);
      if (model === "model-one") {
        assert.deepEqual(imported.compat, { supportsDeveloperRole: false, maxTokensField: "max_completion_tokens" });
        assert.deepEqual(imported.models[0].compat, { maxTokensField: "max_tokens" });
        assert.deepEqual(imported.models[0].input, ["text", "image"]);
        assert.equal(imported.models[0].contextWindow, 64000);
        assert.equal(imported.models[0].maxTokens, 1200);
        assert.deepEqual(imported.models[0].reasoningEfforts, { off: null, low: "minimal", high: "high" });
      }
      if (i === 1) assert.equal(imported.models[0].reasoningEfforts, false);
      assert.ok((await readFile(join(directory, ".credentials.yaml"), "utf8")).includes(secrets[gateway === "alfa" ? 0 : 1]!));
      if (i === 0) {
        originalRef = job.agent.providerRef;
        await worker.result(job.run, job.token, { outcome: "failed", error: "临时网关失败" });
      } else await worker.result(job.run, job.token, { outcome: "done" });
    }
    assert.equal(refs.size, 4);
    const retryTime = Date.parse(state().runs.find((item) => item.id === runs[0]!.result.run.id)!.notBefore) + 100;
    const retry = hubRuntime.execute("claimNext", ["plans-worker", randomUUID(), true], retryTime);
    assert.deepEqual([retry.run, retry.agent.model, retry.agent.effort, retry.agent.providerRef],
      [runs[0]!.result.run.id, "model-one", "low", originalRef]);
    hubRuntime.execute("finish", [retry.run, retry.token, { outcome: "done" }], retryTime + 1);
    assert.equal(await readFile(patchFile, "utf8"), patch);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
  }
});

test("a stale owner and Hub confirmation timeout leave a recoverable, runnable plan version", async () => {
  const { planManagement, readPlans } = await import("../server/execution-plans.ts");
  const { RouterError } = await import("../server/router.ts");
  const disk = process.env.AGENT_AUTOLOOP_RULES!;
  const lock = disk + ".router-projects.lock";
  await mkdir(lock);
  await writeFile(join(lock, "pid-2147483647"), "");
  const original = await readFile(disk, "utf8");
  const timeout = new Error("test after rules publish");
  const body = { id: "", name: "恢复测试", agentId: "fixture-codex", model: "recover-test", effort: "low",
    tasks: ["general"], complexity: "any", projects: ["default"], enabled: true, priority: 50 };
  const dependencies = { async hub() { const hub = await loadHub(); assert.ok(hub.source); return { ...hub, source: hub.source }; },
    async guard() { return { ruleExecutionOverrides: true, ruleProviderOverrides: true, runs: [] }; },
    async validate() { return "fixture"; }, async secrets() { return []; } };
  const blocked = planManagement({ ...dependencies, async guard() {
    if (++guardCalls === 2) throw new RouterError(409, "test before rules publish");
    return dependencies.guard();
  }, async confirm() { assert.fail("must not confirm unpublished rules"); } });
  let guardCalls = 0;
  await assert.rejects(blocked.changePlan(body, new AbortController().signal), /test before rules publish/);
  assert.equal(await readFile(disk, "utf8"), original);
  assert.equal((await readPlans()).entries.some(({ plan }) => plan.name === body.name), false);
  const manager = planManagement({ ...dependencies, async confirm() { throw timeout; } });
  await assert.rejects(manager.changePlan(body, new AbortController().signal), timeout);
  assert.notEqual(await readFile(disk, "utf8"), original);
  const data = JSON.parse(await readFile(disk, "utf8"));
  data.sources.recovery = { name: "验证无关的规则修改" };
  await writeFile(disk, JSON.stringify(data));
  assert.deepEqual(hubRuntime.reloadRules(), {});
  const recovered = (await readPlans()).entries.find(({ plan }) => plan.name === body.name);
  assert.ok(recovered);
  const response = await fetch(base + "/api/router/task", { method: "POST",
    headers: { cookie, origin: base, "content-type": "application/json", "x-console-csrf": csrf },
    body: JSON.stringify({ requestId: randomUUID(), projectId: "default", message: "恢复后直接运行", needsPlan: false,
      executionProfile: "plan:" + recovered.plan.id, requirements: { type: "general", tools: [], complexity: "simple" } }) });
  const result = await response.json();
  assert.equal(response.status, 200, result.error);
  assert.equal(result.execution.model, body.model);
});


test("Feishu private messages route once, resume delivery after restart and follow approvals in the Hub", { timeout: 45000 }, async () => {
  const { setTimeout: delay } = await import("node:timers/promises");
  const { appendFile } = await import("node:fs/promises");
  const { createFeishuChat } = await import("../server/feishu-chat.ts");
  const folder = join(home, "feishu-fixture");
  await mkdir(folder);
  const input = join(folder, "events.ndjson"), output = join(folder, "outbox.ndjson");
  const restartMarker = join(folder, "restart");
  const starts = join(folder, "starts");
  await Promise.all([input, output, starts].map((file) => writeFile(file, "")));
  const windows = process.platform === "win32";
  const program = join(folder, windows ? "lark-cli.cmd" : "lark-cli");
  const shim = windows ? '@ECHO off\r\nnode "%~dp0\\cli.mjs" %*\r\n'
    : "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(join(folder, "cli.mjs")) + ' "$@"\n';
  await writeFile(program, shim, { mode: 0o700 });
  await writeFile(join(folder, "cli.mjs"), `
    import * as fs from "node:fs";
    const a = process.argv.slice(2);
    const inbox = ${JSON.stringify(input)}, out = ${JSON.stringify(output)}, restart = ${JSON.stringify(restartMarker)};
    if (a.join(" ") === "event consume im.message.receive_v1 --as bot") {
      fs.appendFileSync(${JSON.stringify(starts)}, "start\\n");
      process.stderr.write("[event] ready event_key=im.message.receive_v1\\n");
      let offset = 0;
      process.stdin.resume();
      const timer = setInterval(() => {
        if (fs.existsSync(restart)) { fs.unlinkSync(restart); process.exit(4); }
        const text = fs.readFileSync(inbox, "utf8");
        if (text.length > offset) { process.stdout.write(text.slice(offset)); offset = text.length; }
      }, 25);
      process.stdin.once("end", () => clearInterval(timer));
    } else if (a[0] === "im" && a[1] === "+messages-reply" && a.includes("--as") && a.includes("--text") && a.at(-1) === "-") {
      const text = fs.readFileSync(0, "utf8"), id = a[a.indexOf("--message-id")+1], key = a[a.indexOf("--idempotency-key")+1];
      if (id === "om_changes" && text.includes("已完成") && !fs.existsSync(out + ".fail")) {
        fs.writeFileSync(out + ".fail", key);
        process.exit(4);
      }
      fs.appendFileSync(out, JSON.stringify({ id, key, text }) + "\\n");
      process.stdout.write(JSON.stringify({ok:true,data:{message_id:"om_reply"}}));
    } else process.exit(2);
  `);
  const workerKey = hubRuntime.addKey("worker", "feishu-worker");
  const cardKey = hubRuntime.addKey("channel", "feishu");
  const disk = process.env.AGENT_AUTOLOOP_RULES!;
  const hubConfig = JSON.parse(await readFile(disk, "utf8"));
  hubConfig.channels.feishu = { name: "飞书", answerers: ["ou_allowed"] };
  hubConfig.agents["feishu-codex"] = { use: "codex", name: "Codex", worker: "feishu-worker" };
  hubConfig.agents["feishu-dsh"] = { use: "dsh", name: "DSH", worker: "feishu-worker", access: "read" };
  hubConfig.rules.push({ ...rule, name: "ai-project-feishu", cwd: folder, to: "feishu-codex", when: { source: "workstation", types: ["router.project.feishu.*"] }, channels: ["feishu"] });
  await writeFile(disk, JSON.stringify(hubConfig));
  assert.deepEqual(hubRuntime.reloadRules(), {});
  await writeFile(join(home, "config.json"), JSON.stringify({ url: hubUrl, owner, source: { name: "workstation", key: source },
    worker: { name: "feishu-worker", key: workerKey }, channels: { feishu: { key: cardKey, user: "ou_allowed" } } }));
  const router = createRouter(options);
  for (const [agentId, name, model, tasks] of [
    ["feishu-codex", "飞书编程", "fixture-codex", ["coding"]],
    ["feishu-dsh", "飞书研究", "", ["research"]],
  ]) {
    await router.changePlan({ id: "", agentId, name, model, effort: "", tasks, complexity: "any", projects: ["feishu"], enabled: true, priority: 51 },
      new AbortController().signal);
  }
  const tier = await router.changePlan({ id: "", agentId: "feishu-codex", name: "飞书 Fast", model: "tier-fast",
    effort: "low", tasks: ["coding", "general", "research", "operation"], complexity: "any", projects: [],
    globalTier: "fast", enabled: true, priority: 0 }, new AbortController().signal);
  const { selectGlobalPlan } = await import("../server/router-global.ts");
  const catalog = (await router.projects(new AbortController().signal)).projects.find(item => item.id === "feishu")!;
  assert.equal(selectGlobalPlan(catalog, { type: "coding", complexity: "simple", tools: [] }).profile, "plan:" + tier.id);
  await writeFile(join(home, "feishu-chat.json"), JSON.stringify({ enabled: true, program, maxConcurrent: 4,
    users: { ou_allowed: { projects: ["feishu"] }, ou_chat_only: { projects: [] } } }), { mode: 0o600 });
  const send = (id: string, text: string, fields: object = {}) => appendFile(input, JSON.stringify({
    type: "im.message.receive_v1", chat_type: "p2p", message_type: "text", sender_type: "user", sender_id: "ou_allowed",
    chat_id: "oc_private", message_id: id, content: text, ...fields,
  }) + "\n");
  const replies = async () => (await readFile(output, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id: string; text: string; key: string });
  async function until<T>(read: () => Promise<T | undefined>) {
    for (let i = 0; i < 160; i++) {
      const result = await read();
      if (result !== undefined) return result;
      await delay(50);
    }
    assert.fail("timed out waiting for Feishu fixture");
  }
  const receipt = (id: string, text: string) => until(async () => (await replies()).find((item) => item.id === id && item.text.includes(text)));
  const worker = hubClient(hubUrl, workerKey), channel = hubClient(hubUrl, cardKey);
  const claim = async () => (await worker.work({ claim: randomUUID(), wait: 0, running: [], capacity: true })).job;
  const start = () => {
    const chat = createFeishuChat({ home, router: createRouter(options), loadHub, pollMs: 40, reconnectMs: 40 });
    chat.start();
    return chat;
  };
  let chat = start();
  try {
    const prior = modelCalls;
    await send("om_group", "飞书测试修改", { chat_type: "group" });
    await send("om_forward", "飞书测试修改", { message_type: "merge_forward" });
    await send("om_bot", "飞书测试修改", { sender_type: "bot" });
    await send("om_other", "飞书测试修改", { sender_id: "ou_unlisted" });
    await send("om_hi", "你好");
    await receipt("om_hi", "你好，有什么可以帮你？");
    assert.equal(chat.status().receive, "verified");
    await send("om_hi", "你好");
    await send("om_list", "/projects");
    assert.match((await receipt("om_list", "feishu")).text, /^当前可用项目\nfeishu$/);
    assert.equal(modelCalls, prior + 1);
    await send("om_denied", "/use default");
    await receipt("om_denied", "未授权");
    await send("om_no_project", "飞书测试修改", { sender_id: "ou_chat_only" });
    await receipt("om_no_project", "未选择可执行的授权项目");
    assert.equal(await claim(), null);
    await send("om_choose", "/use feishu");
    await receipt("om_choose", "已切换");
    await send("om_browser", "飞书测试打开浏览器");
    await receipt("om_browser", "已验证");
    assert.equal(await claim(), null);

    await send("om_changes", "飞书测试修改 README");
    const accepted = await receipt("om_changes", "任务已创建");
    const simple = await claim();
    assert.ok(accepted.text.includes("Run #" + simple.run) && accepted.text.includes("飞书 Fast"));
    assert.deepEqual([simple.agent.id, simple.agent.model, simple.agent.effort], ["feishu-codex", "tier-fast", "low"]);
    assert.ok(simple.context.events[0].type.endsWith(".direct"));
    await send("om_changes", "飞书测试修改 README");
    await send("om_research", "飞书测试重构并研究");
    await receipt("om_research", "飞书研究");
    const beforeReconnect = modelCalls;
    await writeFile(restartMarker, "");
    await until(async () => (await readFile(starts, "utf8")).trim().split("\n").length >= 2 ? true : undefined);
    assert.equal(modelCalls, beforeReconnect);
    await chat.close();
    chat = start();
    await send("om_current", "/current");
    await receipt("om_current", "当前项目 feishu");
    await worker.result(simple.run, simple.token, { outcome: "done", summary: "修复完成 " + owner + " /Users/alice/private.txt" });
    const research = await claim();
    assert.equal(research.agent.id, "feishu-dsh");
    assert.ok(research.context.events[0].type.endsWith(".plan"));
    await worker.result(research.run, research.token, { outcome: "failed", error: "Bearer test-private-token" });
    await receipt("om_research", "等待中台重试");
    const completed = await receipt("om_changes", "已完成");
    assert.ok(!completed.text.includes(owner) && !completed.text.includes("/Users"));
    assert.equal(completed.key, await readFile(output + ".fail", "utf8"));
    assert.equal((await replies()).filter(({id}) => id === "om_changes").length, 2);
    assert.equal(modelCalls, beforeReconnect);

    let exhausted;
    for (let attempt = 1; attempt < 10; attempt++) {
      const deferred = state().runs.find((run) => run.id === research.run)!;
      const retryTime = Date.parse(deferred.notBefore!) + 100;
      const retried = hubRuntime.execute("claimNext", ["feishu-worker", randomUUID()], retryTime);
      assert.equal(retried.run, research.run);
      hubRuntime.execute("finish", [retried.run, retried.token, { outcome: "failed", error: "临时失败" }], retryTime + 1);
      exhausted = retried.run;
    }
    assert.equal(exhausted, research.run);
    await receipt("om_research", "已停止自动重试");
    assert.ok(!(await replies()).filter(({ id }) => id === "om_research").some(({ text }) => text.includes("已完成")));

    await send("om_ask", "飞书测试需审批的修改");
    await receipt("om_ask", "任务已创建");
    const asked = await claim();
    await worker.result(asked.run, asked.token, { outcome: "done", ask: [{ key: "approval", title: "允许修改？", text: "请核对", options: ["继续", "停止"] }] });
    await receipt("om_ask", "等待审批");
    const card = state().cards.find((item) => item.title === "允许修改？");
    assert.ok(card);
    await channel.delivered(card.id, card.version, "om_real_card");
    await assert.rejects(channel.answer(card.id, { choice: 0, by: "ou_unlisted", ref: "om_real_card" }));
    await channel.answer(card.id, { text: "允许这一次", by: "ou_allowed", ref: "om_real_card" });
    const resumed = await claim();
    assert.ok(resumed.context.events[0].type === "card.answered");
    await worker.result(resumed.run, resumed.token, { outcome: "done", summary: "审批后执行完成" });
    await receipt("om_ask", "审批后执行完成");
  } finally { await chat.close(); }
});
