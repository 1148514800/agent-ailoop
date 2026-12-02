import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync, renameSync } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { powershell, psQuote } from "../agent-autoloop/host/command.ts";
import { routerFields } from "../shared/router-settings.ts";
import type { RouterField, RouterSettings } from "../shared/router-settings.ts";
import { classify, pairedRouterConfig, routerEndpoint, RouterError, RouterModelError } from "./router.ts";
import type { RouterModelConfig } from "./router.ts";
import { editRouterEnv } from "./router-dotenv.ts";
import { withProjectLock } from "./router-rule-config.ts";

const variables: Record<RouterField, string> = {
  enabled: "AUTOLOOP_ROUTER_ENABLED",
  baseUrl: "AUTOLOOP_ROUTER_BASE_URL",
  apiKey: "AUTOLOOP_ROUTER_API_KEY",
  model: "AUTOLOOP_ROUTER_MODEL",
};
const maximum = 65_536;

function inputOf(body: Record<string, unknown>) {
  const { enabled, baseUrl, model, apiKey } = body;
  const text = (value: unknown, limit: number): value is string =>
    typeof value === "string" && value.length <= limit && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
  if (Object.keys(body).some((field) => !routerFields.includes(field as RouterField)) ||
      typeof enabled !== "boolean" || !text(baseUrl, 2048) || !text(model, 256) ||
      (apiKey !== undefined && (!text(apiKey, 8192) || !/^[\x21-\x7e]+$/.test(apiKey.trim())))) {
    throw new RouterError(400, "请检查 AI 地址、模型或新密钥的格式。");
  }
  return { enabled, baseUrl: baseUrl.trim(), model: model.trim(), apiKey: apiKey?.trim() };
}

function publicModelError(error: RouterModelError) {
  if (error.kind === "timeout") return "模型响应超时。请稍后重试。";
  if (error.kind === "connection") return "无法连接 API 地址。请检查地址和网络。";
  if (error.kind === "protocol") return "模型返回的内容不符合 AI Router 协议。";
  switch (error.upstreamStatus) {
    case 401: case 403: return "API Key 无效，或没有使用该模型的权限。";
    case 400: case 404: case 422: return "模型不存在或不可用，请核对模型 ID 和 API 地址。";
    case 429: return "模型服务限制了请求频率，请稍后重试。";
    default: return "模型服务暂时无法完成请求。";
  }
}

function restrictWindowsFile(file: string) {
  if (process.platform !== "win32") return;
  powershell(
    "$acl = [Security.AccessControl.FileSecurity]::new(); " +
    "$acl.SetAccessRuleProtection($true, $false); " +
    "$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User; " +
    "foreach ($sid in @($owner, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) { " +
    "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow')) }; " +
    "[IO.File]::SetAccessControl(" + psQuote(file) + ", $acl)", 10_000);
}

export function createRouterSettings(project: string, options: { env?: NodeJS.ProcessEnv; request?: typeof fetch; timeoutMs?: number } = {}) {
  const root = realpathSync(project);
  const identity = lstatSync(root, { bigint: true });
  const file = join(root, ".env.local");
  const env = options.env ?? process.env;
  const secret = randomBytes(32);
  const digest = (input: unknown) => createHmac("sha256", secret).update(JSON.stringify(input)).digest("base64url");
  const stamp = (info: { dev: bigint; ino: bigint; mode: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
    [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");
  const changed = () => new RouterError(409, "AI 配置已变更，请重新加载后再试。");
  let requestOrder = 0;
  let verification: { revision: string; order: number; state: "verified" | "failed" } | undefined;
  const note = (revision: string, order: number, state: "verified" | "failed") => {
    if (!verification || order >= verification.order) verification = { revision, order, state };
  };
  const checkCancelled = (signal: AbortSignal) => {
    if (signal.aborted) throw new RouterError(408, "配置操作已取消。");
  };
  type ObservedConfig = RouterModelConfig & { revision: string; order: number };

  async function checkRoot(writing = false) {
    const current = await lstat(root, { bigint: true });
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino ||
        (writing && process.platform !== "win32" && (current.uid !== BigInt(process.getuid!()) || (current.mode & 0o022n)))) {
      throw new RouterError(409, "项目目录已被替换或权限过宽，无法安全保存 AI 配置。");
    }
  }

  async function snapshot() {
    await checkRoot();
    let info;
    try { info = await lstat(file, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { raw: "", stamp: "" };
      throw error;
    }
    if (!info.isFile() || info.nlink !== 1n || info.size > BigInt(maximum)) {
      throw new RouterError(409, "AI 配置必须是本机普通文件，且大小不得超过 64 KiB。");
    }
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const signature = stamp(info);
      if (stamp(await handle.stat({ bigint: true })) !== signature) throw changed();
      const buffer = Buffer.alloc(Number(info.size) + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== Number(info.size) || stamp(await handle.stat({ bigint: true })) !== signature ||
          stamp(await lstat(file, { bigint: true })) !== signature) throw changed();
      await checkRoot();
      try {
        const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
        if (raw.includes("\0") || raw.startsWith("\uFEFF")) throw new Error();
        return { raw, stamp: signature };
      } catch { throw new RouterError(409, "AI 配置必须使用无 BOM 的 UTF-8 文本。"); }
    } finally { await handle.close(); }
  }

  async function current() {
    const saved = await snapshot();
    const disk = parseEnv(saved.raw);
    const environment = { ...env };
    const overrides = routerFields.filter((field) => environment[variables[field]] !== undefined);
    const all = Object.fromEntries(routerFields.map((field) => [variables[field], environment[variables[field]] ?? disk[variables[field]]]));
    const revision = '"' + digest([saved.stamp, saved.raw, all, overrides]) + '"';
    return { saved, disk, overrides, all, revision };
  }

  function fingerprint(all: NodeJS.ProcessEnv, overrides: RouterField[]) {
    return digest([routerFields.map((field) => all[variables[field]]?.trim() ?? ""), overrides]);
  }

  function statusOf({ disk, all, overrides, revision }: Awaited<ReturnType<typeof current>>) {
    const fileSource = routerFields.some((field) => !overrides.includes(field) && disk[variables[field]] !== undefined);
    const kind = overrides.length ? (fileSource ? "mixed" : "environment") : (fileSource ? "file" : "none");
    const enabled = all[variables.enabled]?.trim() === "true";
    const hasApiKey = !!all[variables.apiKey]?.trim();
    const baseUrl = all[variables.baseUrl]?.trim() ?? "";
    const model = all[variables.model]?.trim() ?? "";
    const hide = (text: string) => [all[variables.apiKey]?.trim(), disk[variables.apiKey]?.trim()]
      .some((key) => key && (text.includes(key) || (key.isWellFormed() && text.includes(encodeURIComponent(key))))) ? "" : text;
    let safeBase = "";
    try { routerEndpoint(baseUrl); safeBase = hide(baseUrl); } catch {}
    let valid = false;
    try { pairedRouterConfig(env, all); valid = true; } catch {}

    const settings: RouterSettings = {
      enabled, baseUrl: safeBase, model: hide(model), hasApiKey, source: { kind, overrides }, valid,
      connection: valid && verification?.revision === revision ? verification.state : "unverified",
    };
    return { settings, revision };
  }

  async function replace(before: Awaited<ReturnType<typeof current>>, raw: string, signal: AbortSignal) {
    const temp = file + "." + randomUUID() + ".tmp";
    await checkRoot(true);
    const handle = await open(temp, "wx", 0o600);
    try {
      restrictWindowsFile(temp);
      const info = await handle.stat({ bigint: true });
      if (!info.isFile() || info.nlink !== 1n || stamp(info) !== stamp(await lstat(temp, { bigint: true }))) throw changed();
      await handle.writeFile(raw, "utf8");
      await handle.sync();
      const staged = stamp(await handle.stat({ bigint: true }));
      await handle.close();
      checkCancelled(signal);
      if ((await current()).revision !== before.revision || stamp(await lstat(temp, { bigint: true })) !== staged) throw changed();
      await checkRoot(true);
      checkCancelled(signal);
      renameSync(temp, file);
    } finally {
      await handle.close().catch(() => {});
      await unlink(temp).catch(() => {});
    }
  }

  return {
    async read() { return statusOf(await current()); },
    async config(): Promise<ObservedConfig> {
      const order = ++requestOrder;
      const active = await current();
      return { ...pairedRouterConfig(env, active.all), revision: active.revision, order };
    },
    async observe(config: RouterModelConfig & Partial<ObservedConfig>, state: "verified" | "failed", signal: AbortSignal) {
      const active = await current();
      if (!signal.aborted && config.revision === active.revision && config.order !== undefined) note(active.revision, config.order, state);
    },
    async apply(body: Record<string, unknown>, revision: string | undefined, action: "test" | "save" | "test-and-save", signal: AbortSignal) {
      const order = ++requestOrder;
      checkCancelled(signal);
      const draft = inputOf(body);
      const before = await current();
      if (revision !== before.revision) throw changed();
      const updates: Record<string, string> = {};
      for (const field of routerFields) {
        const value = draft[field];
        if (value === undefined) continue;
        const text = String(value);
        const name = variables[field];
        if (before.overrides.includes(field)) {
          if (field === "apiKey" || text !== before.all[name]?.trim()) {
            throw new RouterError(409, "进程环境变量正在覆盖该配置，请从启动环境修改后重新打开控制台。");
          }
        } else updates[name] = text;
      }

      const all = { ...before.all, ...updates };
      const base = all[variables.baseUrl] ?? "";
      const key = all[variables.apiKey]?.trim() ?? "";
      if (base || draft.enabled || action !== "save") {
        const next = routerEndpoint(base).href;
        let previous;
        try { previous = routerEndpoint(before.all[variables.baseUrl] ?? "").href; } catch {}
        if (next !== previous && !draft.apiKey && key) {
          throw new RouterError(400, "更换 API 地址时必须重新明确输入 API Key。");
        }
      }
      if (key && [base, draft.model].some((value) => value.includes(key) || (key.isWellFormed() && value.includes(encodeURIComponent(key))))) {
        throw new RouterError(400, "请勿将 API Key 写入地址或模型 ID。");
      }
      // Validate disabled drafts too when testing, without enabling the saved Router.
      const config = draft.enabled || action !== "save" ? pairedRouterConfig(env, { ...all, [variables.enabled]: "true" }) : undefined;
      const changedFields = Object.fromEntries(Object.entries(updates).filter(([field, value]) => before.disk[field] !== value));
      const raw = action !== "test" && Object.keys(changedFields).length ? editRouterEnv(before.saved.raw, changedFields, Object.values(variables)) : before.saved.raw;
      if (Buffer.byteLength(raw) > maximum) throw new RouterError(409, "保存后 AI 配置超过 64 KiB。");
      const target = fingerprint(all, before.overrides);

      if (config && action !== "save") {
        try {
          const result = await classify(config, "请直接回答：1 加 1 等于几？", signal, options.request, options.timeoutMs ?? 60_000);
          if (result.action !== "reply") throw new RouterModelError(502, "", "protocol");
        } catch (error) {
          if (!(error instanceof RouterModelError)) throw error;
          if (!signal.aborted && fingerprint(before.all, before.overrides) === target &&
              (await current()).revision === before.revision) note(before.revision, order, "failed");
          throw new RouterError(error.status, publicModelError(error));
        }
      }
      checkCancelled(signal);
      if (action === "test") {
        const active = await current();
        checkCancelled(signal);
        if (active.revision !== before.revision) throw changed();
        if (fingerprint(active.all, active.overrides) === target) note(active.revision, order, "verified");
        return { ...statusOf(active), tested: true };
      }
      try {
        return await withProjectLock(file, signal, async () => {
          checkCancelled(signal);
          if ((await current()).revision !== before.revision) throw changed();
          if (raw !== before.saved.raw) await replace(before, raw, signal);
          const active = await current();
          if (fingerprint(active.all, active.overrides) !== target || active.saved.raw !== raw) throw changed();
          if (action === "test-and-save") note(active.revision, ++requestOrder, "verified");
          return { ...statusOf(active), tested: action !== "save" };
        });
      } catch (error) {
        if (signal.aborted && !(error instanceof RouterError)) checkCancelled(signal);
        if (error instanceof RouterError) throw error;
        throw new RouterError(503, "无法保存 AI 配置，请检查本机目录权限。");
      }
    },
  };
}

export type RouterSettingsService = ReturnType<typeof createRouterSettings>;
