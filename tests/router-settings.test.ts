// Login, test requests and file updates must not disclose credentials, dispatch work, or overwrite a concurrent edit.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, get as httpGet } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createConsole } from "../server/proxy.ts";
import { localRouterConfig, routerEndpoint } from "../server/router.ts";
import { createRouterSettings } from "../server/router-settings.ts";

const key = "settings-test-key#private";
const base = "http://127.0.0.1:9876/v1";
const good = { enabled: true, baseUrl: base, model: "fixture-model", apiKey: key };
const signal = new AbortController().signal;
const modelReply = () => Response.json({ choices: [{ message: { content: JSON.stringify({ action: "reply", needs_plan: false, answer: "2" }) } }] });

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "autoloop-ai-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, path: join(root, ".env.local") };
}

test("HTTP gateways can be tested and saved without forwarding a previously saved HTTPS credential", async (t) => {
  const { root } = await setup(t);
  const baseUrl = "http://192.168.1.20:8000/v1/";
  const endpoint = baseUrl + "chat/completions";
  const calls: string[] = [];
  const service = createRouterSettings(root, { env: {}, request: async (url, init) => {
    calls.push(String(url));
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-http-key");
    return modelReply();
  } });
  const initial = await service.apply({ ...good, baseUrl: baseUrl.replace("http:", "https:") }, (await service.read()).revision, "save", signal);
  await assert.rejects(service.apply({ ...good, baseUrl, apiKey: undefined }, initial.revision, "test", signal), /重新明确输入/);
  assert.equal(calls.length, 0);
  const draft = { ...good, baseUrl, apiKey: "fixture-http-key" };
  await service.apply(draft, initial.revision, "test", signal);
  const result = await service.apply(draft, initial.revision, "test-and-save", signal);
  assert.equal(result.settings.connection, "verified");
  assert.equal(result.settings.baseUrl, baseUrl);
  assert.deepEqual(calls, [endpoint, endpoint]);
  assert.equal((await localRouterConfig(root, {})).endpoint.href, endpoint);
  assert.equal(routerEndpoint("http://model.example/v1/chat/completions").href, "http://model.example/v1/chat/completions");
  for (const invalid of ["ftp://model.example", "http://user:password@model.example", "http://model.example/?key=value", "http://model.example/#fragment"]) {
    assert.throws(() => routerEndpoint(invalid));
  }
});

test("first configuration works through the local API without a Hub or project, and never returns the API Key", async (t) => {
  const { root, path } = await setup(t);
  let hubReads = 0, calls = 0, redirected = 0;
  const model = createServer(async (req, res) => {
    if (req.url === "/redirect/chat/completions") {
      res.writeHead(307, { location: "/redirect-target" }).end();
      return;
    }
    if (req.url === "/redirect-target") {
      redirected++;
      res.end();
      return;
    }
    calls++;
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer " + key);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.model, "fixture-model");
    assert.equal(body.tools, undefined);
    assert.ok(body.max_tokens <= 480);
    assert.equal(body.messages.at(-1).content, "请直接回答：1 加 1 等于几？");
    res.end(await modelReply().text());
  }).listen(0, "127.0.0.1");
  await once(model, "listening");
  const router = createRouterSettings(root, { env: {} });
  const server = createConsole({
    routerSettings: router,
    loadHub: async () => { hubReads++; throw new Error("no Hub"); },
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close(); server.closeAllConnections();
    model.close(); model.closeAllConnections();
  });
  const address = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const config = address + "/api/router/config";
  assert.equal((await fetch(config)).status, 401);
  const session = await fetch(address + "/api/session");
  const cookie = session.headers.get("set-cookie")!.split(";")[0];
  const { csrf } = await session.json();
  const before = await fetch(config, { headers: { cookie } });
  assert.equal((await before.json()).valid, false);
  const options = { method: "POST", headers: {
    cookie, origin: address, "content-type": "application/json", "if-match": before.headers.get("etag")!,
  }, body: JSON.stringify({ ...good, baseUrl: "http://127.0.0.1:" + (model.address() as AddressInfo).port + "/v1" }) };
  assert.equal((await fetch(config + "/test", options)).status, 403);
  assert.equal((await fetch(config + "/test", { ...options, headers: { ...options.headers, origin: "http://other.test", "x-console-csrf": csrf } })).status, 403);
  const authorized = { ...options, headers: { ...options.headers, "x-console-csrf": csrf } };
  const rejectedHost = await new Promise<number | undefined>((resolve, reject) => {
    httpGet(config, { headers: { cookie, host: "other.test" } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });
  assert.equal(rejectedHost, 403);
  const redirect = await fetch(config + "/test", {
    ...authorized,
    body: JSON.stringify({ ...good, baseUrl: "http://127.0.0.1:" + (model.address() as AddressInfo).port + "/redirect" }),
  });
  assert.equal(redirect.status, 502);
  assert.equal(redirected, 0);
  const tested = await fetch(config + "/test", authorized);
  assert.equal(tested.status, 200);
  assert.equal((await tested.json()).settings.valid, false);
  await assert.rejects(stat(path), { code: "ENOENT" });
  const saved = await fetch(config + "/test-and-save", authorized);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).settings.connection, "verified");
  const get = await fetch(config, { headers: { cookie } });
  const response = await get.text();
  assert.ok(!response.includes(key));
  assert.deepEqual(Object.keys(JSON.parse(response)).sort(), ["baseUrl", "connection", "enabled", "hasApiKey", "model", "source", "valid"]);
  assert.equal((await localRouterConfig(root, {})).key, key);
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(hubReads, 0);
  assert.equal(calls, 2);
});

test("dotenv comments and unrelated multiline values survive, model is effective immediately, and changing address requires a key", async (t) => {
  const { root, path } = await setup(t);
  const existing = "# keep\r\nOTHER='line one\r\nAUTOLOOP_ROUTER_MODEL=ignore' # keep\r\n" +
    "export AUTOLOOP_ROUTER_MODEL = old # model\r\nAUTOLOOP_ROUTER_API_KEY='previous-secret'\r\n" +
    "AUTOLOOP_ROUTER_ENABLED=true\r\nAUTOLOOP_ROUTER_BASE_URL=" + base + "\r\n";
  await writeFile(path, existing);
  const service = createRouterSettings(root, { env: {}, request: async (_url, req) => {
    assert.equal(new Headers(req?.headers).get("authorization"), "Bearer previous-secret");
    return modelReply();
  } });
  const start = await service.read();
  const updated = { ...good, model: "new-model", apiKey: undefined };
  await assert.rejects(service.apply({ ...updated, baseUrl: base + "/different" }, start.revision, "test", signal), /重新明确输入/);
  assert.equal((await service.apply(updated, start.revision, "test-and-save", signal)).settings.connection, "verified");
  assert.equal(await readFile(path, "utf8"), existing.replace("= old # model", "= new-model # model"));
  assert.deepEqual(await localRouterConfig(root, {}).then(({ model, key }) => [model, key]), ["new-model", "previous-secret"]);
  await writeFile(path, (await readFile(path, "utf8")).replace("new-model", "external-model"));
  assert.equal((await service.read()).settings.connection, "unverified");
});

test("concurrent clients, malformed files and edits during testing preserve the existing configuration", async (t) => {
  const { root, path } = await setup(t);
  let unblock!: () => void, entered!: () => void;
  const pause = new Promise<void>((resolve) => { unblock = resolve; });
  const testing = new Promise<void>((resolve) => { entered = resolve; });
  const service = createRouterSettings(root, { env: {}, request: async () => { entered(); await pause; return modelReply(); } });
  const revision = (await service.read()).revision;
  const saving = service.apply(good, revision, "test-and-save", signal);
  await testing;
  await writeFile(path, "# external\n");
  unblock();
  await assert.rejects(saving, { status: 409 });
  assert.equal(await readFile(path, "utf8"), "# external\n");
  const fresh = (await service.read()).revision;
  const competing = await Promise.allSettled([
    service.apply(good, fresh, "save", signal), service.apply({ ...good, model: "other" }, fresh, "save", signal),
  ]);
  assert.equal(competing.filter((result) => result.status === "fulfilled").length, 1);
  const stable = await readFile(path, "utf8");
  for (const broken of ["UNRELATED='not closed", "AUTOLOOP_ROUTER_ENABLED=false"]) {
    await writeFile(path, stable + broken + "\n");
    const current = await service.read();
    await assert.rejects(service.apply({ ...good, model: "uncommitted" }, current.revision, "save", signal), { status: 409 });
    assert.equal(await readFile(path, "utf8"), stable + broken + "\n");
  }
  await writeFile(path, stable);
  assert.equal((await localRouterConfig(root, {})).key, key);
});

test("credentials from the process remain locked, without silently changing or transferring them", async (t) => {
  const { root, path } = await setup(t);
  const env = { AUTOLOOP_ROUTER_API_KEY: "environment-secret", AUTOLOOP_ROUTER_MODEL: "locked-model" };
  const service = createRouterSettings(root, { env });
  const start = await service.read();
  assert.deepEqual(start.settings.source.overrides, ["apiKey", "model"]);
  assert.ok(!JSON.stringify(start).includes(env.AUTOLOOP_ROUTER_API_KEY));
  await assert.rejects(service.apply(good, start.revision, "save", signal), { status: 409 });
  await assert.rejects(service.apply({ ...good, apiKey: undefined, model: "locked-model" }, start.revision, "save", signal), /重新明确输入/);
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("provider errors are translated and failed candidate tests leave previous credentials and status intact", async (t) => {
  const { root, path } = await setup(t);
  let behavior: typeof fetch = async () => modelReply();
  const service = createRouterSettings(root, { env: {}, request: (...args) => behavior(...args), timeoutMs: 20 });
  await service.apply(good, (await service.read()).revision, "test-and-save", signal);
  const stable = await readFile(path, "utf8");
  const draft = { ...good, model: "candidate-model", apiKey: undefined };
  for (const [status, expected] of [[401, /权限/], [403, /权限/], [404, /模型不存在/], [429, /频率/]] as const) {
    behavior = async () => new Response(key, { status });
    await assert.rejects(service.apply(draft, (await service.read()).revision, "test-and-save", signal),
      (error) => error instanceof Error && expected.test(error.message) && !error.message.includes(key));
  }
  behavior = async () => new Response("X".repeat(33_000));
  await assert.rejects(service.apply(draft, (await service.read()).revision, "test", signal), /协议/);
  behavior = async () => Response.json({ choices: [{ message: { content: "not-json" } }] });
  await assert.rejects(service.apply(draft, (await service.read()).revision, "test", signal), /协议/);
  behavior = async () => { throw new Error(key); };
  await assert.rejects(service.apply(draft, (await service.read()).revision, "test", signal), /无法连接/);
  behavior = async (_url, init) => new Promise((_, reject) => {
    const keepAlive = setTimeout(() => reject(new Error("expected timeout")), 500);
    init?.signal?.addEventListener("abort", () => { clearTimeout(keepAlive); reject(new Error(key)); });
  });
  await assert.rejects(service.apply(draft, (await service.read()).revision, "test", signal), /超时/);
  assert.equal((await service.read()).settings.connection, "verified");
  assert.equal(await readFile(path, "utf8"), stable);
  behavior = async () => new Response("", { status: 403 });
  await assert.rejects(service.apply(good, (await service.read()).revision, "test", signal), /权限/);
  assert.equal((await service.read()).settings.connection, "failed");
});

test("rejects symlink and replaced directory targets", { skip: process.platform === "win32" }, async (t) => {
  const { root, path } = await setup(t);
  const other = join(root, "other");
  await writeFile(other, "preserve");
  await symlink(other, path);
  const service = createRouterSettings(root, { env: {} });
  await assert.rejects(service.read(), { status: 409 });
  assert.equal(await readFile(other, "utf8"), "preserve");
  const state = await setup(t);
  const pinned = createRouterSettings(state.root, { env: {} });
  const original = state.root + "-original";
  await rename(state.root, original);
  t.after(() => rm(original, { recursive: true, force: true }));
  await symlink(root, state.root);
  await assert.rejects(pinned.read(), { status: 409 });
});

test("configuration generations reject late observations after A → B → A and cancellation does not save", async (t) => {
  const { root } = await setup(t);
  const service = createRouterSettings(root, { env: {}, request: async () => modelReply() });
  const save = async (draft: typeof good) => service.apply(draft, (await service.read()).revision, "save", signal);
  await save(good);
  const oldA = await service.config();
  await save({ ...good, model: "another-model" });
  await save(good);
  await service.observe(oldA, "failed", signal);
  assert.equal((await service.read()).settings.connection, "unverified");
  const first = await service.config();
  const second = await service.config();
  await service.observe(second, "verified", signal);
  await service.observe(first, "failed", signal);
  assert.equal((await service.read()).settings.connection, "verified");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(service.apply({ ...good, model: "cancelled" }, (await service.read()).revision,
    "test-and-save", controller.signal), { status: 408 });
  assert.equal((await service.read()).settings.model, good.model);
  assert.equal((await service.read()).settings.connection, "verified");
});
