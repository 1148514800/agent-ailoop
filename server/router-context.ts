import type { RouterTaskMemory } from "../shared/router-memory.ts";
import type { RouterContext } from "./router.ts";
import type { StoredTurn } from "./router-memory-store.ts";

export function cleanMemory(text: string, secrets: readonly string[]) {
  let clean = text;
  for (const key of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) clean = clean.replaceAll(key, "[已隐藏]");
  return clean
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|AIza[\w-]{20,})\b/g, "[已隐藏]")
    .replace(/\bBearer[ \t]+[\w./+=-]{10,}/gi, "Bearer [已隐藏]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[已隐藏]");
}

const clip = (value: string, max: number) => Array.from(value).slice(0, max).join("");

function terms(text: string) {
  return text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu)?.slice(0, 24) ?? [];
}

export const mentionedRuns = (message: string) =>
  [...new Set(Array.from(message.matchAll(/(?:Run\s*#?\s*|任务\s*#|轮次\s*#)([1-9]\d*)/gi), ([, id]) => Number(id)))]
    .filter(Number.isSafeInteger).slice(0, 5);

export function relevantTasks(message: string, rows: StoredTurn[]) {
  const words = terms(message);
  const mentioned = new Set(mentionedRuns(message));
  return rows.map((turn, index) => ({
    turn, index, relevance: (mentioned.has(turn.runId ?? -1) ? 100 : 0) +
      words.filter((word) => turn.content.toLowerCase().includes(word)).length,
  })).sort((a, b) => b.relevance - a.relevance || a.index - b.index).slice(0, 5).map(({ turn }) => turn);
}

export function buildRouterContext(options: {
  turns: Pick<StoredTurn, "content" | "answer" | "status">[]; tasks: { turn: StoredTurn; task: RouterTaskMemory | null }[];
  secrets: readonly string[]; model: string; allowExecution: boolean;
}): RouterContext {
  const clean = (value: string, max: number) => clip(cleanMemory(value, options.secrets), max);
  let override: unknown;
  try { override = JSON.parse(process.env.AUTOLOOP_ROUTER_CONTEXT_BY_MODEL ?? "{}")?.[options.model]; } catch { /* Use the default. */ }
  const configured = Number(override ?? process.env.AUTOLOOP_ROUTER_CONTEXT_CHARS ?? 9_000);
  const budget = Number.isFinite(configured) ? Math.max(1000, Math.min(24_000, Math.floor(configured))) : 9000;
  const messages: { role: "user" | "assistant"; content: string }[] = [];
  const tasks: { taskRef: string; run: number | null; state: string; request: string; summary: string }[] = [];
  const refs: string[] = [];
  const serialize = () => JSON.stringify({ messages, tasks });
  for (const { turn, task } of options.tasks) {
    const taskRef = "T" + turn.sequence;
    tasks.push({ taskRef, run: turn.runId, state: task?.status ?? "无法核对",
      request: clean(turn.content, 280), summary: clean(task?.summary ?? "", 380) });
    if (serialize().length > budget) { tasks.pop(); break; }
    refs.push(taskRef);
  }
  const recent = options.turns.flatMap(({ content, answer, status }) => [
    { role: "user" as const, content },
    ...(answer && status === "done" ? [{ role: "assistant" as const, content: answer }] : []),
  ]).slice(-12);
  for (const message of recent.reverse()) {
    messages.unshift({ ...message, content: clean(message.content, 850) });
    if (serialize().length > budget) { messages.shift(); break; }
  }
  return { data: serialize(), taskRefs: refs, allowExecution: options.allowExecution };
}
