import type { RouterTaskMemory } from "../shared/router-memory.ts";
import type { RouterContext } from "./router.ts";
import type { StoredTurn } from "./router-memory-store.ts";

const escapePattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function credentialPattern(secrets: readonly string[]) {
  const keys = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  return keys.length ? new RegExp(keys.map(escapePattern).join("|"), "gu") : null;
}

// Use one pass so a replacement cannot expose a shorter or overlapping credential.
export function redactKnown(text: string, secrets: readonly string[]) {
  const pattern = credentialPattern(secrets);
  return pattern ? text.replace(pattern, "[已隐藏]") : text;
}

export function cleanMemory(text: string, secrets: readonly string[]) {
  return scrub(text, credentialPattern(secrets));
}

function scrub(text: string, pattern: RegExp | null) {
  const clean = pattern ? text.replace(pattern, "[已隐藏]") : text;
  return clean
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|AIza[\w-]{20,})\b/g, "[已隐藏]")
    .replace(/\bBearer[ \t]+[\w./+=-]{10,}/gi, "Bearer [已隐藏]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[已隐藏]");
}

export function redactData<T>(value: T, secrets: readonly string[]): T {
  const pattern = credentialPattern(secrets);
  if (!pattern) return value;
  const clean = (text: string) => text.replace(pattern, "[已隐藏]");
  function visit(item: unknown): unknown {
    if (typeof item === "string") return clean(item);
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === "object") {
      return Object.fromEntries(Object.entries(item).map(([key, field]) => [clean(key), visit(field)]));
    }
    return item;
  }
  return visit(value) as T;
}

const clip = (value: string, max: number) => Array.from(value).slice(0, max).join("");

function terms(text: string) {
  return text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu)?.slice(0, 24) ?? [];
}

export const mentionedRuns = (message: string) =>
  [...new Set(Array.from(message.matchAll(/(?:Run\s*#?\s*|任务\s*#|轮次\s*#)([1-9]\d*)/gi), ([, id]) => Number(id)))]
    .filter(Number.isSafeInteger).slice(0, 5);

export const mentionedTasks = (message: string) =>
  [...new Set(Array.from(message.matchAll(/(?:^|[^a-z0-9])T([1-9]\d*)(?![a-z0-9])/gi), ([, id]) => Number(id)))]
    .filter(Number.isSafeInteger).slice(0, 5);

export function relevantTasks(message: string, rows: StoredTurn[], maximum = 5) {
  const words = terms(message);
  const runs = new Set(mentionedRuns(message));
  const tasks = new Set(mentionedTasks(message));
  return rows.map((turn, index) => {
    const content = turn.content.toLowerCase();
    return { turn, index, relevance: (tasks.has(turn.sequence) || runs.has(turn.runId ?? -1) ? 100 : 0) +
      words.filter((word) => content.includes(word)).length };
  }).sort((a, b) => b.relevance - a.relevance || a.index - b.index).slice(0, maximum).map(({ turn }) => turn);
}

export function buildRouterContext(options: {
  turns: Pick<StoredTurn, "content" | "answer" | "status">[]; tasks: { turn: StoredTurn; task: RouterTaskMemory | null }[];
  history?: { project: string; session: string; sequence: number; created: number; content: string }[];
  constraints?: { project: string; session: string; created: number; content: string }[];
  secrets: readonly string[]; model: string; allowExecution: boolean;
}): RouterContext {
  const pattern = credentialPattern(options.secrets);
  const clean = (value: string, max: number) => clip(scrub(value, pattern), max);
  let override: unknown;
  try { override = JSON.parse(process.env.AUTOLOOP_ROUTER_CONTEXT_BY_MODEL ?? "{}")?.[options.model]; } catch { /* Use the default. */ }
  const configured = Number(override ?? process.env.AUTOLOOP_ROUTER_CONTEXT_CHARS ?? 9_000);
  const budget = Number.isFinite(configured) ? Math.max(1000, Math.min(24_000, Math.floor(configured))) : 9000;
  const messages: { role: "user" | "assistant"; content: string }[] = [];
  const tasks: object[] = [];
  const refs: string[] = [];
  const history: object[] = [];
  const serialize = () => JSON.stringify({ policy: options.allowExecution ? "smart" : "chat", messages, tasks, ...(history.length && { history }) });
  // Charge only the new JSON element, its comma and the optional history key.
  let remaining = budget - serialize().length;
  function fits(items: object[], value: object) {
    const cost = JSON.stringify(value).length + (items.length ? 1 : items === history ? ',"history":[]'.length : 0);
    if (cost > remaining) return false;
    remaining -= cost;
    return true;
  }
  for (const { turn, task } of options.tasks) {
    const taskRef = "T" + turn.sequence;
    const item = { taskRef, run: turn.runId, state: task?.status ?? "无法核对",
      request: clean(turn.content, 280), summary: clean(task?.summary ?? "", 380),
      approvals: task?.approvals.slice(0, 3).map(({ title }) => clean(title, 80)),
      actions: task?.control?.actions.slice(0, 3).map(({ kind, instruction, status }) =>
        ({ kind, instruction: clean(instruction, 180), status })),
      available: task?.control && [task.control.canFollowUp && "follow_up", task.control.canResume && "resume_task",
        task.control.canStop && "cancel_task"].filter(Boolean),
    };
    if (!fits(tasks, item)) break;
    tasks.push(item);
    refs.push(taskRef);
  }
  const recent = options.turns.flatMap(({ content, answer, status }) => [
    { role: "user" as const, content },
    ...(answer && status === "done" ? [{ role: "assistant" as const, content: answer }] : []),
  ]).slice(-12);
  for (const message of recent.reverse()) {
    const item = { ...message, content: clean(message.content, 850) };
    if (!fits(messages, item)) break;
    messages.unshift(item);
  }
  for (const { content, ...source } of options.constraints ?? []) {
    const item = { ...source, kind: "constraint", content: clean(content, 240) };
    if (!fits(history, item)) break;
    history.push(item);
  }
  for (const { content, ...source } of options.history ?? []) {
    const item = { ...source, kind: "message", content: clean(content, 260) };
    if (!fits(history, item)) break;
    history.push(item);
  }
  return { data: serialize(), taskRefs: refs, allowExecution: options.allowExecution };
}
