// The scanner and real worker must use the discovered agy path, keep arguments distinct, and avoid replaying an uncertain run.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, copyFile, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { parseRouterRules } from "../server/router-rule-config.ts";
import { parseResult } from "../agent-autoloop/protocol/validate.ts";
import type { Job } from "../agent-autoloop/protocol/job.ts";
import type { Result } from "../agent-autoloop/protocol/validate.ts";
import { agyLocations } from "../agent-autoloop/plugins/antigravity/catalog.ts";

const home = await mkdtemp(join(tmpdir(), "autoloop-agy-"));
process.env.AGENT_AUTOLOOP_HOME = join(home, "hub");
const bin = join(home, "中文 CLI 路径");
const workspace = join(home, "中文工程 目录");
await mkdir(bin);
await mkdir(workspace);
const log = join(home, "invocations.log");
process.env.AGY_FIXTURE_LOG = log;
process.env.AUTOLOOP_ROUTER_API_KEY = "fixture-secret-must-not-reach-agy";
process.env.AGENT_AUTOLOOP_SECRET_TEST = "fixture-hub-secret-must-not-reach-agy";
process.env.PATH = bin + delimiter + process.env.PATH;
await copyFile(join(import.meta.dirname, "fixtures", "agy.cjs"), join(bin, "agy.cjs"));
if (process.platform !== "win32") {
  const shell = join(bin, "fixture-shell");
  await writeFile(shell, '#!/bin/sh\nexport AUTOLOOP_ROUTER_API_KEY=fixture-login-shell-credential\nexec /bin/sh -c "$2"\n', { mode: 0o700 });
  process.env.SHELL = shell;
}
const program = join(bin, process.platform === "win32" ? "agy.cmd" : "agy");
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
await writeFile(program, process.platform === "win32" ? '@ECHO off\r\nnode "%~dp0\\agy.cjs" %*\r\n' :
  "#!/bin/sh\nexec " + quote(process.execPath) + " " + quote(join(bin, "agy.cjs")) + ' "$@"\n', { mode: 0o700 });
const { scanAgents, localAgent, validateAntigravityPlan } = await import("../server/local-agents.ts");
const { createWorker } = await import("../agent-autoloop/worker/worker.ts");
const emptyRules = parseRouterRules(JSON.stringify({ sources: {}, agents: {}, channels: {}, rules: [] }));
const signal = new AbortController().signal;

test("scanner and worker: detect, register, validate model, dispatch, resume and stop safely", { timeout: 75_000 }, async (t) => {
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  assert.deepEqual(agyLocations("win32", "C:\\用户 目录\\Local"), ["C:\\用户 目录\\Local\\agy\\bin\\agy.exe"]);
  process.env.AGY_FIXTURE_MODE = "auth";
  const unauthenticated = (await scanAgents(emptyRules, "worker", signal, new Set())).agents.find(({ kind }) => kind === "antigravity")!;
  assert.equal(unauthenticated.adapter, true);
  assert.equal(unauthenticated.authentication, "required");
  assert.equal(unauthenticated.executionVerified, false);
  delete process.env.AGY_FIXTURE_MODE;
  const body = { kind: "antigravity", name: "验收助手", worker: "worker", access: "read" };
  await assert.rejects(localAgent(body, emptyRules, "worker", signal, []), /受限权限/);
  const { agentId, agent } = await localAgent({ ...body, access: "full" }, emptyRules, "worker", signal, []);
  assert.equal(agent.use, "antigravity");
  assert.ok(agent.program);
  assert.equal(await realpath(agent.program), await realpath(program));
  await validateAntigravityPlan(agent.program, "fixture-plain-model", "medium", signal);
  await assert.rejects(validateAntigravityPlan(agent.program, "gemini-3.6-flash-low", "high", signal), /强度/);
  await assert.rejects(validateAntigravityPlan(agent.program, "bad-model", "", signal), /模型/);

  const jobs: Job[] = [], reports = new Map<number, Result>();
  let clock = Date.now(), cancel: number[] = [];
  let cancelAfterPreflight: number | undefined;
  let disconnectAfterPreflight: number | undefined;
  const worker = createWorker({ name: "worker", wait: 0, now: () => clock, hub: {
    async work(query) {
      if (!query.capacity && disconnectAfterPreflight !== undefined && query.running.includes(disconnectAfterPreflight)) {
        throw new Error("connection unavailable");
      }
      const stop = cancel;
      cancel = [];
      if (!query.capacity && cancelAfterPreflight !== undefined && query.running.includes(cancelAfterPreflight)) {
        stop.push(cancelAfterPreflight);
      }
      return { job: query.capacity ? jobs.shift() ?? null : null, cancel: stop };
    },
    async started() { return { ok: true }; },
    async result(run, _token, report) { reports.set(run, parseResult(report)); return { rejected: [] }; },
  } });
  const job = (run: number, previous: string | null = null): Job => ({
    run, attempt: 1, token: "test-token", session: previous, askFirst: [],
    rule: { name: "fixture", cwd: workspace, prompt: "中文第一行\n任务第二行" },
    agent: { ...agent, id: agentId, model: "fixture-plain-model", effort: "medium" },
    context: { events: [], answers: [], timers: [], waiting: [], open: [], decided: [] },
  });
  const until = async (run: number) => {
    for (let i = 0; i < 150 && !reports.has(run); i++) { await worker.tick(); await sleep(35); }
    assert.ok(reports.has(run), "worker did not finish " + run);
    return reports.get(run)!;
  };
  jobs.push(job(1));
  const first = await until(1);
  assert.equal(first.outcome, "done");
  assert.match(first.detail!, /## 检查报告\n\n中文正文/);
  assert.deepEqual(first.usage, { input: 12, output: 4, cached: 3 });
  assert.ok(first.session);
  jobs.push(job(2, first.session));
  const resumed = await until(2);
  assert.equal(resumed.session, first.session);
  assert.equal(resumed.usage, undefined);
  jobs.push(job(3));
  assert.notEqual((await until(3)).session, first.session);
  for (const [run, mode, reason] of [[4, "missing", /会话/], [5, "deny", /权限/], [6, "nonzero", /最终结果/]] as const) {
    process.env.AGY_FIXTURE_MODE = mode;
    jobs.push(job(run, first.session));
    const report = await until(run);
    assert.equal(report.outcome, "cancelled");
    assert.match(report.summary!, reason);
  }
  const waitForInvocation = async (count: number) => {
    for (let index = 0; index < 200; index++) {
      if ((await readFile(log, "utf8")).trim().split("\n").length >= count) return;
      await sleep(50);
    }
    assert.fail("agy did not start");
  };
  process.env.AGY_FIXTURE_MODE = "wait";
  jobs.push(job(7));
  await worker.tick();
  await waitForInvocation(7);
  cancel = [7];
  await worker.tick();
  clock += 12_000;
  assert.equal((await until(7)).outcome, "cancelled");
  const timed = job(8);
  timed.agent.timeout = 1;
  jobs.push(timed);
  await worker.tick();
  await waitForInvocation(8);
  clock += 62_000;
  await worker.tick();
  clock += 12_000;
  assert.match((await until(8)).summary!, /超过/);
  process.env.AGY_FIXTURE_MODE = "missing-before-launch";
  jobs.push(job(9, first.session));
  assert.match((await until(9)).summary!, /确认原会话/);
  process.env.AGY_FIXTURE_MODE = "bad-receipt";
  jobs.push(job(10));
  const repaired = await until(10);
  assert.equal(repaired.outcome, "cancelled");
  assert.match(repaired.summary!, /需人工核对.*回执验收/);
  assert.ok(repaired.session);

  process.env.AGY_FIXTURE_MODE = "missing-before-launch";
  const recovering = job(11, first.session);
  const runDirectory = join(home, "hub", "worker", "runs", "11-1");
  await mkdir(runDirectory);
  await writeFile(join(runDirectory, "entry.json"), JSON.stringify({
    run: 11, attempt: 1, token: recovering.token, job: recovering, dir: runDirectory,
    prompt: "", turn: 0, session: first.session, resume: first.session, repairs: 0, triedFresh: false,
  }));
  const recovered = await until(11);
  assert.equal(recovered.outcome, "cancelled");
  assert.match(recovered.summary!, /确认原会话/);

  process.env.AGY_FIXTURE_MODE = "large-output";
  jobs.push(job(12));
  const large = await until(12);
  assert.equal(large.outcome, "done");
  assert.match(large.detail!, /中文正文/);

  const initHome = join(home, "init-agy");
  const args = [join(import.meta.dirname, "../agent-autoloop/bin/agent-autoloop.ts"), "init", "--no-service", "--agent", "antigravity"];
  const runCli = promisify(execFile);
  const options = { cwd: workspace, env: { ...process.env, HOME: home, USERPROFILE: home, AGENT_AUTOLOOP_HOME: initHome },
    timeout: 20_000, windowsHide: true };
  await assert.rejects(runCli(process.execPath, args, options), /需显式指定 --antigravity-full/);
  await runCli(process.execPath, [...args, "--antigravity-full"], options);
  const initialized = parseRouterRules(await readFile(join(initHome, "rules.json"), "utf8"));
  assert.equal(initialized.agents.antigravity.access, "full");

  delete process.env.AGY_FIXTURE_MODE;
  const beforeCancel = await readFile(log, "utf8");
  cancelAfterPreflight = 13;
  jobs.push(job(13));
  const stopped = await until(13);
  assert.equal(stopped.outcome, "cancelled");
  assert.match(stopped.summary!, /启动前已取消/);
  assert.equal(await readFile(log, "utf8"), beforeCancel);
  disconnectAfterPreflight = 14;
  jobs.push(job(14));
  const offline = await until(14);
  assert.equal(offline.outcome, "cancelled");
  assert.match(offline.summary!, /无法联系中台/);
  assert.equal(await readFile(log, "utf8"), beforeCancel);

  delete process.env.AGY_FIXTURE_MODE;
  const invocations = (await readFile(log, "utf8")).trim().split("\n").map((row) => JSON.parse(row));
  assert.equal(invocations.filter(({ argv }) => argv.includes(first.session)).length, 4);
  assert.equal(invocations.filter(({ conversation }) => conversation === repaired.session).length, 2);
  const [invocation] = invocations;
  assert.equal(await realpath(invocation.cwd), await realpath(workspace));
  assert.ok(invocation.argv.some((arg: string) => arg.startsWith("--print=") && /中文第一行\n任务第二行/.test(arg)));
  assert.ok(!invocation.argv.includes("--continue"));
  assert.ok(!invocation.argv.includes("--dangerously-skip-permissions"));
});
