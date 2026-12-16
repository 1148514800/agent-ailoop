import { hubFingerprint } from "./router-facts.ts";
import { redactKnown } from "./router-context.ts";
import { hubSecrets } from "./hub.ts";
import { browserProbe } from "./browser-proof.ts";
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { eventRule, typeMatches } from "../agent-autoloop/kernel/rules.ts";
import { CONTINUATION_EVENT, RESTART_EVENT, STOP_EVENT } from "../agent-autoloop/protocol/job.ts";
import { rulesRevision } from "../agent-autoloop/protocol/rules.ts";
import { CODEX_EFFORTS, LOCAL_AGENT_KINDS, MODEL_PROFILES, ROUTER_MESSAGE_LIMIT, routerProjectOf } from "../shared/router.ts";
import type { ExecuteDecision, ExecutionConfig, ExecutionProfile, RouterMode, RouterProject, RouterReply, RouterResult } from "../shared/router.ts";
import type { Fact, RunState, State } from "../shared/types.ts";
import type { taskProjection } from "../agent-autoloop/kernel/query.ts";
import type { Hub } from "./hub.ts";
import { routerHistory, routerChain } from "./router-history.ts";
import { projectedProgress, taskProgress } from "../shared/router-progress.ts";
import type { TaskActionKind } from "../shared/router-controls.ts";
import type { RouterTaskMemory } from "../shared/router-memory.ts";
import { routerRecords } from "./router-records.ts";
import { agentNameTaken, discoverDefaults, editableAgent, newAgentId, antigravityCatalog, localAgent, scanAgents, validateAntigravityPlan } from "./local-agents.ts";
import { savedProviderId, prepareDshProvider, writeDshProvider, removeUnpublishedDshProvider } from "./dsh-provider.ts";
import { configuredDshRoute, dshCatalog } from "./dsh-catalog.ts";
import { CODEX_AUTO_PROOF, requestsCodex, effectiveTier, globalRevision, executionVersion, prepareAgentPlans, isProactiveAgent, resolveExecution, isPlanChoice, matchingPlans, planManagement, readPlans } from "./execution-plans.ts";
import { PreDispatchRetry, classify, parseRequirements, RouterError } from "./router.ts";
import type { routerConfig } from "./router.ts";

import { configSnapshot, dataHome, digest, eventPrefix, loadRules, parseRouterRules, replaceConfig, metadataFile, PROJECT_PREFIX,
  projectScopeOf, readProjectMetadata, ruleName, rulesFile, validProject, withProjectLock } from "./router-rule-config.ts";
import { projectManagement } from "./router-project-management.ts";
import { codexModelIds, executionConfig, isModelProfile, profileRule, saveProfile } from "./router-profiles.ts";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const STATES = new Set<RunState>(["queued", "claimed", "unknown", "done", "nothing", "cancelled"]);
const CACHE_LIMIT = 256;
type RecordOfRequest = {
  digest: string;
  reply?: RouterReply;
  pending?: Promise<RouterResult>;
};
type HubSource = Hub & { source: NonNullable<Hub["source"]> };
export type MemoryLink = { requestId: string; hubIdentity: string; projectScope: string; eventId: number | null; runId: number | null };
export type MemoryTaskProof = {
  root: number; stage: number; finished?: number | null; updated?: number | null; plan?: string; nativeSession: string | null; assistant: string; use: string;
  anchor: number; anchorKey: string; complete: boolean; executionMatches?: boolean; subscriptionRequests?: ReturnType<typeof taskProjection>["subscriptionRequests"]; subscriptionBefore?: number | null; stages: number[];
};
type ControlReceipt = { event: number; run: number | null; type: string };

export class DispatchUnknown extends RouterError {
  constructor(message = "中台未确认事件是否记录。请核对原请求。") { super(502, message); }
}
type EventSubmission = { body: object; source: string; revision: string; managed: boolean };
type EventOutcome = {
  event: number; paused: string[]; routed: string[];
  runs: { run: number; rule: string; state: RunState; attempts: number; summary: string | null; error: string | null }[];
};

async function hubRequest<T>(hub: Hub, path: string, key: string, signal: AbortSignal, submission?: EventSubmission): Promise<T> {
  try {
    const response = await fetch(hub.url + path, {
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: { authorization: "Bearer " + key, ...(submission && {
        "content-type": "application/json", "x-autoloop-source": submission.source,
        "x-autoloop-rules-revision": submission.revision,
        "x-autoloop-managed-task": submission.managed ? "1" : "0",
      }) },
      ...(submission && { method: "POST", body: JSON.stringify(submission.body) }),
    });
    if (!response.ok) {
      if (submission && response.status === 409 &&
          (await response.clone().json().catch(() => null))?.error === "中台正在维护，操作未提交。") {
        await response.body?.cancel();
        throw new RouterError(409, "中台正在维护，任务未提交。");
      }
      await response.body?.cancel();
      if (response.status === 404 && path.startsWith("/v1/events?key=")) return undefined as T;
      if (response.status === 401 || response.status === 403) {
        throw new RouterError(502, "中台拒绝了本机配置中的凭据，请检查 config.json。");
      }
      if (submission && response.status === 409) {
        throw new RouterError(409, "中台生效规则已变更，或 Source 凭据不属于配置的来源。任务未提交。");
      }
      if (submission && [400, 404, 413, 415, 422].includes(response.status)) {
        throw new RouterError(409, "中台拒绝了请求。任务未提交。");
      }
      throw new Error();
    }
    return await response.json() as T;
  } catch (error) {
    if (error instanceof RouterError) throw error;
    if (submission) throw new DispatchUnknown();
    if (path.startsWith("/v1/events?key=")) throw new PreDispatchRetry("暂时无法确认上次提交是否已记录。请保留原请求并重试。");
    if (path.startsWith("/v1/events/")) throw new PreDispatchRetry("事件已记录，暂时无法读取关联轮次。请保留原请求并重试。");
    throw new PreDispatchRetry("暂时无法核对中台规则，任务未提交。");
  }
}

type Rules = Awaited<ReturnType<typeof loadRules>>;
function projectRule(rules: Rules, id: string) {
  const name = ruleName(id);
  const rule = rules.rules.find((entry) => entry.name === name);
  if (!rule) throw new RouterError(409, "rules.json 缺少 " + name + " 规则。任务未提交。");
  return rule;
}

async function validateProject(rules: Rules, id: string, source: string) {
  const rule = projectRule(rules, id);
  if (!eventRule(rule) || rule.when.source !== source || !Object.hasOwn(rules.sources, source)) {
    throw new RouterError(409, "项目规则的 when.source 必须与 config.json 的 source.name 一致，并在 rules.json 登记。任务未提交。");
  }
  const types = [eventPrefix(id) + ".direct", eventPrefix(id) + ".plan"];
  const patterns = rule.when.types;
  if (!types.every((type) => typeMatches(patterns, type))) {
    throw new RouterError(409, rule.name + " 必须同时匹配 " + types.join(" 和 ") + "。任务未提交。");
  }
  if (!Object.hasOwn(rules.agents, rule.to)) {
    throw new RouterError(409, "项目规则的 to 必须指向已登记的 Agent。任务未提交。");
  }
  if (rule.parallel !== 1) {
    throw new RouterError(409, rule.name + " 必须设置 parallel: 1，让不同请求各自排队。任务未提交。");
  }
  if (rules.rules.some((other) => other !== rule && eventRule(other) && other.when.source === source &&
      types.some((type) => typeMatches(other.when.types, type)))) {
    throw new RouterError(409, "项目事件也会命中其他规则。请缩小其他规则的事件类型范围，任务未提交。");
  }
  const cwd = rule.cwd.replace(/^~(?=[/\\])/, homedir());
  const resolved = isAbsolute(cwd) ? await realpath(cwd).catch(() => null) : null;
  if (!resolved || !(await stat(resolved).catch(() => null))?.isDirectory()) {
    throw new RouterError(409, rule.name + " 的工作目录不存在或无法访问。任务未提交。");
  }
  return digest(JSON.stringify([resolved, rule.to, rules.agents[rule.to]]));
}

function unavailableTiers(entries: Awaited<ReturnType<typeof readPlans>>["entries"], rules: Rules, project: string, matches: ReturnType<typeof matchingPlans>) {
  return MODEL_PROFILES.filter(level => {
    const bound = effectiveTier(entries, rules, project, level);
    return bound && !matches.some(({ plan }) => !plan.proactiveOnly && plan.id === bound.plan.id);
  });
}

async function activeState(hub: Hub, signal: AbortSignal) {
  const active = await hubRequest<State & { rulesRevision: string; pinnedTaskQueue?: boolean; ruleExecutionOverrides?: boolean; ruleProviderOverrides?: boolean; agentProviderDefaults?: boolean }>(hub, "/v1/state", hub.owner, signal);
  if (!active?.rulesRevision || !/^[a-f0-9]{64}$/.test(active.rulesRevision)) {
    throw new RouterError(503, "当前中台不支持规则版本校验，请用此项目附带的中台启动。任务未提交。");
  }
  return active;
}

async function guardRevision(hub: Hub, rules: Rules, signal: AbortSignal, waitForReload = false) {
  const active = await activeState(hub, signal);
  if (active.maintenance && active.maintenance !== "normal") throw new PreDispatchRetry("中台正在维护，任务未提交。");
  if (active.rulesRevision !== rulesRevision(rules)) {
    if (waitForReload) throw new PreDispatchRetry("等待中台加载已核对的本机规则。");
    throw new RouterError(409, "中台当前生效的规则与本机文件不一致。请确认规则路径并等待中台加载。任务未提交。");
  }
  return active;
}

const redactText = redactKnown;
export function createRouter(options: {
  config(): Promise<ReturnType<typeof routerConfig>>;
  loadHub(): Promise<Hub>;
  modelKey?(): Promise<string | undefined>;
  eventKeys?(): string[];
  classify?: typeof classify;
}) {
  const recent = new Map<string, RecordOfRequest>();
  async function loadSource(): Promise<HubSource> {
    const hub = await options.loadHub().catch(() => null);
    if (!hub?.source) throw new RouterError(503, "执行任务需要在本机 config.json 配置有效的 Source 凭据。任务未提交。");
    return { ...hub, source: hub.source };
  }

  async function safeSecrets(hub: Hub | null) {
    return hubSecrets(hub, [await options.modelKey?.(), ...options.eventKeys?.() ?? []]);
  }

  function publicExecution(config: ExecutionConfig, secrets: string[]): ExecutionConfig {
    const clean = (value: string | null) => value === null ? null : redactText(value, secrets);
    return {
      agent: clean(config.agent)!, name: clean(config.name)!, use: clean(config.use)!, worker: clean(config.worker)!,
      model: clean(config.model), effort: clean(config.effort), tier: clean(config.tier),
    };
  }

  async function modelOptions(signal: AbortSignal) {
    const ids = await codexModelIds(signal);
    if (!ids.length) return { models: ids };
    const secrets = await safeSecrets(await options.loadHub().catch(() => null));
    return { models: ids.filter((id) => !secrets.some((key) => id.includes(key))) };
  }

  async function agentModels(signal: AbortSignal) {
    const [rules, hub] = await Promise.all([loadRules(), options.loadHub().catch(() => null)]);
    if (!hub) throw new RouterError(503, "无法读取本机中台连接配置。");
    await guardRevision(hub, rules, signal);
    const secrets = await safeSecrets(hub);
    return { agents: Object.fromEntries(Object.keys(rules.agents).filter((id) => !secrets.some((key) => id.includes(key)))
      .map((id) => {
        const agent = editableAgent(rules, id, hub.localWorker);
        return [id, { ...publicExecution(executionConfig(rules, id)!, secrets),
          ...(agent && { access: agent.access, revision: digest(JSON.stringify(agent)) }) }];
      })) };
  }

  async function agentOptions(body: Record<string, unknown>, signal: AbortSignal) {
    const [rules, hub] = await Promise.all([loadRules(), options.loadHub()]);
    await guardRevision(hub, rules, signal);
    const agent = typeof body.id === "string" && editableAgent(rules, body.id, hub.localWorker);
    if (!agent || digest(JSON.stringify(agent)) !== body.revision) throw new RouterError(409, "助手配置已变化，请刷新后再编辑。");
    return { workers: [agent.worker], agents: [],
      ...(agent.use === "codex" && { codexModels: (await modelOptions(signal)).models }),
      ...(agent.use === "antigravity" && { currentCatalog: await antigravityCatalog(agent.program, signal) }),
      ...(agent.use === "dsh" && { dshCatalog: await dshCatalog(),
        providerId: agent.providerRef && await savedProviderId(agent.providerRef) }) };
  }

  async function discoverAgents(signal: AbortSignal) {
    const hub = await options.loadHub();
    const worker = hub.localWorker;
    if (!worker) return { added: [], needsApproval: false };
    const initial = await loadRules();
    await guardRevision(hub, initial, signal);
    const scans = (await discoverDefaults(initial, worker, signal)).filter(item => item.adapter && item.program);
    if (!scans.length) return { added: [], needsApproval: false };
    const file = rulesFile();
    return withProjectLock(file, signal, async () => {
      const before = await configSnapshot(file);
      if (!before) throw new RouterError(503, "找不到规则文件。");
      const rules = parseRouterRules(before.raw);
      await guardRevision(hub, rules, signal, true);
      const secrets = await safeSecrets(hub);
      const rawRules = JSON.parse(before.raw);
      const added: string[] = [];
      let needsApproval = false;
      for (const item of scans) {
        if (Object.values(rules.agents).some(a => a.worker === worker && a.use === item.kind)) continue;
        if (item.kind === "antigravity") { needsApproval = true; continue; }
        if (secrets.some(key => item.program!.includes(key) || item.name.includes(key))) continue;
        const id = newAgentId(rules, item.kind);
        let name = item.name;
        for (let i = 2; agentNameTaken(rules, name); i++) name = item.name + " " + i;
        rawRules.agents[id] = { name, worker, use: item.kind, program: item.program, access: "read" };
        added.push(name);
      }
      if (added.length) {
        const raw = JSON.stringify(rawRules, null, 2) + "\n";
        const prepared = parseRouterRules(raw);
        await replaceConfig(file, before, raw, async () => {
          if (signal.aborted || (await options.loadHub()).localWorker !== worker) throw new RouterError(409, "本机执行位置已变化。");
          await guardRevision(hub, rules, signal);
        });
        await confirmLoaded(hub, prepared, file, raw);
      }
      return { added, needsApproval };
    });
  }

  async function projects(signal: AbortSignal, inventoryOnly = false, strict = false) {
    const [rules, hub, metadata] = await Promise.all([
      loadRules(), loadSource(), configSnapshot(metadataFile(rulesFile())).then(readProjectMetadata),
    ]);
    const revisionError = inventoryOnly ? undefined : await guardRevision(hub, rules, signal, strict).then(() => undefined, (error: RouterError) => {
      if (strict) throw error;
      return error.message;
    });
    const secrets = await safeSecrets(hub);
    const entries = rules.rules.flatMap((rule): RouterProject[] => {
      const id = rule.name === "ai-router" ? "default" : rule.name.startsWith(PROJECT_PREFIX) ? rule.name.slice(PROJECT_PREFIX.length) : "";
      if (!validProject(id) || rule.name !== ruleName(id)) return [];
      const entry = metadata.get(id);
      if (entry?.removed) return [];
      const managed = entry?.fingerprint === digest(JSON.stringify(rule));
      return [{ id, name: redactText(managed ? entry.name : basename(rule.cwd) || rule.name, secrets), rule: rule.name,
        ...(managed && { directory: redactText(rule.cwd, secrets) }) }];
    });
    entries.sort((a, b) => a.id === "default" ? -1 : b.id === "default" ? 1 : a.id.localeCompare(b.id));
    const classifier = await options.config().catch(() => null);
    const { entries: plans } = await readPlans();
    const globalTiers = plans.flatMap(entry => {
      const { plan } = entry;
      if (!plan.globalTier || !plan.enabled) return [];
      const agent = rules.agents[plan.agentId];
      const config = agent && executionConfig(rules, plan.agentId, { model: plan.model || null, effort: plan.effort || null,
        ...(plan.provider && { providerRef: plan.provider.ref }) });
      if (!config || secrets.some(key => [plan.name, plan.agentId, plan.model].some(field => field.includes(key)))) return [];
      return [{ plan, execution: publicExecution(config, secrets), revision: globalRevision(entry) }];
    });
    return { globalTiers, classifierModel: classifier ? redactText(classifier.model, [...secrets, classifier.key].filter(Boolean)) : null,
      projects: await Promise.all(entries.map(async (entry) => {
      const error = await validateProject(rules, entry.id, hub.source.name).then(() => revisionError, (error: RouterError) => error.message);
      if (error) return { ...entry, error };
      const base = projectRule(rules, entry.id);
      const execution = publicExecution(executionConfig(rules, base.to, base.execution)!, secrets);
      const executionRevisions: Record<string, string> = { default: executionVersion(base, rules) };
      const profiles = Object.fromEntries(MODEL_PROFILES.flatMap((level) => {
        const selected = profileRule(rules, entry.id, level);
        if (selected) executionRevisions[level] = executionVersion(selected, rules);
        return selected ? [[level, publicExecution(executionConfig(rules, selected.to, selected.execution)!, secrets)]] : [];
      }));
      const matches = matchingPlans(plans, rules, entry.id);
      for (const { plan, rule } of matches) executionRevisions["plan:" + plan.id] = executionVersion(rule, rules);
      const availablePlans = matches.map(({ plan, rule }) => ({
        ...plan, execution: publicExecution(executionConfig(rules, rule.to, rule.execution)!, secrets),
      }));
      return { ...entry, scope: projectScopeOf(entry.id, base.cwd), execution, profiles, executionRevisions, unavailableTiers: unavailableTiers(plans, rules, entry.id, matches), plans: availablePlans };
    })) };
  }

  async function proactiveBinding(projectId: string, profile: string) {
    const [rules, hub, { entries }] = await Promise.all([loadRules(), loadSource(), readPlans()]);
    const selected = profile === "default" ? projectRule(rules, projectId)
      : matchingPlans(entries, rules, projectId).find(({ plan }) => !plan.globalTier && "plan:" + plan.id === profile)?.rule;
    const agent = selected && rules.agents[selected.to];
    if (!selected || !agent) throw new RouterError(409, "主动工作执行方案不可用。");
    return { version: executionVersion(selected, rules), access: agent.access ?? "edit",
      readOnly: isPlanChoice(profile) && isProactiveAgent(agent, hub) };
  }

  async function submit(body: Record<string, unknown>, signal: AbortSignal, mode: RouterMode = "auto", probe?: { summary: string }, remote?: { authorize(): Promise<void>; decision?: ExecuteDecision; hubIdentity?: string; expectedPlan?: string; proactive?: { version: string; directory?: string }; posting?(): void }) {
    const { requestId, message, needsPlan, projectScope } = body;
    const choice = body.executionProfile === undefined ? "default" : body.executionProfile;
    const projectId = body.projectId === undefined && mode === "auto" ? "default" : body.projectId;
    const allowed = mode === "direct" ? ["requestId", "message", "projectId", "projectScope", "needsPlan", "executionProfile", "requirements"] : ["requestId", "message", "projectId", "projectScope", "executionProfile"];
    if (Object.keys(body).some((field) => !allowed.includes(field)) || typeof requestId !== "string" || !UUID.test(requestId) ||
        typeof message !== "string" || !message.trim() || !message.isWellFormed() || [...message].length > ROUTER_MESSAGE_LIMIT) {
      throw new RouterError(400, "请输入有效的 UUID 与 1 到 4000 字的消息。");
    }
    if (!validProject(projectId)) throw new RouterError(400, "项目编号格式不正确。");
    if (projectScope !== undefined && (typeof projectScope !== "string" || !/^[a-f0-9]{64}$/.test(projectScope))) {
      throw new RouterError(400, "项目身份格式不正确。");
    }
    const checkScope = (rules: Rules) => {
      if (projectScope && projectScopeOf(projectId, projectRule(rules, projectId).cwd) !== projectScope) {
        throw new RouterError(409, "项目目录已变更。请刷新后重新选择目标项目。");
      }
    };
    if (mode === "direct" && typeof needsPlan !== "boolean") throw new RouterError(400, "先规划再执行必须是布尔值。");
    const declared = parseRequirements(body.requirements);
    if (Object.hasOwn(body, "requirements") && !declared) throw new RouterError(400, "任务类型或工具能力字段不正确。");
    if (mode === "direct" && isPlanChoice(choice) && !declared) throw new RouterError(400, "请为指定方案选择任务类型及所需工具。");
    if (choice !== "default" && !isModelProfile(choice) && !isPlanChoice(choice) && !(choice === "auto" && mode === "auto")) {
      throw new RouterError(400, "此执行模式不支持所选档位。");
    }
    const id = requestId.toLowerCase();
    const identity: unknown[] = [message, projectId, mode, needsPlan ?? null];
    if (choice !== "default") identity.push(choice);
    if (declared) identity.push(declared);
    if (projectScope) identity.push(projectScope);
    const fingerprint = digest(JSON.stringify(identity));
    const changed = () => new RouterError(409, "该请求编号已用于另一条消息、项目或执行策略。");
    let entry = recent.get(id);
    if (entry && entry.digest !== fingerprint) throw changed();
    if (entry?.pending) return entry.pending;
    if (!entry) {
      if (recent.size >= CACHE_LIMIT) {
        const settled = [...recent].find(([, record]) => !record.pending);
        if (!settled) throw new RouterError(429, "Router 请求过多，请稍后重试。");
        recent.delete(settled[0]);
      }
      entry = { digest: fingerprint };
      recent.set(id, entry);
    }
    const record = entry;
    record.pending = (async (): Promise<RouterResult> => {
      const store = routerRecords(join(dataHome(), "router-requests"), id);
      let saved = await store.request();
      if (saved && saved.digest !== fingerprint) throw changed();
      const hub = await options.loadHub().catch(() => null);
      const secrets = await safeSecrets(hub);
      if (secrets.some((key) => message.includes(key))) throw new RouterError(400, "消息包含本机凭据，请移除后重试。");

      const requestedRules = !saved && mode === "auto" && (body.projectId !== undefined || choice === "auto") ? await loadRules() : undefined;
      if (requestedRules && body.projectId !== undefined) projectRule(requestedRules, projectId);
      if (requestedRules) checkScope(requestedRules);
      const available = requestedRules && choice === "auto"
        ? MODEL_PROFILES.flatMap((level) => {
          const variant = profileRule(requestedRules, projectId, level);
          return variant ? [[level, variant.name] as const] : [];
        })
        : [];
      const offered = new Map(available);
      const structured = !saved && mode === "auto" && (!!remote || (await readPlans()).entries.some(({ plan }) =>
        plan.enabled && (plan.globalTier || ((!plan.manualOnly || plan.shortcut) && plan.projects.includes(projectId)))));
      let legacyProfile: ExecutionProfile | undefined;
      let planning = saved?.needsPlan;
      let requirements = saved?.requirements ?? declared;
      let profile: ExecutionProfile = saved?.profile ?? (isModelProfile(choice) || isPlanChoice(choice) ? choice : "default");
      if (mode === "direct") planning = needsPlan as boolean;
      else if (typeof planning !== "boolean") {
        if (record.reply) return { ...record.reply, answer: redactText(record.reply.answer, secrets) };
        let decision: RouterReply | ExecuteDecision;
        if (remote?.decision) decision = remote.decision;
        else {
          const config = await options.config();
          secrets.push(...options.eventKeys?.() ?? []);
          if (message.includes(config.key) || redactText(message, secrets) !== message) throw new RouterError(400, "消息包含本机凭据，请移除后重试。");
          if (!secrets.includes(config.key)) secrets.push(config.key);
          decision = await (options.classify ?? classify)(config, message, signal, fetch, undefined, [...offered.keys()], structured);
        }
        secrets.push(...options.eventKeys?.() ?? []);
        if (decision.action === "reply") {
          saved ??= await store.bind({ digest: fingerprint, needsPlan: null, target: null });
          if (saved.digest !== fingerprint) throw changed();
          if (saved.needsPlan === null) {
            record.reply = { ...decision, answer: redactText(decision.answer, secrets) };
            return record.reply;
          }
          planning = saved.needsPlan;
          profile = saved.profile ?? "default";
        } else {
          if (saved?.needsPlan === null) throw new RouterError(409, "该请求已得到直接回答，无法重新派发。");
          planning = decision.needs_plan;
          requirements = decision.requirements;
          if (choice === "auto" && !requirements) legacyProfile = decision.execution_profile;
        }
      }
      if (!saved) {
        requirements ??= { type: "general", tools: [], complexity: planning ? "complex" : "simple" };
        if (!probe && /(打开|操作|控制|操控|使用)(本机|本地|系统)?浏览器|在浏览器中|browser_use|browser automation|open (the |a )?browser/i.test(message) &&
            !requirements.tools.includes("browser_use")) requirements.tools.push("browser_use");
        if (!probe && /(操作|控制|操控|使用|截取)(本机|本地|系统)?桌面|desktop_use|desktop automation|computer use/i.test(message) &&
            !requirements.tools.includes("desktop_use")) requirements.tools.push("desktop_use");
      }
      if (signal.aborted) throw new RouterError(408, "Router 请求已取消，未继续派发。");
      await remote?.authorize();
      if (redactText(message, [...secrets, ...options.eventKeys?.() ?? []]) !== message) {
        throw new RouterError(400, "消息包含本机凭据，请移除后重试。");
      }
      if (!hub?.source) throw new RouterError(503, "执行任务需要在本机 config.json 配置有效的 Source 凭据。任务未提交。");
      if (remote?.hubIdentity && memoryHubIdentity({ ...hub, source: hub.source }) !== remote.hubIdentity) {
        throw new RouterError(409, "中台身份已改变，任务未提交。");
      }
      const target = hub.url + "/" + hub.source.name;
      if (saved && saved.target !== target) throw new RouterError(409, "该请求的中台地址或来源已改变，请在原中台核对事件。");

      let acceptedByHub = false;
      try {
        let rule = saved?.rule ?? ruleName(projectId);
        let eventId = saved ? await store.receipt() : undefined;
        acceptedByHub = eventId !== undefined;
        if (saved && (eventId === undefined || projectScope)) {
          const existing = await hubRequest<{ event: number; source: string } | undefined>(
            hub, "/v1/events?key=router-" + id, hub.source.key, signal,
          );
          if (eventId !== undefined && existing?.event !== eventId) {
            throw new RouterError(409, "当前中台无法确认原请求对应的事件。请核对记录，提交结果未知。");
          }
          if (existing) {
            if (existing.source !== hub.source.name || !Number.isSafeInteger(existing.event) || existing.event < 1) {
              throw new RouterError(409, "中台返回的事件来源或编号与本机请求不符。");
            }
            acceptedByHub = true;
            eventId = await store.confirm(existing.event);
          }
        }
        if (eventId === undefined) {
          const source = hub.source;
          const file = rulesFile();
          const dispatch = async (rules: Rules) => {
            checkScope(rules);
            const baseRoute = await validateProject(rules, projectId, source.name);
            const active = await guardRevision(hub, rules, signal, !!remote?.expectedPlan);
            if (!active.pinnedTaskQueue) throw new RouterError(409, "请升级中台以保护排队任务的执行权限。任务未提交。");
            const { entries } = await readPlans();
            const plans = matchingPlans(entries, rules, projectId);
            const automatic = remote?.expectedPlan?.startsWith("auto:");
            // A coordinated submission carries the constraint in its frozen proof.
            // Never infer it again from the model's rewritten task description.
            const requireCodex = remote?.decision ? !!remote.expectedPlan?.startsWith(CODEX_AUTO_PROOF)
              : choice === "auto" && requestsCodex(message);
            const requested = automatic || requireCodex ? "auto" : saved?.profile ?? legacyProfile ?? choice;
            const resolved = resolveExecution(plans, key => !!profileRule(rules, projectId, key),
              requirements ?? { type: "general", tools: [], complexity: "simple" }, String(requested), !!probe, unavailableTiers(entries, rules, projectId, plans),
              requireCodex ? candidate => {
                const rule = typeof candidate !== "string" ? candidate.rule :
                  candidate === "default" ? projectRule(rules, projectId) : profileRule(rules, projectId, candidate);
                return !!rule && rules.agents[rule.to]?.use === "codex";
              } : undefined);
            if (automatic && resolved.profile !== choice) throw new RouterError(409, "自动匹配档位已变更，请重新提交。");
            profile = resolved.profile as ExecutionProfile;
            const selectedPlan = resolved.selected;
            if (selectedPlan) {
              const agent = rules.agents[selectedPlan.plan.agentId];
              if (probe && (agent.use !== "codex" || agent.worker !== hub.localWorker || agent.access === "full")) {
                throw new RouterError(409, "验证需要本机 Codex 方案及只读或工作区权限。");
              }
              profile = "plan:" + selectedPlan.plan.id;
            }
            const variant = selectedPlan?.rule ?? (isModelProfile(profile) ? profileRule(rules, projectId, profile, saved?.rule ?? offered.get(profile)) : undefined);
            if ((isModelProfile(profile) || isPlanChoice(profile)) && !variant) {
              throw new RouterError(409, "所选档位未配置，或规则与当前项目配置冲突。");
            }
            if (variant && active.lines.some((line) => line.id === ruleName(projectId) && line.paused)) {
              throw new RouterError(409, "项目已暂停。请恢复项目后再提交档位任务。");
            }
            const selected = variant ?? projectRule(rules, projectId);
            const route = digest(JSON.stringify([baseRoute, executionVersion(selected, rules)]));
            if (selectedPlan?.plan.proactiveOnly && !remote?.proactive?.directory) {
              throw new RouterError(403, "该只读方案专供明确授权的自动派发使用。");
            }
            if (remote?.proactive?.directory && (!selectedPlan || !isProactiveAgent(rules.agents[selected.to], hub))) {
              throw new RouterError(403, "自动派发只能使用已核对的本机 Codex 只读方案。");
            }
            if (remote?.proactive && executionVersion(selected, rules) !== remote.proactive.version) {
              throw new RouterError(409, "主动任务授权的规则、Agent 或权限已变更。");
            }
            const config = publicExecution(executionConfig(rules, selected.to, selected.execution)!, secrets);
            if (remote?.decision && !remote.proactive) {
              if ((requireCodex ? CODEX_AUTO_PROOF : automatic ? "auto:" : "manual:") + executionVersion(selected, rules) !== remote.expectedPlan) {
                throw new RouterError(409, "助手或执行参数已变更，请重新选择后提交。");
              }
            } else if (remote?.expectedPlan && JSON.stringify(selectedPlan ? { ...selectedPlan.plan, execution: config } : config) !== remote.expectedPlan) {
              throw new RouterError(409, "执行方案已变更。请重新生成协调方案。");
            }
            saved ??= await store.bind({ digest: fingerprint, needsPlan: planning as boolean, target, route,
              profile, rule: selected.name, execution: config, requirements, planName: selectedPlan?.plan.name });
            if (saved.digest !== fingerprint) throw changed();
            if (saved.target !== target || saved.route !== route || saved.needsPlan === null ||
                (saved.profile ?? "default") !== profile || (saved.rule ?? ruleName(projectId)) !== selected.name) {
              throw new RouterError(409, "该请求绑定的项目、Agent 或中台配置已变更，请核对原任务。");
            }
            rule = selected.name;
            planning = saved.needsPlan;
            const type = variant ? variant.when.types[planning ? 1 : 0] : eventPrefix(projectId) + (planning ? ".plan" : ".direct");
            const revision = active.rulesRevision;
            // If a response was lost, the hub checks this same source and external ID before inserting anything.
            await remote?.authorize();
            if (remote?.proactive?.directory && (typeof projectScope !== "string" ||
                await memoryProject(projectId, projectScope) !== remote.proactive.directory)) {
              throw new RouterError(409, "主动任务的项目目录身份已变更。");
            }
            if (signal.aborted) throw new RouterError(408, "派发前已取消。");
            remote?.posting?.();
            const accepted = await hubRequest<{ event: number }>(hub, "/v1/events", source.key, signal, {
              source: source.name, revision, managed: !!remote?.decision,
              body: { id: "router-" + id, type, subject: "task-" + id, summary: remote?.proactive?.directory ? "主动只读目录 " + remote.proactive.directory : probe ? probe.summary : selectedPlan ? selectedPlan.plan.name + " · " + requirements?.type : "AI Router 提交的任务", detail: message },
            });
            acceptedByHub = true;
            if (!Number.isSafeInteger(accepted?.event) || accepted.event < 1) {
              throw new RouterError(502, "中台未返回有效事件编号。请保留原请求并重试。");
            }
            return store.confirm(accepted.event);
          };
          const rules = await loadRules();
          const entry = projectId === "default" ? undefined
            : readProjectMetadata(await configSnapshot(metadataFile(file))).get(projectId);
          eventId = entry || isModelProfile(profile) || isPlanChoice(profile) || choice === "auto" ? await withProjectLock(file, signal, async () => {
            const metadata = readProjectMetadata(await configSnapshot(metadataFile(file)));
            if (metadata.get(projectId)?.removed) throw new RouterError(409, "该项目已从 AI Router 移除。任务未提交。");
            return dispatch(await loadRules());
          }) : await dispatch(rules);
        }

        const result = await hubRequest<EventOutcome>(hub, "/v1/events/" + eventId, hub.source.key, signal);
        if (result?.event !== eventId || !Array.isArray(result.runs) ||
            !Array.isArray(result.paused) || !Array.isArray(result.routed)) {
          throw new RouterError(502, "无法确认已记录事件的关联轮次，请保留原请求并重试。");
        }
        const found = result.runs.find((run) => run.rule === rule);
        if (!found && [...result.routed, ...result.paused].some((name) => name !== rule)) {
          throw new RouterError(409, "该请求编号已有其他规则的事件。请核对原任务。");
        }
        if (found && (!Number.isSafeInteger(found.run) || found.run < 1 || !STATES.has(found.state))) {
          throw new RouterError(502, "中台返回的关联轮次无效，请保留原请求并重试。");
        }
        if (!found && result.routed.includes(rule)) {
          throw new RouterError(502, "中台已记录规则命中，但尚未取得关联轮次，请保留原请求并重试。");
        }
        const decision: ExecuteDecision = { action: "execute", needs_plan: planning, answer: "" };
        return { ...decision, execution_profile: profile, ...(saved?.planName && { planName: saved.planName, requirements: saved.requirements }), ...(saved?.execution && { execution: saved.execution }), eventId: result.event,
          status: found ? "submitted" : result.paused.includes(rule) ? "paused" : "unmatched",
          run: found ? {
            id: found.run, state: found.state, attempts: found.attempts,
            summary: typeof found.summary === "string" ? redactText(found.summary, secrets) : null,
            error: typeof found.error === "string" ? redactText(found.error, secrets) : null,
          } : null,
        };
      } catch (error) {
        if (remote?.posting && acceptedByHub && !(error instanceof DispatchUnknown)) {
          throw new DispatchUnknown("中台已接受事件，关联轮次待核对。");
        }
        throw error;
      }
    })();
    try { return await record.pending; }
    finally { record.pending = undefined; }
  }
  const { confirmLoaded, ...management } = projectManagement({ loadSource, activeState, guardRevision, validateProject, modelKey: options.modelKey });
  const plans = planManagement({ hub: loadSource, guard: guardRevision, validate: validateProject, confirm: confirmLoaded, secrets: safeSecrets });

  async function listPlans(signal: AbortSignal) {
    const [hub, rules, saved] = await Promise.all([loadSource(), loadRules(), readPlans()]);
    await guardRevision(hub, rules, signal);
    const secrets = await safeSecrets(hub);
    const safe = (fields: string[]) => !fields.some((field) => secrets.some((key) => field.includes(key)));
    const agents = Object.entries(rules.agents).flatMap(([id, { use, name, access, worker }]) =>
      (LOCAL_AGENT_KINDS.some((kind) => kind === use) || isProactiveAgent(rules.agents[id], hub)) && (use !== "antigravity" || (access === "full" && worker === hub.localWorker)) && safe([id, name]) ? [{ id, use, name, access }] : []);
    const [dshModels, agyModels] = await Promise.all([dshCatalog(), Promise.all(agents
      .filter(({ use }) => use === "antigravity")
      .map(async ({ id }) => {
        const catalog = await antigravityCatalog(rules.agents[id].program, signal);
        return [id, { ...catalog, models: catalog.models.filter(({ id }) => safe([id])) }] as const;
      }))]);
    return { agents, dshCatalog: dshModels, antigravityCatalogs: Object.fromEntries(agyModels), plans: saved.entries.map(({ plan }) => plan).filter(plan => !plan.globalTier)
      .filter((plan) => safe([plan.name, plan.agentId, plan.model, ...plan.projects])) };
  }

  async function planProbe(body: Record<string, unknown>, signal: AbortSignal, origin: string) {
    const { projectId, id, tool } = body;
    if (Object.keys(body).length !== 3 || !validProject(projectId) || typeof id !== "string" ||
        (tool !== "browser_use" && tool !== "desktop_use")) throw new RouterError(400, "请选择方案、项目和验证能力。");
    if (tool === "desktop_use") throw new RouterError(409, "桌面交互暂未提供隔离验证。");
    const executionProfile = "plan:" + id;
    if (!isPlanChoice(executionProfile)) throw new RouterError(400, "方案编号无效。");
    const hub = await loadSource();
    const rules = await loadRules();
    const selected = matchingPlans((await readPlans()).entries, rules, projectId).find(({ plan }) => plan.id === id);
    const agent = selected && rules.agents[selected.plan.agentId];
    if (!agent || agent.use !== "codex" || agent.worker !== hub.localWorker || agent.access === "full" || agent.program &&
        !(await scanAgents(rules, hub.localWorker, signal, new Set())).agents.some((scan) => scan.kind === "codex" && scan.program === agent.program)) {
      throw new RouterError(409, "验证需要本机 Codex 方案及只读或工作区权限。");
    }
    const requestId = randomUUID();
    const probe = browserProbe(origin, requestId);
    return submit({ requestId, message: probe.message, projectId, executionProfile, needsPlan: false,
      requirements: { type: "operation", tools: [], complexity: "simple" } }, signal, "direct", probe);
  }

  async function agentScan(signal: AbortSignal) {
    const [rules, hub] = await Promise.all([loadRules(), options.loadHub()]);
    const active = await guardRevision(hub, rules, signal);
    const verified = new Set(active.runs.filter((run) => run.state === "done" && run.session)
      .map((run) => run.agent));
    const [result, catalog, codex] = await Promise.all([
      scanAgents(rules, hub.localWorker, signal, verified), dshCatalog(), modelOptions(signal),
    ]);
    const secrets = await safeSecrets(hub);
    return { dshCatalog: catalog, codexModels: codex.models, workers: result.workers.filter((name) => !secrets.some((key) => name.includes(key))),
      agents: result.agents.map((item) => ({ ...item, program: item.program && redactText(item.program, secrets),
        registered: item.registered.map((id) => redactText(id, secrets)) })) };
  }

  async function registerAgent(body: Record<string, unknown>, signal: AbortSignal) {
    const file = rulesFile();
    return withProjectLock(file, signal, async () => {
      const hub = await options.loadHub();
      const before = await configSnapshot(file);
      if (!before) throw new RouterError(503, "找不到规则文件。");
      const rules = parseRouterRules(before.raw);
      const active = await guardRevision(hub, rules, signal);
      const secrets = await safeSecrets(hub);
      const { model = "", effort = "", source, editId, revision, ...registration } = body;
      if (editId !== undefined && (typeof editId !== "string" || !Object.hasOwn(rules.agents, editId) ||
          digest(JSON.stringify(rules.agents[editId])) !== revision)) {
        throw new RouterError(409, "助手配置已被修改，请刷新后再试。");
      }
      const { agentId, agent } = await localAgent(registration, rules, hub.localWorker, signal, secrets, editId);
      const previous = editId === undefined ? undefined : rules.agents[editId];
      const keep = source === "keep" && agent.use === "dsh" && previous?.providerRef;
      if (keep && (model || effort)) throw new RouterError(400, "更换模型时请重新选择本机供应商。");
      const levels = agent.use === "codex" ? CODEX_EFFORTS : ["low", "medium", "high", "xhigh", "max"];
      if (typeof model !== "string" || typeof effort !== "string" ||
          (model && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)) ||
          secrets.some(key => model.includes(key)) || /^(sk-|ghp_|github_pat_|AIza)/.test(model) ||
          (agent.use !== "dsh" && (source !== undefined || (effort && !levels.some(level => level === effort))))) {
        throw new RouterError(400, "请核对助手的模型 ID 和思考强度。");
      }
      if (agent.use === "antigravity") await validateAntigravityPlan(agent.program, model, effort, signal);
      let route: Awaited<ReturnType<typeof prepareDshProvider>> | undefined;
      if (!keep && agent.use === "dsh" && (source !== undefined || model || effort)) {
        if (!active.agentProviderDefaults) throw new RouterError(503, "请先重启本机中台以启用 DSH 助手模型。");
        if (!model || !source) throw new RouterError(400, "请选择 DSH 本机供应商和模型。");
        const imported = await configuredDshRoute(source, model, effort);
        route = await prepareDshProvider(imported.settings, model, effort, undefined, imported.imported);
        if (route.secret && [agent.name, model].some(value => value.includes(route!.secret))) throw new RouterError(400, "助手设置包含凭据。");
      }
      const rawRules = JSON.parse(before.raw);
      const saved = previous ? rawRules.agents[agentId] : agent;
      saved.name = agent.name;
      saved.access = agent.access;
      if (!keep) {
        if (model) saved.model = model; else delete saved.model;
        if (effort) saved.effort = effort; else delete saved.effort;
        if (route) saved.providerRef = route.provider.ref; else delete saved.providerRef;
      }
      rawRules.agents[agentId] = saved;
      const stage = previous && await prepareAgentPlans(agentId, rules, rawRules);
      const raw = JSON.stringify(rawRules, null, 2) + "\n";
      const prepared = parseRouterRules(raw);
      if (route) await writeDshProvider(route.provider, route.secret, model, effort, route.imported);
      let commitPlans;
      try {
        commitPlans = await stage?.();
        await replaceConfig(file, before, raw, async () => {
          if (signal.aborted) throw new RouterError(408, "注册已取消。");
          await guardRevision(hub, rules, signal);
        });
      } catch (error) {
        if (route) await removeUnpublishedDshProvider(route.provider);
        throw error;
      }
      await commitPlans?.();
      await confirmLoaded(hub, prepared, file, raw);
      return { agentId };
    });
  }

  async function changeProfile(body: Record<string, unknown>, signal: AbortSignal) {
    const hub = await loadSource();
    const secrets = await safeSecrets(hub);
    return saveProfile(body, signal, secrets, async (rules, id) => {
      await validateProject(rules, id, hub.source.name);
      const active = await guardRevision(hub, rules, signal);
      if (active.ruleExecutionOverrides !== true) {
        throw new RouterError(503, "当前中台版本不支持模型档位。请从此项目重启中台后再保存。");
      }
    }, (rules, file, raw) => confirmLoaded(hub, rules, file, raw));
  }
  function memoryHubIdentity(hub: HubSource) {
    return hubFingerprint(hub)!;
  }

  async function memoryProject(projectId: string, scope: string) {
    const rules = await loadRules();
    const rule = projectRule(rules, projectId);
    const metadata = readProjectMetadata(await configSnapshot(metadataFile(rulesFile())));
    if (metadata.get(projectId)?.removed || projectScopeOf(projectId, rule.cwd) !== scope) {
      throw new RouterError(409, "项目已移除或目录身份已变更。请新建会话选择项目。");
    }
    const cwd = await realpath(rule.cwd.replace(/^~(?=[/\\])/, homedir())).catch(() => null);
    const info = cwd && await stat(cwd, { bigint: true }).catch(() => null);
    if (!info || !info.isDirectory()) throw new RouterError(409, "会话绑定的项目目录已不可用。");
    const identity = digest(JSON.stringify([cwd, String(info.dev), String(info.ino), String(info.birthtimeNs)]));
    return identity;
  }

  async function memoryTask(link: MemoryLink, signal: AbortSignal, detailed: boolean, before?: number, proposalsBefore?: number, verify = false): Promise<(RouterTaskMemory & { proof?: MemoryTaskProof }) | null> {
    const mismatch = () => {
      if (verify) throw new RouterError(409, "原任务的中台、规则或执行事实与记录不匹配。");
      return null;
    };
    const hub = await loadSource();
    if (memoryHubIdentity(hub) !== link.hubIdentity) return mismatch();
    const saved = await routerRecords(join(dataHome(), "router-requests"), link.requestId).request();
    if (!saved?.rule || saved.target !== hub.url + "/" + hub.source.name) return mismatch();
    const found = await hubRequest<{ event: number; source: string } | undefined>(
      hub, "/v1/events?key=router-" + link.requestId, hub.source.key, signal,
    );
    if (!found) return link.eventId === null ? null : mismatch();
    if (found.source !== hub.source.name || !Number.isSafeInteger(found.event) || found.event < 1 ||
        (link.eventId !== null && found.event !== link.eventId)) return mismatch();
    const outcome = await hubRequest<EventOutcome>(hub, "/v1/events/" + found.event, hub.source.key, signal);
    if (outcome.event !== found.event) return mismatch();
    const run = outcome.runs.find(({ rule }) => rule === saved.rule);
    if (!run) {
      if (link.runId !== null || outcome.routed.length || outcome.paused.some((rule) => rule !== saved.rule)) return mismatch();
      return { eventId: found.event, runId: null, status: outcome.paused.includes(saved.rule) ? "paused" : "unmatched", summary: "", approvals: [] };
    }
    if (link.runId !== null && link.runId !== run.run) return mismatch();
    const anchorKey = "router-" + link.requestId;
    const params = new URLSearchParams({ anchor: String(found.event), anchorKey });
    if (detailed) params.set("reports", "1");
    if (before !== undefined) params.set("before", String(before));
    if (proposalsBefore !== undefined) params.set("proposalsBefore", String(proposalsBefore));
    const upstream = await fetch(hub.url + "/v1/runs/" + run.run + "/task?" + params, {
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: { authorization: "Bearer " + hub.owner },
    });
    if (upstream.ok) {
      const current = await upstream.json() as ReturnType<typeof taskProjection>;
      const project = routerProjectOf(current.rule, [{ type: current.type, subject: current.subject }]);
      if (!project || current.source !== hub.source.name || current.root !== run.run || current.anchor !== found.event ||
          current.key !== anchorKey || current.rule !== saved.rule || projectScopeOf(project, current.cwd) !== link.projectScope) return mismatch();
      const privateValues = await safeSecrets(hub);
      const clean = (value: string, max: number) => [...redactText(value, privateValues)].slice(0, max).join("");
      const { stage } = current;
      const report = current.history?.slice().reverse().map((item) =>
        [item.id === run.run ? null : item.summary, item.error, item.detail].filter(Boolean).join("\n\n"))
        .filter(Boolean).join("\n\n");
      return { eventId: found.event, runId: run.run, status: projectedProgress(current),
        summary: clean(stage.summary || stage.error || "", 500),
        ...(typeof stage.pickedUp === "boolean" && { assignment: { pickedUp: stage.pickedUp,
          label: clean([stage.assistant, stage.model || "默认模型", stage.effort || "默认强度"].join(" · "), 300) } }),
        approvalCount: current.approvals.length,
        approvals: current.approvals.slice(0, 8).map(({ id, title }) => ({ id, title: clean(title, 250) })),
        ...(report && { detail: clean(report, 180_000) }),
        ...(detailed && { historyBefore: current.before ?? null }),
        proof: { root: run.run, stage: stage.id, plan: saved.planName ?? saved.profile ?? "default",
          updated: stage.updatedAt ? Date.parse(stage.updatedAt) || null : null,
          finished: stage.finishedAt ? Date.parse(stage.finishedAt) || null : null, nativeSession: stage.session ?? null,
          assistant: clean(stage.assistant || "", 100), use: stage.use || "", anchor: found.event, anchorKey,
          complete: !!stage.use, executionMatches: current.executionMatches, subscriptionRequests: current.subscriptionRequests, subscriptionBefore: current.subscriptionBefore, stages: [stage.id] } };
    }
    await upstream.body?.cancel();
    if (upstream.status === 401 || upstream.status === 403) return mismatch();
    if (upstream.status !== 404) return null;
    // Older Hubs can still display a bounded historical report. Upgrading the Hub is
    // required before the Console can authorize a task action from this snapshot.
    const load = (id: number) => hubRequest<Fact[]>(hub, "/v1/runs/" + id + "/why", hub.owner, signal);
    const facts = await load(run.run);
    const history = routerHistory(run.run, facts);
    if (!history || history.projectScope !== link.projectScope || !facts.some((fact) =>
      fact.changes.some(({ table, row }) => table === "events" && row?.id === found.event &&
        row.key === "router-" + link.requestId && row.source === hub.source.name))) return null;
    const chain = await routerChain(history, facts, (id) => load(id).catch(() => null));
    const progress = taskProgress(chain);
    const clean = (value: string, max: number) => [...redactText(value, secrets)].slice(0, max).join("");
    const secrets = await safeSecrets(hub);
    const approvals = progress.waiting
      .slice(0, 8).map(({ id, title }) => ({ id, title: clean(title, 250) }));
    const report = detailed ? chain.runs.map(({ run }) =>
      [run.id === history.run.id ? null : run.summary, run.error, run.detail].filter(Boolean).join("\n\n")
    ).filter(Boolean).join("\n\n") : undefined;
    const stage = progress.leaf.at(-1)?.run ?? history.run;
    const stageFacts = stage.id === run.run ? facts : await load(stage.id).catch(() => []);
    const row = stageFacts.flatMap(({ changes }) => changes).filter(({ table, row }) => table === "runs" && row?.id === stage.id).at(-1)?.row;
    const config = stageFacts.flatMap(({ changes }) => changes).find(({ table, row: entry }) =>
      table === "config" && entry?.version === row?.rules_version)?.row?.value as Rules | undefined;
    const execution = config && executionConfig(config, stage.agent, config.rules.find(({ name }) => name === stage.rule)?.execution);
    return { eventId: found.event, runId: run.run, status: progress.status, approvals,
      summary: clean(progress.leaf.at(-1)?.run.summary || progress.leaf.at(-1)?.run.error || "", 500),
      approvalCount: progress.waiting.length,
      ...(detailed && report && { detail: clean(report, 12_000) }),
      ...(chain.incomplete && { historyIncomplete: true }),
      proof: { root: run.run, stage: stage.id, nativeSession: stage.session, assistant: clean(execution?.name || stage.agent, 100),
        use: execution?.use || "", anchor: found.event, anchorKey: "router-" + link.requestId,
        complete: false, stages: chain.runs.map(({ run }) => run.id) },
    };
  }

  async function memoryControl(link: MemoryLink, proof: MemoryTaskProof, kind: TaskActionKind, key: string, instruction: string,
    signal: AbortSignal, post?: () => Promise<boolean>) {
    const hub = await loadSource();
    if (memoryHubIdentity(hub) !== link.hubIdentity) throw new RouterError(409, "中台身份已改变。");
    const { root, anchor, anchorKey } = proof;
    const operation = kind === "cancel_task" ? "stop" : kind === "restart_task" ? "fresh" : kind === "follow_up" ? "supplement" : "resume";
    const type = operation === "stop" ? STOP_EVENT : operation === "fresh" ? RESTART_EVENT : CONTINUATION_EVENT;
    let path = "/v1/runs/" + root + "/control";
    let body: object | undefined;
    if (post) {
      const active = operation === "stop" ? null : await guardRevision(hub, await loadRules(), signal, true);
      body = operation === "stop" ? { anchor, anchorKey, key, kind: operation } :
        { anchor, anchorKey, key, kind: operation, from: proof.stage, session: operation === "fresh" ? null : proof.nativeSession,
          revision: active?.rulesRevision, instruction };
      if (signal.aborted || !(await post())) return null;
    } else path += "?" + new URLSearchParams({ anchor: String(anchor), anchorKey, key });
    try {
      const response = await fetch(hub.url + path, {
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        headers: { authorization: "Bearer " + hub.owner, ...(body && { "content-type": "application/json" }) },
        ...(body && { method: "POST", body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (!body && response.status === 404) return null;
        if (body && [400, 401, 403, 404, 409, 413, 415, 422].includes(response.status)) throw new RouterError(409, response.status === 404
          ? "中台不支持此操作或任务身份已变更。请更新中台并核对原任务。"
          : "中台已拒绝操作。请核对原任务、会话与执行配置。");
        throw new Error();
      }
      const receipt = await response.json() as ControlReceipt;
      if (receipt.type !== type || !Number.isSafeInteger(receipt.event) || receipt.event < 1 ||
          (operation === "stop" ? receipt.run !== null : !Number.isSafeInteger(receipt.run) || receipt.run! <= root)) {
        throw new Error();
      }
      return receipt;
    } catch (error) {
      if (error instanceof RouterError) throw error;
      if (body) throw new DispatchUnknown("中台未确认操作结果。请核对原操作。");
      return null;
    }
  }

  const memorySubmit = (body: Record<string, unknown>, signal: AbortSignal, decision: ExecuteDecision, hubIdentity: string, authorize: () => Promise<void>, posting: () => void, expectedPlan?: string, proactive?: { version: string; directory?: string }) =>
    submit(body, signal, "auto", undefined, { decision, hubIdentity, authorize, posting, expectedPlan, proactive });

  const memoryTarget = async () => memoryHubIdentity(await loadSource());

  const remoteMessage = (requestId: string, message: string, projectId: string | undefined, signal: AbortSignal, authorize: () => Promise<void>) =>
    submit({ requestId, message, ...(projectId && { projectId, executionProfile: "auto" }) }, signal, "auto", undefined, { authorize });

  return Object.assign(submit, { remoteMessage, memoryProject, memoryTarget, memoryTask, memoryControl, memorySubmit, proactiveBinding, projects, agentModels, modelOptions, agentScan, agentOptions, discoverAgents, registerAgent, changeProfile, listPlans, planProbe, ...plans, ...management });
}

export type RouterHandler = ReturnType<typeof createRouter>;
