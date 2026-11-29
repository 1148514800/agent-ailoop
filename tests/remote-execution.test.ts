import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseRules } from "../agent-autoloop/protocol/rules.ts";
import type { Job } from "../agent-autoloop/protocol/job.ts";
import { remoteWorkerPolicy } from "../scripts/remote-worker-policy.ts";
import { createConsole } from "../server/proxy.ts";
import { loadRemoteConfig, validateRemoteRoute } from "../server/remote-config.ts";

const origin = "https://agent.naijia.site";
const proxyKey = "a".repeat(64);
const remote = loadRemoteConfig(new URL("../deploy/devices.example.json", import.meta.url).pathname);

test("production rejects direct and chat-cookie access, wrong origins and missing CSRF", async (t) => {
  const app = createConsole({ loadHub: async () => { throw new Error(); }, production: { origin, proxyKey, remote },
    frontend: (_req, res) => { res.end("console"); } });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => { app.close(); app.closeAllConnections(); });
  const base = "http://127.0.0.1:" + (app.address() as AddressInfo).port;
  const call = (path: string, headers?: Record<string, string>, method = "GET") =>
    new Promise<Response>((resolve, reject) => {
      const req = request(base + path, { method, headers: { host: new URL(origin).host, ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode,
          headers: res.rawHeaders.reduce<[string, string][]>((pairs, key, index) => {
            if (index % 2 === 0) pairs.push([key, res.rawHeaders[index + 1]]);
            return pairs;
          }, []) })));
      });
      req.on("error", reject).end();
    });
  const get = call;
  assert.equal((await get("/")).status, 401);
  assert.equal((await get("/api/session", { cookie: "room_session=present" })).status, 401);
  assert.equal((await get("/api/session", { "x-naijia-console-key": "fake" })).status, 401);
  const trusted = { "x-naijia-console-key": proxyKey };
  assert.equal((await get("/api/session", { ...trusted, origin: "https://naijia.site" })).status, 403);
  assert.equal((await fetch(base + "/api/session", { headers: trusted })).status, 403);
  const session = await get("/api/session", trusted);
  assert.equal(session.status, 200);
  const cookie = session.headers.get("set-cookie")!;
  assert.match(cookie, /^__Host-autoloop_console=/);
  assert.match(cookie, /; Secure$/);
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const { csrf } = await session.json();
  const headers = { ...trusted, host: new URL(origin).host, cookie: cookie.split(";")[0], origin };
  const post = (fields: Record<string, string>) =>
    call("/api/router/projects/pick-folder", { ...headers, ...fields }, "POST");
  assert.equal((await post({})).status, 403);
  assert.equal((await post({ "x-console-csrf": csrf, origin: "https://naijia.site" })).status, 403);
  assert.equal((await post({ "x-console-csrf": csrf })).status, 409);
});

test("server project metadata binds a route to a registered device and allowed agent", () => {
  const rules = parseRules(JSON.stringify({
    sources: { console: { name: "Console" } },
    agents: { "mac-codex": { name: "Codex", use: "codex", worker: "work-mac", access: "edit" } },
    rules: [{ name: "ai-router", when: { source: "console", types: ["router.task.*"] },
      to: "mac-codex", cwd: remote.projects.default.directory, prompt: "Task", parallel: 1 }],
  }), Date.now(), "UTC");
  const route = rules.rules[0];
  assert.equal(validateRemoteRoute(remote, rules, "default", route).device, "work-mac");
  assert.throws(() => validateRemoteRoute(remote, rules, "default", { ...route, cwd: "/other/project" }), /授权/);
  assert.throws(() => validateRemoteRoute(remote, rules, "other", route), /授权/);
  rules.agents["mac-codex"].worker = "other-mac";
  assert.throws(() => validateRemoteRoute(remote, rules, "default", route), /授权/);
});

test("Worker rejects traversal, replaced directories, unrelated sessions, arbitrary programs and permission escalation", (t) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "ailoop-worker-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "state");
  const workspace = join(home, "work");
  mkdirSync(dir);
  mkdirSync(workspace);
  const target = join(home, "elsewhere");
  mkdirSync(target);
  const file = join(dir, "allowlist.json");
  const policy = { device: "mac-a", projects: { default: { directory: workspace, agents: ["mac-codex"] } },
    agents: { "mac-codex": { use: "codex", access: "edit", program: "/bin/sh" } } };
  const write = () => writeFileSync(file, JSON.stringify(policy), { mode: 0o600 });
  write();
  const guard = remoteWorkerPolicy(dir, "mac-a");
  const job = { rule: { cwd: workspace, name: "ai-router" }, agent: { id: "mac-codex", access: "edit", use: "codex" } } as Job;
  assert.equal(guard.launch(job, null).program, realpathSync("/bin/sh"));
  assert.throws(() => guard.launch({ ...job, rule: { ...job.rule, cwd: workspace + "/../elsewhere" } }, null), /授权/);
  assert.throws(() => guard.launch({ ...job, agent: { ...job.agent, access: "full" } }, null), /授权/);
  assert.throws(() => guard.launch({ ...job, agent: { ...job.agent, use: "dsh" } }, null), /独立文件系统隔离/);
  assert.throws(() => guard.launch({ ...job, agent: { ...job.agent, program: "/bin/sh" } }, null), /授权/);
  assert.throws(() => guard.launch({ ...job, rule: { ...job.rule, name: "ai-plan/other/000000000000000000000000" } }, null), /授权/);
  assert.throws(() => guard.launch(job, "unknown-session"), /会话/);
  guard.remember(job, "session-one");
  assert.equal(guard.launch(job, "session-one").program, realpathSync("/bin/sh"));
  mkdirSync(join(workspace, ".codex"));
  writeFileSync(join(workspace, ".codex", "config.toml"), "");
  assert.throws(() => guard.launch(job, null), /项目级 Codex 配置/);
  rmSync(workspace, { recursive: true });
  symlinkSync(target, workspace);
  assert.throws(() => guard.launch(job, null), /符号链接/);
  writeFileSync(join(dir, "STOP"), "");
  assert.equal(guard.paused(), true);
  assert.throws(() => guard.launch(job, null), /停止接单/);
});
