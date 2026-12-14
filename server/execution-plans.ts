import { randomUUID } from "node:crypto";
import { eventRule, typeMatches, type Rule, type Rules } from "../agent-autoloop/kernel/rules.ts";
import type { Hub } from "./hub.ts";
import { CODEX_EFFORTS, LOCAL_AGENT_KINDS, TASK_TYPES } from "../shared/router.ts";
import type { ExecutionPlan, PlanChoice, TaskRequirements, ToolCapability } from "../shared/router.ts";
import { rulesRevision } from "../agent-autoloop/protocol/rules.ts";
import { verifiedBrowserInteraction } from "./browser-proof.ts";
import { variantPrompt } from "./router-task-prompt.ts";
import type { Run } from "../shared/types.ts";
import { configSnapshot, digest, metadataFile, parseRouterRules, readProjectMetadata,
  replaceConfig, projectScopeOf, ruleName, rulesFile, validProject, withProjectLock } from "./router-rule-config.ts";
import { configuredDshRoute } from "./dsh-catalog.ts";
import { prepareDshProvider, removeUnpublishedDshProvider, writeDshProvider } from "./dsh-provider.ts";
import { profileRule } from "./router-profiles.ts";
import { RouterError } from "./router.ts";
import { validateAntigravityPlan } from "./local-agents.ts";

type Entry = { follow?: string[]; plan: ExecutionPlan; variants: Record<string, string>; agentVersion: string; proofVersion?: 2; verified?: Record<string, ToolCapability[]> };
const encode = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const planFile = (file: string) => file + ".router-plans.json";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const executionVersion = (rule: Rule, rules: Rules) => digest(JSON.stringify([rule, rules.agents[rule.to], rules.askFirst]));
export const isPlanChoice = (value: unknown): value is PlanChoice =>
  typeof value === "string" && value.startsWith("plan:") && uuid.test(value.slice(5));
export const isPlanRule = (name: string, project: string) => name.startsWith("ai-plan/" + project + "/");

export async function readPlans() {
  const snapshot = await configSnapshot(planFile(rulesFile()));
  try {
    const value = snapshot ? JSON.parse(snapshot.raw) : [];
    let entries: Entry[] = Array.isArray(value) ? value : value.active;
    if (!Array.isArray(entries)) throw new Error();
    if (value.pending) {
      const current = await configSnapshot(rulesFile());
      if (current) {
        const rules = parseRouterRules(current.raw);
        const additions: string[] = value.pending.additions ?? [];
        if (rulesRevision(rules) === value.pending.revision ||
            (additions.length > 0 && additions.every((name) => rules.rules.some((rule) => rule.name === name)))) {
          entries = value.pending.entries;
        }
      }
    }
    if (!Array.isArray(entries)) throw new Error();
    return { snapshot, entries: entries.map((entry) => entry.proofVersion === 2 ? entry
      : { ...entry, verified: undefined, plan: { ...entry.plan, capabilities: [] } }) };
  } catch {
    throw new RouterError(503, "无法读取执行方案。");
  }
}

function overlaps(rules: Rules, candidate: Rule & { when: { source: string; types: string[] } }) {
  return rules.rules.some((rule) => rule.name !== candidate.name && eventRule(rule) &&
    rule.when.source === candidate.when.source && candidate.when.types.some((type) => typeMatches(rule.when.types, type)));
}

function variant(base: Rule & { when: { source: string; types: string[] } }, plan: ExecutionPlan, rules: Rules, project: string, legacy = false) {
  const revision = digest(JSON.stringify([base, plan.id, plan.name, plan.agentId, plan.model, plan.effort,
    rules.agents[plan.agentId], ...(plan.provider ? [plan.provider.ref] : []), ...(!legacy ? [variantPrompt(base.prompt)] : [])])).slice(0, 24);
  return { ...base, name: "ai-plan/" + project + "/" + revision, to: plan.agentId,
    when: { source: base.when.source, types: ["router.plan." + revision + ".direct", "router.plan." + revision + ".plan"] },
    execution: { model: plan.model || null, effort: plan.effort || null, pauseWith: base.name, ...(plan.provider && { providerRef: plan.provider.ref }) },
    prompt: legacy ? [base.prompt, "读取 context.json 的事件详情。router.plan.*.plan 表示先阅读项目并制定计划再执行。"].filter(Boolean).join("\n\n") : variantPrompt(base.prompt),
  };
}

export const globalRevision = (entry: Entry) => digest(JSON.stringify([entry.plan, entry.agentVersion]));

// Global tiers are templates. An execution still needs an exact, project-bound Hub rule.
function sameWorker(rules: Rules, project: string, agentId: string) {
  const base = rules.rules.find(rule => rule.name === ruleName(project));
  return !!base && !!rules.agents[agentId] && rules.agents[base.to]?.worker === rules.agents[agentId].worker;
}

function globalProjects(rules: Rules, agentId: string) {
  return rules.rules.flatMap(({ name }) => {
    const id = name === "ai-router" ? "default" : name.replace(/^ai-project-/, "");
    return validProject(id) && ruleName(id) === name && sameWorker(rules, id, agentId) ? [id] : [];
  });
}

export async function bindNewProjectTiers(raw: Rules, project: string) {
  const rules = parseRouterRules(encode(raw));
  const base = rules.rules.find(rule => rule.name === ruleName(project));
  if (!base || !eventRule(base)) return;
  for (const { plan, agentVersion } of (await readPlans()).entries) {
    if (!plan.enabled || !plan.globalTier || !sameWorker(rules, project, plan.agentId) ||
        agentVersion !== digest(JSON.stringify(rules.agents[plan.agentId]))) continue;
    const candidate = variant(base, plan, rules, project);
    if (overlaps(rules, candidate)) throw new RouterError(409, "全局档位与项目规则冲突。");
    raw.rules.push(candidate);
  }
}

export function effectiveTier(entries: Entry[], rules: Rules, project: string, tier: "fast" | "strong") {
  const local = entries.find(({ plan }) => plan.enabled && plan.shortcut === tier &&
    plan.projects.length === 1 && plan.projects[0] === project);
  const global = entries.find(({ plan }) => plan.enabled && plan.globalTier === tier);
  if (!global || !sameWorker(rules, project, global.plan.agentId)) return local;
  const base = rules.rules.find(rule => rule.name === ruleName(project))!;
  if (global.follow?.includes(projectScopeOf(project, base.cwd))) return global;
  return local ?? (profileRule(rules, project, tier) ? undefined : global);
}

export function planRule(entry: Entry, rules: Rules, project: string) {
  const { plan } = entry;
  const base = rules.rules.find((item) => item.name === ruleName(project));
  const agent = rules.agents[plan.agentId];
  if (!base || !eventRule(base) || !agent || digest(JSON.stringify(agent)) !== entry.agentVersion) return undefined;
  const current = variant(base, plan, rules, project);
  const registeredName = plan.globalTier ? current.name : entry.variants[project];
  const expected = registeredName === current.name ? current : variant(base, plan, rules, project, true);
  const registered = rules.rules.find((rule) => rule.name === registeredName);
  if (JSON.stringify(expected) !== JSON.stringify(registered) || overlaps(rules, expected)) return undefined;
  return expected;
}

// Keep explicit plan settings when the underlying assistant changes. The old
// rules remain available to historical jobs. Only previously valid bindings move.
export async function prepareAgentPlans(id: string, previous: Rules, raw: Rules) {
  const { entries, snapshot } = await readPlans();
  const rules = parseRouterRules(encode(raw));
  const agentVersion = digest(JSON.stringify(rules.agents[id]));
  let changed = false;
  const next = entries.map(entry => {
    const { plan } = entry;
    if (plan.agentId !== id || agentVersion === entry.agentVersion ||
        entry.agentVersion !== digest(JSON.stringify(previous.agents[id]))) return entry;
    const variants: Record<string, string> = Object.create(null);
    for (const project of plan.globalTier ? globalProjects(rules, id) : plan.projects) {
      if (!planRule(entry, previous, project)) continue;
      const base = rules.rules.find(rule => rule.name === ruleName(project));
      if (!base || !eventRule(base)) continue;
      const candidate = variant(base, plan, rules, project);
      const prior = rules.rules.find(rule => rule.name === candidate.name);
      if (overlaps(rules, candidate) || (prior && JSON.stringify(prior) !== JSON.stringify(candidate))) {
        throw new RouterError(409, "关联方案存在规则冲突，助手没有保存。");
      }
      if (!prior) raw.rules.push(candidate);
      variants[project] = candidate.name;
    }
    changed = true;
    return { ...entry, agentVersion, variants, verified: {}, plan: { ...plan, capabilities: [] } };
  });
  if (!changed) return;
  const file = planFile(rulesFile());
  const revision = rulesRevision(parseRouterRules(encode(raw)));
  return async () => {
    const pending = encode({ active: entries, pending: { revision, entries: next } });
    await replaceConfig(file, snapshot, pending);
    const staged = await configSnapshot(file);
    if (staged?.raw !== pending) throw new RouterError(409, "方案已变化，请刷新后再试。");
    return () => replaceConfig(file, staged, encode(next));
  };
}

export function isProactiveAgent(agent: Rules["agents"][string] | undefined, hub: Hub) {
  return process.platform === "darwin" && !!agent && agent.use === "codex-proactive" && agent.access === "read" &&
    !!hub.localWorker && agent.worker === hub.localWorker && !agent.program && !agent.command &&
    Number.isInteger(agent.timeout) && agent.timeout! > 0 && agent.timeout! <= 15;
}

export function matchingPlans(entries: Entry[], rules: Rules, project: string) {
  return entries.flatMap((entry) => {
    if (!entry.plan.enabled || (entry.plan.globalTier
      ? effectiveTier(entries, rules, project, entry.plan.globalTier) !== entry
      : !entry.plan.projects.includes(project))) return [];
    const rule = planRule(entry, rules, project);
    const plan = { ...entry.plan, capabilities: entry.verified?.[project] ?? [],
      ...(rules.agents[entry.plan.agentId]?.use === "codex-proactive" && { proactiveOnly: true }) };
    return rule ? [{ plan, rule }] : [];
  });
}

export function choosePlan<T extends { plan: ExecutionPlan }>(entries: readonly T[], requirements: TaskRequirements, choice: unknown, probe: boolean) {
  const satisfiesTools = (plan: ExecutionPlan) => requirements.tools.every((tool) => plan.capabilities.includes(tool));
  if (isPlanChoice(choice)) {
    const selected = entries.find(({ plan }) => plan.id === choice.slice(5));
    if (!selected || (!probe && (!satisfiesTools(selected.plan) || !selected.plan.tasks.includes(requirements.type)))) {
      throw new RouterError(409, "所选方案不可用，或缺少此任务所需的类型或已验证工具能力。");
    }
    return selected;
  }
  if (choice === "auto") {
    const score = (plan: ExecutionPlan) => (plan.complexity === requirements.complexity ? 2 : plan.complexity === "any" ? 1 : 0);
    const found = entries.filter(({ plan }) => !plan.proactiveOnly && !plan.manualOnly && satisfiesTools(plan) && plan.tasks.includes(requirements.type))
      .sort((a, b) => score(b.plan) - score(a.plan) || b.plan.priority - a.plan.priority || a.plan.id.localeCompare(b.plan.id))[0];
    if (found) return found;
  }
  if (requirements.tools.length) throw new RouterError(409, "没有适用且已验证所需工具能力的方案。请先配置并验证执行方案。");
}

// Only the user's current instruction can constrain automatic routing. Model
// summaries, project names, history and tool output are not routing authority.
export function requestsCodex(message: string): boolean {
  const text = message.normalize("NFKC").replace(/\s+/gu, " ");
  const directive = /(?:使用|调用|选用|指定|交给|派给|分配给|通过|由|用|让|请|委派给|选择|\buse|\busing|\bassign to)\s*(?:本地|本机|Mac 上的)?\s*(?:助手|Agent)?\s*[`「“"]?codex\b|(?:^|[，,。!！\s])codex\s*(?:来|负责|帮我|执行|检查|分析|实现|修复)/giu;
  for (const match of text.matchAll(directive)) {
    const prefix = text.slice(0, match.index).trimEnd();
    if (!/(?:不|别|勿|禁|禁止|避免|无需|不要|不用|不得|不能|不想|不许|不要再|不是|\bnot|\bdon't|\bnever)\s*$/iu.test(prefix)) return true;
  }
  return false;
}

export const CODEX_AUTO_PROOF = "auto:codex:";

// All interactive entry points resolve the same already-authorized candidates.
export function resolveExecution<T extends { plan: ExecutionPlan }>(
  entries: readonly T[], hasProfile: (tier: "fast" | "strong") => boolean, requirements: TaskRequirements,
  choice: string, probe = false, unavailable: readonly string[] = [],
  codexOnly?: (candidate: T | "default" | "fast" | "strong") => boolean,
): { profile: string; selected?: T; tier?: "fast" | "strong" } {
  const tier = requirements.complexity === "simple" ? "fast" : "strong";
  if (choice === "auto") {
    if (unavailable.includes(tier)) throw new RouterError(409, "项目档位已失效，请重新设置后提交。");
    // Try the preferred tier first, then the other tier only for a named
    // Harness. A shadowed legacy profile must not replace a configured tier.
    const tiers = [tier] as ("fast" | "strong")[];
    if (codexOnly) tiers.push(tier === "fast" ? "strong" : "fast");
    for (const level of tiers) {
      if (unavailable.includes(level)) continue;
      const saved = entries.find(({ plan }) => plan.globalTier === level) ?? entries.find(({ plan }) => plan.shortcut === level);
      if (saved && (!codexOnly || codexOnly(saved)) && !saved.plan.proactiveOnly && saved.plan.tasks.includes(requirements.type) &&
          requirements.tools.every(tool => saved.plan.capabilities.includes(tool))) {
        return { profile: "plan:" + saved.plan.id, selected: saved, tier: level };
      }
      if (!saved && !requirements.tools.length && hasProfile(level) && (!codexOnly || codexOnly(level))) {
        return { profile: level, tier: level };
      }
    }
  }
  const selected = choosePlan(codexOnly ? entries.filter(codexOnly) : entries, requirements, choice, probe);
  if (codexOnly && !selected && !codexOnly("default")) {
    throw new RouterError(409, "此项目没有适合该任务的 Codex 方案。请先为项目配置 Codex 档位，未派发给其他助手。");
  }
  return { profile: selected ? "plan:" + selected.plan.id : choice === "auto" ? "default" : choice, selected };
}

export function planManagement(deps: {
  hub(): Promise<Hub & { source: NonNullable<Hub["source"]> }>;
  guard(hub: Hub, rules: Rules, signal: AbortSignal): Promise<{ ruleExecutionOverrides?: boolean; ruleProviderOverrides?: boolean; runs: Run[] }>;
  validate(rules: Rules, id: string, source: string): Promise<string>;
  confirm(hub: Hub, rules: Rules, file: string, raw: string): Promise<void>;
  secrets(hub: Hub): Promise<string[]>;
}) {
  async function changeTierSource(body: Record<string, unknown>, signal: AbortSignal) {
    const { projectId, scope, tier, inherit, revision, localRevision } = body;
    if (Object.keys(body).length !== 6 || !validProject(projectId) || typeof scope !== "string" ||
        (tier !== "fast" && tier !== "strong") || typeof inherit !== "boolean" ||
        typeof revision !== "string" || typeof localRevision !== "string") {
      throw new RouterError(400, "请核对项目和档位。");
    }
    const file = rulesFile();
    return withProjectLock(file, signal, async () => {
      const hub = await deps.hub();
      const before = await configSnapshot(file);
      if (!before) throw new RouterError(503, "找不到规则文件。");
      const rules = parseRouterRules(before.raw);
      await deps.validate(rules, projectId, hub.source.name);
      const base = rules.rules.find(rule => rule.name === ruleName(projectId))!;
      const { entries, snapshot } = await readPlans();
      const global = entries.find(({ plan }) => plan.enabled && plan.globalTier === tier);
      const local = entries.find(({ plan }) => plan.enabled && plan.shortcut === tier && plan.projects.includes(projectId));
      const prior = local ? planRule(local, rules, projectId) : profileRule(rules, projectId, tier);
      if (!global || !prior || executionVersion(prior, rules) !== localRevision || globalRevision(global) !== revision ||
          !sameWorker(rules, projectId, global.plan.agentId) || !planRule(global, rules, projectId) ||
          projectScopeOf(projectId, base.cwd) !== scope ||
          readProjectMetadata(await configSnapshot(metadataFile(file))).get(projectId)?.removed) {
        throw new RouterError(409, "项目或档位已变化，请刷新后核对。");
      }
      const next = new Set(global.follow);
      if (inherit) next.add(scope); else next.delete(scope);
      global.follow = [...next];
      await replaceConfig(planFile(file), snapshot, encode(entries), async () => {
        await deps.guard(hub, rules, signal);
        if ((await configSnapshot(file))?.raw !== before.raw) throw new RouterError(409, "项目配置已变化，请刷新。");
      });
      return { inherit };
    });
  }

  async function changePlan(body: Record<string, unknown>, signal: AbortSignal) {
    const { id, name, agentId, model, effort, tasks, complexity, projects, enabled, priority, provider } = body;
    const { manualScope, shortcut, previousRevision, globalTier } = body;
    const global = globalTier !== undefined;
    const manual = manualScope !== undefined;
    const editing = (manual || global) && id !== "";
    if ((global && ((globalTier !== "fast" && globalTier !== "strong") || manual || shortcut !== undefined ||
        enabled !== true || complexity !== "any" || priority !== 0 || !Array.isArray(tasks) || !TASK_TYPES.every(t => tasks.includes(t)))) ||
        (manual && (typeof manualScope !== "string" || !Array.isArray(projects) || projects.length !== 1)) ||
        (shortcut !== undefined && (!manual || (shortcut !== "fast" && shortcut !== "strong"))) ||
        (editing ? typeof previousRevision !== "string" : previousRevision !== undefined) ||
        Object.keys(body).length !== (provider === undefined ? 10 : 11) + Number(manual || global) + Number(editing) + Number(shortcut !== undefined) ||
        typeof id !== "string" || (id && !uuid.test(id)) ||
        typeof name !== "string" || !name.trim() || name.length > 80 || !name.isWellFormed() || /[\x00-\x1f\x7f]/.test(name) ||
        typeof agentId !== "string" || typeof model !== "string" || (model && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)) ||
        typeof effort !== "string" || !Array.isArray(tasks) || !tasks.length || tasks.length > TASK_TYPES.length ||
        !tasks.every((task) => TASK_TYPES.includes(task)) || !Array.isArray(projects) || (global ? projects.length !== 0 : !projects.length || projects.length > 25) ||
        !projects.every(validProject) || typeof enabled !== "boolean" || typeof priority !== "number" ||
        !Number.isInteger(priority) || priority < 0 || priority > 100 ||
        (complexity !== "simple" && complexity !== "complex" && complexity !== "any")) {
      throw new RouterError(400, "请检查执行方案字段和授权项目。");
    }
    const plan: ExecutionPlan = { id: id || randomUUID(), name: name.trim(), agentId, model, effort, tasks: [...new Set(tasks)],
      complexity, projects: [...new Set(projects)], enabled, priority, capabilities: [] };
    const file = rulesFile();
    return withProjectLock(file, signal, async () => {
      const hub = await deps.hub();
      const before = await configSnapshot(file);
      if (!before) throw new RouterError(503, "找不到规则文件。");
      const rules = parseRouterRules(before.raw);
      const active = await deps.guard(hub, rules, signal);
      if (!active.ruleExecutionOverrides) throw new RouterError(503, "请先启动此项目附带的中台。");
      const { snapshot, entries } = await readPlans();
      const existing = entries.find((entry) => entry.plan.id === id);
      if (id ? !existing : !global && entries.filter(entry => !entry.plan.globalTier).length >= 50) throw new RouterError(409, "方案不存在或已达到本机方案数量上限。");
      if (existing && existing.plan.globalTier !== globalTier) throw new RouterError(409, "不可更改方案的全局作用范围。");
      if (globalTier === "fast" || globalTier === "strong") {
        if (entries.some(entry => entry !== existing && entry.plan.globalTier === globalTier) ||
            (existing && globalRevision(existing) !== previousRevision)) throw new RouterError(409, "全局档位已变化，请刷新后重新设置。");
        plan.globalTier = globalTier;
        plan.manualOnly = true;
      } else if (editing && existing) {
        const prior = existing.plan;
        const current = planRule(existing, rules, projects[0]);
        if (!prior.enabled || prior.projects.length !== 1 || prior.projects[0] !== projects[0] ||
            !current || executionVersion(current, rules) !== previousRevision || prior.shortcut !== shortcut) {
          throw new RouterError(409, "执行方案已变更或属于其他项目。请刷新后重新选择。");
        }
        // The compact editor changes execution parameters only. Keep the current routing policy.
        plan.tasks = prior.tasks;
        plan.complexity = prior.complexity;
        plan.priority = prior.priority;
        plan.enabled = prior.enabled;
        if (!prior.manualOnly) plan.name = prior.name;
      }
      if ((manual && !existing) || existing?.plan.manualOnly) plan.manualOnly = true;
      if (existing?.plan.shortcut && projects.length !== 1) throw new RouterError(409, "会话档位只能用于一个项目。");
      const tier = shortcut ?? existing?.plan.shortcut;
      if (tier) {
        if (entries.some(entry => entry !== existing && entry.plan.shortcut === tier && entry.plan.enabled &&
            entry.plan.projects.includes(projects[0]) && plan.enabled)) {
          throw new RouterError(409, "此项目已设置该档位，请刷新后编辑。");
        }
        plan.shortcut = tier;
      }
      const secrets = await deps.secrets(hub);
      if (secrets.some((key) => [plan.name, plan.agentId, plan.model, ...plan.projects].some((field) => field.includes(key)))) {
        throw new RouterError(400, "方案包含本机凭据。");
      }
      const agent = Object.hasOwn(rules.agents, agentId) && rules.agents[agentId];
      if (!agent || ((manual || global) && (agent.use === "codex-proactive" || (agent.use === "dsh" && agent.worker !== hub.localWorker))) || !(LOCAL_AGENT_KINDS.some((kind) => kind === agent.use) || isProactiveAgent(agent, hub)) ||
          (agent.use !== "dsh" && provider !== undefined) ||
          (agent.use === "dsh" && provider === undefined && (model || effort)) ||
          (agent.use !== "dsh" && effort && !(agent.use === "codex" ? CODEX_EFFORTS.includes(effort as typeof CODEX_EFFORTS[number])
            : ["low", "medium", "high", "xhigh", "max"].includes(effort)))) {
        throw new RouterError(400, "Agent 不支持所选模型或推理配置。");
      }
      if (agent.use === "codex-proactive" && effort) throw new RouterError(400, "主动只读助手使用模型默认的思考强度。");
      if (agent.use === "antigravity") {
        if (agent.worker !== hub.localWorker || agent.access !== "full") {
          throw new RouterError(409, "Antigravity 方案需绑定已明确授权完全访问的本机 Worker。");
        }
        await validateAntigravityPlan(agent.program, model, effort, signal);
      }
      let route: Awaited<ReturnType<typeof prepareDshProvider>> | undefined;
      if (provider !== undefined) {
        if (!active.ruleProviderOverrides) throw new RouterError(503, "请升级并重启本机 Hub 和 Worker 后再配置 DSH 供应商。");
        if (agent.worker !== hub.localWorker) throw new RouterError(409, "DSH 自定义供应商仅可绑定本机 Worker。");
        const prior = existing?.plan;
        const imported = provider && typeof provider === "object" && Object.keys(provider).length === 1 && "existing" in provider
          ? await configuredDshRoute(provider.existing, model, effort) : undefined;
        route = await prepareDshProvider(imported?.settings ?? provider, model, effort, prior?.provider && prior.agentId === agentId
          ? { provider: prior.provider, model: prior.model, effort: prior.effort } : undefined, imported?.imported);
        if (route.secret.length >= 8 && [plan.name, ...plan.projects].some((field) => field.includes(route!.secret))) {
          throw new RouterError(400, "方案名称和项目不能包含 API Key。");
        }
        plan.provider = { ...route.provider, ...(imported && { source: imported.source }) };
      }
      const metadata = readProjectMetadata(await configSnapshot(metadataFile(file)));
      const agentVersion = digest(JSON.stringify(agent));
      const variants: Record<string, string> = Object.create(null);
      const rawRules = JSON.parse(before.raw);
      for (const project of global ? globalProjects(rules, plan.agentId) : plan.projects) {
        if (metadata.get(project)?.removed) {
          if (global) continue;
          if (!enabled && existing?.plan.projects.includes(project)) continue;
          throw new RouterError(409, "所选项目已移除。");
        }
        if (global) {
          // Dormant or invalid workspaces cannot receive a new rule.
          try { await deps.validate(rules, project, hub.source.name); }
          catch (error) { if (error instanceof RouterError && error.status === 409) continue; throw error; }
        } else await deps.validate(rules, project, hub.source.name);
        const base = rules.rules.find((rule) => rule.name === ruleName(project))!;
        if (!eventRule(base)) throw new RouterError(409, "项目规则不是事件规则。");
        if (manual && projectScopeOf(project, base.cwd) !== manualScope) throw new RouterError(409, "项目工作区已变更，请重新选择项目。");
        const candidate = variant(base, plan, rules, project);
        const prior = rules.rules.find((rule) => rule.name === candidate.name);
        if (overlaps(rules, candidate) || (prior && JSON.stringify(prior) !== JSON.stringify(candidate))) {
          throw new RouterError(409, "方案规则与现有规则冲突。");
        }
        variants[project] = candidate.name;
        if (!prior) rawRules.rules.push(candidate);
      }
      const verified = Object.fromEntries(Object.entries(existing?.verified ?? {}).filter(([project]) =>
        existing?.agentVersion === agentVersion && !!variants[project] && variants[project] === existing.variants[project]));
      plan.capabilities = [...new Set(Object.values(verified).flat())];
      const raw = encode(rawRules);
      const prepared = parseRouterRules(raw);
      const result = { id: plan.id, ...(manual && {
        executionRevision: executionVersion(prepared.rules.find(rule => rule.name === variants[plan.projects[0]])!, prepared),
      }) };
      const retained = entries.filter(entry => entry !== existing).map(entry =>
        manual && shortcut && entry.plan.globalTier === shortcut && entry.follow
          ? { ...entry, follow: entry.follow.filter(scope => scope !== manualScope) } : entry);
      const next = [...retained, { plan, variants, agentVersion, verified, proofVersion: 2 as const,
        ...(existing?.follow && { follow: existing.follow }) }];
      if (route?.create) await writeDshProvider(route.provider, route.secret, model, effort, route.imported);
      const sidecar = planFile(file);
      const revision = rulesRevision(prepared);
      const additions = prepared.rules.filter((rule) => !rules.rules.some(({ name }) => name === rule.name)).map(({ name }) => name);
      let staged;
      try {
        if (revision === rulesRevision(rules)) {
          await replaceConfig(sidecar, snapshot, encode(next), async () => {
            await deps.guard(hub, rules, signal);
            if ((await configSnapshot(file))?.raw !== before.raw) throw new RouterError(409, "规则在保存期间发生变更，请重试。");
          });
          return result;
        }
        await replaceConfig(sidecar, snapshot, encode({ active: entries, pending: { revision, additions, entries: next } }));
        staged = await configSnapshot(sidecar);
      } catch (error) {
        if (route?.create && !staged) await removeUnpublishedDshProvider(route.provider);
        throw error;
      }
      try {
        await replaceConfig(file, before, raw, async () => { await deps.guard(hub, rules, signal); });
      } catch (error) {
        if (route?.create) await removeUnpublishedDshProvider(route.provider);
        throw error;
      }
      await deps.confirm(hub, prepared, file, raw);
      await replaceConfig(sidecar, staged, encode(next));
      return result;
    });
  }

  async function verifyPlan(body: Record<string, unknown>, signal: AbortSignal) {
    const { id, runId, tool } = body;
    if (Object.keys(body).length !== 3 || typeof id !== "string" || !uuid.test(id) || !Number.isSafeInteger(runId) ||
        (tool !== "browser_use" && tool !== "desktop_use")) throw new RouterError(400, "请输入有效的能力验证轮次。");
    const file = rulesFile();
    return withProjectLock(file, signal, async () => {
      const hub = await deps.hub();
      const before = await configSnapshot(file);
      if (!before) throw new RouterError(503, "找不到规则文件。");
      const rules = parseRouterRules(before.raw);
      const active = await deps.guard(hub, rules, signal);
      const { snapshot, entries } = await readPlans();
      const entry = entries.find((item) => item.plan.id === id);
      const agent = entry && rules.agents[entry.plan.agentId];
      const run = active.runs.find((item) => item.id === runId && item.state === "done" && item.agent === entry?.plan.agentId);
      const project = entry?.plan.projects.find((id) => planRule(entry, rules, id)?.name === run?.rule);
      if (!entry || !agent || agent.use !== "codex" || agent.worker !== hub.localWorker ||
          !run?.session || !project || tool !== "browser_use" || !await verifiedBrowserInteraction(run)) throw new RouterError(409, "未找到该方案版本在本机 Worker 上成功调用指定工具的证据。");
      const capabilities = [...new Set<ToolCapability>([...(entry.verified?.[project] ?? []), tool])];
      entry.proofVersion = 2;
      entry.verified = { ...entry.verified, [project]: capabilities };
      entry.plan.capabilities = [...new Set(Object.values(entry.verified).flat())];
      await replaceConfig(planFile(file), snapshot, encode(entries));
      return { capabilities };
    });
  }
  return { changePlan, changeTierSource, verifyPlan };
}
