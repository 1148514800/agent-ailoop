import { managerRequest } from "../services/client.ts";
import { autoStartInstalled } from "../services/autostart.ts";
import type { PauseEvidence } from "../shared/watchdog.ts";
import { watchdogAuthorizes, watchdogGrant, watchdogProxy, verifyPauseHub, withPauseGrant } from "./watchdog.ts";
import { consoleIdentityHeader } from "./console-identity.ts";
import { currentRouterStage, routerChain, routerHistory } from "./router-history.ts";
import type { Fact } from "../shared/types.ts";
import type { FeishuChatStatus } from "../shared/types.ts";
import { serveBrowserCheck } from "./browser-proof.ts";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { Buffer } from "node:buffer";
import { hubSecrets, safeFact } from "./hub.ts";
import { redactData } from "./router-context.ts";
import type { Hub } from "./hub.ts";
import { pickProjectFolder } from "./project-folder-picker.ts";
import { RouterError } from "./router.ts";
import type { RouterSettingsService } from "./router-settings.ts";
import type { createRouterMemory } from "./router-memory.ts";
import type { RouterHandler } from "./router-dispatch.ts";

const COOKIE = "autoloop_console";
const SESSION_AGE = 12 * 60 * 60;
const token = () => randomBytes(32).toString("base64url");
const equal = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const number = (value: string, zero = false) => /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)) && (zero || value !== "0");
type Session = { csrf: string; until: number; stop: AbortController };
type Row = Record<string, unknown>;

class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

async function readBody(req: IncomingMessage, max: number) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError(415, "请求必须使用 JSON。");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) throw new RequestError(413, "请求内容过长。");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readObject(req: IncomingMessage): Promise<Row> {
  const body = await readBody(req, 16_384);
  try {
    const parsed = JSON.parse(body.toString());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch { /* Invalid JSON also gets the object error. */ }
  throw new RequestError(400, "请求必须是一个 JSON 对象。");
}

type Route = { path: string; stream?: boolean; why?: boolean; historyRun?: number; chain?: boolean; fields?: string[]; answer?: boolean };

function route(method: string | undefined, url: URL, req: IncomingMessage): Route | null {
  const { pathname, searchParams } = url;
  if (method === "GET") {
    if (pathname === "/api/health") {
      if (!url.search) return { path: "/healthz" };
    } else if (pathname === "/api/state") {
      const before = searchParams.get("before");
      if (!url.search || (searchParams.size === 1 && before !== null && number(before))) {
        return { path: "/v1/state" + (before === null ? "" : "?before=" + before) };
      }
    } else if (pathname === "/api/stream") {
      const after = typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : searchParams.get("after") ?? "0";
      if ((!url.search || (searchParams.size === 1 && searchParams.has("after"))) && number(after, true)) {
        return { path: "/v1/stream?after=" + after, stream: true };
      }
    } else if (/^\/api\/runs\/[1-9]\d*\/why$/.test(pathname)) {
      const id = pathname.split("/")[3];
      const view = searchParams.get("view");
      if (number(id) && (!url.search || (searchParams.size === 1 && (view === "router" || view === "router-chain")))) {
        return { path: pathname.replace("/api/", "/v1/"), why: true, historyRun: url.search ? Number(id) : undefined, chain: view === "router-chain" };
      }
    } else return null;
    throw new RequestError(400, "查询参数不正确。");
  }
  if (method !== "POST" || url.search) return null;
  if (/^\/api\/runs\/[1-9]\d*\/cancel$/.test(pathname)) return { path: pathname.replace("/api/", "/v1/"), fields: [] };
  const card = /^\/api\/cards\/[1-9]\d*\/(answer|resolve)$/.exec(pathname);
  if (card) return { path: pathname.replace("/api/", "/v1/"), fields: card[1] === "answer" ? ["choice", "text"] : ["reason"], answer: card[1] === "answer" };
  const rule = /^\/api\/rules\/([^/]+)\/(pause|resume|run|replay)$/.exec(pathname);
  if (rule) {
    let name: string;
    try { name = decodeURIComponent(rule[1]); } catch { throw new RequestError(400, "规则名不正确。"); }
    if (!name || name === "." || name === "..") throw new RequestError(400, "规则名不正确。");
    const fields = { pause: ["reason", "until"], resume: [], run: ["subject", "reason"], replay: ["since"] }[rule[2]]!;
    return { path: "/v1/rules/" + encodeURIComponent(name) + "/" + rule[2], fields };
  }
  return null;
}

function stateForBrowser(value: Row, hub: Hub) {
  const { agents, rulesRevision, ...rest } = value;
  return {
    ...rest, hubIdentity: createHmac("sha256", hub.owner).update("autoloop-console:" + hub.url).digest("hex"),
    ...(typeof rulesRevision === "string" && /^[a-f0-9]{64}$/.test(rulesRevision) && { rulesRevision }),
    agents: Array.isArray(agents) ? (agents as Row[]).map(({ id, name, use, worker, seenAt, online, totals }) =>
      ({ id, name, use, worker, seenAt, online, totals })) : agents,
  };
}

async function pipeFacts(upstream: Response, res: ServerResponse, signal: AbortSignal, secrets: () => Promise<string[]>) {
  if (!upstream.body) throw new Error("Missing stream");
  res.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no" });
  res.flushHeaders();
  const reader = upstream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      let privateValues: string[] | undefined;
      let end = buffer.indexOf("\n\n");
      while (end !== -1) {
        const line = buffer.slice(0, end).split("\n").find((item) => item.startsWith("data: "));
        buffer = buffer.slice(end + 2);
        if (line) {
          const fact = safeFact(JSON.parse(line.slice(6)));
          privateValues ??= await secrets();
          if (!res.write("id: " + fact.seq + "\nevent: fact\ndata: " + JSON.stringify(redactData(fact, privateValues)) + "\n\n")) {
            await once(res, "drain", { signal });
          }
        }
        end = buffer.indexOf("\n\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    res.end();
  }
}

// Only these routes share the same session lifetime, body format and Router authority.
type RouterAction = (router: RouterHandler, signal: AbortSignal, body: Row, origin: string) => Promise<unknown>;
const routerActions = new Map<string, RouterAction>([
  ["GET /api/router/agent-models", (router, signal) => router.agentModels(signal)],
  ["GET /api/router/agents/scan", (router, signal) => router.agentScan(signal)],
  ["GET /api/router/model-options", (router, signal) => router.modelOptions(signal)],
  ["GET /api/router/plans", (router, signal) => router.listPlans(signal)],
  ["GET /api/router/projects", (router, signal) => router.projects(signal)],
  ["GET /api/router/project-options", (router, signal) => router.projectOptions(signal)],
  ["POST /api/router/agents/options", (router, signal, body) => router.agentOptions(body, signal)],
  ["POST /api/router/agents/discover", (router, signal) => router.discoverAgents(signal)],
  ["POST /api/router/agents", (router, signal, body) => router.registerAgent(body, signal)],
  ["POST /api/router/message", (router, signal, body) => router(body, signal, "auto")],
  ["POST /api/router/task", (router, signal, body) => router(body, signal, "direct")],
  ["POST /api/router/plans", (router, signal, body) => router.changePlan(body, signal)],
  ["POST /api/router/plans/source", (router, signal, body) => router.changeTierSource(body, signal)],
  ["POST /api/router/plans/probe", (router, signal, body, origin) => router.planProbe(body, signal, origin)],
  ["POST /api/router/plans/verify", (router, signal, body) => router.verifyPlan(body, signal)],
  ["POST /api/router/projects", (router, signal, body) => router.changeProject("create", body, signal)],
  ["POST /api/router/projects/remove", (router, signal, body) => router.changeProject("remove", body, signal)],
  ["POST /api/router/projects/profile", (router, signal, body) => router.changeProfile(body, signal)],
]);

export function createConsole(options: {
  loadHub(): Promise<Hub>; router?: RouterHandler;
  routerSettings?: RouterSettingsService;
  routerMemory?: ReturnType<typeof createRouterMemory>;
  pickFolder?: typeof pickProjectFolder;
  feishuStatus?: () => FeishuChatStatus;
  instance?: string;
  watchdogHome?: string;
  frontend?(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}) {
  const sessions = new Map<string, Session>();
  const cookie = (id: string) => COOKIE + "=" + id + "; Path=/; Max-Age=" + SESSION_AGE + "; HttpOnly; SameSite=Strict";
  const remove = (id: string) => { sessions.get(id)?.stop.abort(); sessions.delete(id); };
  const credentials = async (hub?: Hub) => options.routerMemory?.secrets(hub) ?? hubSecrets(hub ?? null);
  const server = createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("content-security-policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; style-src 'self'; img-src 'self' data:");
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    async function reply(status: number, value: unknown, hub?: Hub) {
      const safe = redactData(value, await credentials(hub));
      if (!res.destroyed) json(res, status, safe);
    }
    try {
      if (req.headers.host !== new URL(origin).host || !req.url?.startsWith("/") || req.url.startsWith("//") || req.url.includes("\\")) {
        throw new RequestError(403, "请用终端显示的本机地址打开控制台。");
      }
      const url = new URL(req.url, origin);
      if (url.pathname.startsWith("/router-browser-check/") && await serveBrowserCheck(req, res, url)) return;
      if (!url.pathname.startsWith("/api/")) {
        if ((req.method === "GET" || req.method === "HEAD") && options.frontend) return await options.frontend(req, res);
        throw new RequestError(404, "没有这个地址。");
      }
      const local = req.socket.remoteAddress === "127.0.0.1" || req.socket.remoteAddress === "::ffff:127.0.0.1";
      if (url.pathname === "/api/router/events/github" && req.method === "POST" && !url.search) {
        if (req.headers.origin || req.headers["sec-fetch-site"] || !local) {
          throw new RequestError(403, "事件入口仅接受本机签名转发。");
        }
        if (!options.routerMemory) throw new RouterError(503, "控制台未加载会话服务。");
        return await reply(202, options.routerMemory.receiveEvent(req.headers, await readBody(req, 256 * 1024)));
      }
      if (url.pathname.startsWith("/api/internal/watchdog/")) {
        const home = options.watchdogHome;
        const memory = options.routerMemory;
        if (!home || !memory || url.search || req.headers.origin || req.headers["sec-fetch-site"] ||
          req.socket.remoteAddress !== "127.0.0.1" || !watchdogAuthorizes(home, req.headers.authorization)) {
          throw new RequestError(403, "监督接口仅接受受保护的本机请求。");
        }
        const path = url.pathname.slice("/api/internal/watchdog/".length);
        if (path === "sample" && req.method === "GET") {
          const router = await options.routerSettings?.config().then(() => "configured", () => "unknown") ?? "unknown";
          try { return await reply(200, { ...memory.supervision(), router }); }
          catch { return json(res, 200, { database: false, at: Date.now(), router, coordinator: null, proactive: null,
            facts: { active: false, identity: null, sequence: null } }); }
        }
        if (req.method === "POST") {
          const body = await readObject(req);
          if (path === "pause" && typeof body.operation === "string" && body.evidence && typeof body.evidence === "object") {
            const evidence = body.evidence as PauseEvidence;
            const verified = await verifyPauseHub(options.loadHub, evidence);
            const state = verified ? withPauseGrant(home, body.operation, evidence, () => memory.pauseForSupervision(evidence)) : "declined";
            return json(res, 200, { state });
          }
          if ((path === "review" || path === "receipt") && typeof body.id === "string" && /^[a-f0-9-]{36}$/.test(body.id) &&
            typeof body.operation === "string" && /^(review|receipt):[a-f0-9-]{36}$/.test(body.operation) && body.operation.startsWith(path + ":") &&
            watchdogGrant(home, body.operation, path, body.id)) {
            return json(res, 200, { state: await memory.reviewForSupervision(body.id, AbortSignal.timeout(5000), path === "receipt") });
          }
        }
        throw new RequestError(403, "监督操作未获授权。");
      }
      if ((req.headers.origin && req.headers.origin !== origin) ||
          (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin") ||
          (req.method === "POST" && req.headers.origin !== origin)) {
        throw new RequestError(403, "请求来源与控制台地址不一致。");
      }
      const id = req.headers.cookie?.split(/;\s*/).find((part) => part.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1) ?? "";
      const now = Date.now();
      const session = sessions.get(id);
      if (session && session.until <= now) remove(id);
      if (url.pathname === "/api/session" && !url.search) {
        if (req.method === "HEAD") {
          if (options.instance) res.setHeader(consoleIdentityHeader, options.instance);
          return void res.writeHead(204).end();
        }
        if (req.method === "GET") {
          if (session && sessions.has(id)) return json(res, 200, { csrf: session.csrf });
          for (const [old, entry] of sessions) if (entry.until <= now) remove(old);
          if (sessions.size >= 32) remove(sessions.keys().next().value!);
          const fresh = token();
          const csrf = token();
          sessions.set(fresh, { csrf, until: now + SESSION_AGE * 1000, stop: new AbortController() });
          res.setHeader("set-cookie", cookie(fresh));
          return json(res, 200, { csrf });
        }
      }
      if (!session || !sessions.has(id)) throw new RequestError(401, "本机会话已失效，请刷新页面。");
      if (req.method === "POST") {
        const csrf = req.headers["x-console-csrf"];
        if (typeof csrf !== "string" || !equal(csrf, session.csrf)) throw new RequestError(403, "页面验证已失效，请刷新后重试。");
      }
      const requestSignal = (expireAtSessionEnd: boolean) => {
        const gone = new AbortController();
        res.once("close", () => gone.abort());
        const signals = [gone.signal, session.stop.signal];
        if (expireAtSessionEnd) signals.push(AbortSignal.timeout(Math.max(1, session.until - Date.now())));
        return AbortSignal.any(signals);
      };
      if (options.watchdogHome && url.pathname === "/api/services" && !url.search) {
        if (req.method === "GET") {
          const service = await managerRequest("/status").catch(() => null);
          return await reply(200, { service, login: autoStartInstalled() });
        }
        if (req.method === "POST") {
          const body = await readObject(req);
          if (Object.keys(body).length !== 2 || typeof body.recover !== "boolean" || typeof body.watchdog !== "boolean") {
            throw new RequestError(400, "服务配置无效。");
          }
          const result = await managerRequest("/command", { action: "settings", ...body });
          return await reply(200, result);
        }
      }
      if (options.watchdogHome && (url.pathname === "/api/watchdog" || url.pathname.startsWith("/api/watchdog/")) &&
          (req.method === "GET" || req.method === "POST")) {
        const body = req.method === "POST" ? await readObject(req) : undefined;
        let result;
        try { result = await watchdogProxy(options.watchdogHome, url, body); }
        catch { throw new RequestError(503, "Watchdog 不可用，请在本机启动监督服务。"); }
        if (!result) throw new RequestError(404, "找不到监督接口。");
        return await reply(result.status, result.value);
      }
      if (req.method === "GET" && url.pathname === "/api/feishu/status" && !url.search) {
        return await reply(200, options.feishuStatus?.() ?? { entry: "disabled", receive: "unverified", error: null });
      }
      if (req.method === "POST" && url.pathname === "/api/router/projects/pick-folder" && !url.search) {
        if (!local) {
          throw new RequestError(403, "文件夹选择只能从本机控制台打开。");
        }
        if (Object.keys(await readObject(req)).length) throw new RequestError(400, "文件夹选择无需参数。");
        const signal = requestSignal(true);
        const directory = await (options.pickFolder ?? pickProjectFolder)(signal);
        if (!res.destroyed) await reply(200, { directory });
        return;
      }
      const conversations = "/api/router/conversations";
      if (url.pathname === conversations || url.pathname.startsWith(conversations + "/")) {
        if (!options.routerMemory) throw new RouterError(503, "控制台未加载会话服务。");
        if (req.method !== "GET" && req.method !== "POST") throw new RequestError(405, "会话请求方法不支持。");
        const signal = requestSignal(false);
        const streaming = req.method === "POST" && url.pathname.endsWith("/messages") && req.headers.accept === "application/x-ndjson";
        const preview = (answer: string) => {
          if (signal.aborted || res.destroyed || res.writableNeedDrain) return;
          if (!res.headersSent) res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
          res.write(JSON.stringify({ answer }) + "\n");
        };
        try {
          const result = await options.routerMemory.route(req.method, url, req.method === "POST" ? await readObject(req) : {}, signal,
            streaming ? preview : undefined);
          if (res.destroyed) return;
          if (res.headersSent) res.end(JSON.stringify({ turn: redactData(result, await credentials()) }) + "\n");
          else await reply(200, result);
        } catch (error) {
          if (!res.headersSent) throw error;
          res.end();
        }
        return;
      }
      if (url.pathname === "/api/router/event-sources" && !url.search && (req.method === "GET" || req.method === "POST")) {
        if (!options.routerMemory) throw new RouterError(503, "控制台未加载会话服务。");
        if (!local) {
          throw new RequestError(403, "事件来源只能从本机控制台管理。");
        }
        const body = req.method === "POST" ? await readObject(req) : undefined;
        if (body && body.test !== true) {
          const projects = await options.router?.projects(session.stop.signal);
          if (!projects?.projects.some(({ id, scope, error }) => id === body.project && scope && !error)) {
            throw new RouterError(400, "请选择已有的有效项目。");
          }
        }
        return await reply(200, options.routerMemory.eventSettings(body));
      }
      const settingsPath = "/api/router/config";
      const readSettings = req.method === "GET" && url.pathname === settingsPath;
      const settingsAction = req.method !== "POST" ? undefined :
        url.pathname === settingsPath ? "save" : url.pathname === settingsPath + "/test" ? "test" :
          url.pathname === settingsPath + "/test-and-save" ? "test-and-save" : undefined;
      if ((readSettings || settingsAction) && !url.search) {
        if (!local) {
          throw new RequestError(403, "只能从本机控制台管理 AI 配置。");
        }
        if (!options.routerSettings) throw new RouterError(503, "控制台未加载 AI 配置服务。");
        const signal = requestSignal(false);
        const result = settingsAction ? await options.routerSettings.apply(await readObject(req), req.headers["if-match"], settingsAction, signal)
          : await options.routerSettings.read();
        if (!res.destroyed) {
          res.setHeader("etag", result.revision);
          await reply(200, "tested" in result ? { settings: result.settings, tested: result.tested } : result.settings);
        }
        return;
      }
      const action = !url.search && routerActions.get(req.method + " " + url.pathname);
      if (action) {
        if (!local && url.pathname.startsWith("/api/router/agents")) throw new RequestError(403, "只能在本机管理助手。");
        if (!options.router) throw new RouterError(503, "控制台未加载 AI Router。");
        const signal = requestSignal(true);
        const result = await action(options.router, signal, req.method === "POST" ? await readObject(req) : {}, origin);
        if (!res.destroyed) await reply(200, result);
        return;
      }
      const target = route(req.method, url, req);
      if (!target) throw new RequestError(404, "控制台没有开放这个接口。");
      const body = target.fields ? await readObject(req) : undefined;
      if (body && (Object.keys(body).some((key) => !target.fields!.includes(key)) ||
          (target.answer && Object.keys(body).length !== 1))) throw new RequestError(400, "提交字段不正确。");

      let hub: Hub;
      try { hub = await options.loadHub(); }
      catch { throw new RequestError(503, "无法读取本机中台配置。请检查 config.json 的本人密钥和回环地址。"); }
      if (body && JSON.stringify(redactData(body, await credentials(hub))) !== JSON.stringify(body)) {
        throw new RequestError(400, "提交包含本机凭据，请移除后重试。");
      }
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      const sessionTime = AbortSignal.timeout(Math.max(1, session.until - Date.now()));
      const active = AbortSignal.any([gone.signal, session.stop.signal, sessionTime]);
      const deadline = setTimeout(() => gone.abort(), 12_000);
      try {
        const upstream = await fetch(hub.url + target.path, {
          method: req.method, redirect: "error", signal: active,
          headers: { ...(target.path !== "/healthz" && { authorization: "Bearer " + hub.owner }), ...(body && { "content-type": "application/json" }) },
          ...(body && { body: JSON.stringify(body) }),
        });
        if (target.stream && upstream.ok && upstream.headers.get("content-type")?.startsWith("text/event-stream")) {
          clearTimeout(deadline);
          return await pipeFacts(upstream, res, active, () => credentials(hub));
        }
        const value = await upstream.json();
        if (!upstream.ok) {
          if (upstream.status === 401) throw new RequestError(502, "中台拒绝了本机配置中的本人密钥。");
          if (upstream.status >= 500) throw new RequestError(502, "中台暂时无法完成请求。");
          return await reply(upstream.status, { error: typeof value?.error === "string" ? value.error : "中台拒绝了请求。" }, hub);
        }
        if (target.stream) throw new Error("Invalid stream response");
        if (target.historyRun) {
          const history = routerHistory(target.historyRun, value as Fact[]);
          const dispatch = history?.run.events[0]?.subject?.slice(5);
          if (history && dispatch && !target.chain) history.sidebar = options.routerMemory?.sidebarTask(dispatch);
          if (!history || !target.chain) return await reply(200, history, hub);
          const chain = await routerChain(history, value as Fact[], async (id) => {
            try {
              const response = await fetch(hub.url + "/v1/runs/" + id + "/why", {
                redirect: "error", signal: AbortSignal.any([active, AbortSignal.timeout(2000)]),
                headers: { authorization: "Bearer " + hub.owner },
              });
              if (!response.ok) { await response.body?.cancel(); return null; }
              return await response.json() as Fact[];
            } catch { return null; }
          });
          if (chain.incomplete) {
            const root = history.run.events[0];
            const key = root?.subject && "router-" + root.subject.slice(5);
            const anchor = key && (value as Fact[]).flatMap(({ changes }) => changes)
              .find(({ table, row }) => table === "events" && row?.key === key && row?.source === root.source)?.row?.id;
            if (key && typeof anchor === "number") {
              try {
                const response = await fetch(hub.url + "/v1/runs/" + target.historyRun + "/task?" +
                  new URLSearchParams({ anchor: String(anchor), anchorKey: key, reports: "1" }), {
                  redirect: "error", signal: AbortSignal.any([active, AbortSignal.timeout(2000)]),
                  headers: { authorization: "Bearer " + hub.owner },
                });
                if (response.ok) chain.current = currentRouterStage(history, await response.json());
                else await response.body?.cancel();
              } catch { /* The historical view still shows which links could not be read. */ }
            }
          }
          return await reply(200, { history, chain }, hub);
        }
        return await reply(upstream.status, target.why ? (value as Row[]).map((fact) => safeFact(fact, true)) : target.path.startsWith("/v1/state") ? stateForBrowser(value, hub) : value, hub);
      } catch (error) {
        if (error instanceof RequestError) throw error;
        if (res.headersSent) { res.end(); return; }
        throw new RequestError(502, req.method === "POST"
          ? "提交结果暂未确认。请先刷新状态，核对是否已经生效。"
          : "无法读取中台响应。请确认中台已经启动。");
      } finally { clearTimeout(deadline); }
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      if (!req.complete) res.setHeader("connection", "close");
      const safe = error instanceof RequestError || error instanceof RouterError;
      if (safe) {
        try { return await reply(error.status, { error: error.message }); }
        catch { /* A failed credential read must never expose the original error. */ }
      }
      json(res, 500, { error: "控制台暂时无法处理请求。" });
    }
  });
  return server;
}
