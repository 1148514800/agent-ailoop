import { createHash, randomUUID } from "node:crypto";
import { factFrames, hubFingerprint } from "../server/router-facts.ts";
import type { Hub } from "../server/hub.ts";
import type { Fact, State } from "../shared/types.ts";
import type { ComponentHealth, ConsoleSupervision, Finding, WatchdogPage, WatchdogSettings } from "../shared/watchdog.ts";

export async function jsonResponse<T>(response: Response, limit = 8 * 1024 * 1024): Promise<T> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error("接口不可用");
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) return JSON.parse(Buffer.concat(parts, size).toString("utf8")) as T;
      size += item.value.length;
      if (size > limit) throw Error("监督响应超过大小限制");
      parts.push(item.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
}

export function supervisionIdentity(hub: Hub, state: Pick<State, "hubIdentity">) {
  const config = hubFingerprint(hub) ?? createHash("sha256").update(hub.url + "\0" + hub.owner).digest("hex");
  return state.hubIdentity ? createHash("sha256").update(config + "\0" + state.hubIdentity).digest("hex") : config;
}
export function rotateRunIds(ids: number[], previous: number, limit = 3) {
  const ordered = [...new Set(ids)].sort((a, b) => a - b);
  const start = ordered.findIndex((id) => id > previous);
  return ordered.slice(Math.max(start, 0)).concat(start > 0 ? ordered.slice(0, start) : []).slice(0, limit);
}
export function duplicateDeliveries(runs: State["runs"], deliveries: {event: string; runs: number[]}[]) {
  const byRun = new Map(runs.filter((run) => run.state === "claimed" && !run.stopping).map((run) => [run.id, run]));
  return deliveries.flatMap(({ event, runs: ids }) => {
    const rules = new Map<string, number[]>();
    for (const id of ids) {
      const run = byRun.get(id);
      if (!run) continue;
      const matches = rules.get(run.rule) ?? [];
      matches.push(id);
      rules.set(run.rule, matches);
    }
    return [...rules].filter(([, matches]) => matches.length > 1).map(([rule, matches]) => ({ event, rule, run: matches[0] }));
  });
}

export type Cursor = { config: string; identity: string; sequence: number; fingerprint: string | null };
export function watchStream(save: (cursor: Cursor) => void, previous: Cursor | null) {
  let cursor = previous;
  let subscription: AbortController | undefined;
  let active: Promise<void> | undefined;
  let connected = false;
  let changed = false;
  let stable = 0;
  let target: number | null = null;
  let persisted = 0;
  const deliveries = new Map<string, Set<number>>();
  function record(fact: Fact) {
    for (const change of fact.changes) {
      if (change.table !== "run_events" || !change.row) continue;
      const { run_id: run, event_id: event } = change.row;
      if (!Number.isSafeInteger(run) || !Number.isSafeInteger(event)) continue;
      const key = String(event);
      const siblings = deliveries.get(key) ?? new Set<number>();
      if (siblings.size < 4) siblings.add(Number(run));
      deliveries.set(key, siblings);
      if (deliveries.size > 256) deliveries.delete(deliveries.keys().next().value!);
    }
  }

  function reset(config: string, seq: number) {
    changed = !!cursor;
    stable = 0;
    deliveries.clear();
    cursor = { config, identity: randomUUID(), sequence: seq, fingerprint: null };
    save(cursor);
    subscription?.abort();
    connected = false;
  }
  return {
    observe(hub: Hub, state: State, signal: AbortSignal) {
      const identity = supervisionIdentity(hub, state);
      if (!cursor || cursor.config !== identity || (target !== null ? state.seq < target : state.seq < cursor.sequence)) reset(identity, state.seq);
      target = state.seq;
      if (!active) {
        subscription = new AbortController();
        const stop = AbortSignal.any([signal, subscription.signal, AbortSignal.timeout(60000)]);
        const anchor = cursor!;
        active = (async () => {
          const response = await fetch(hub.url + "/v1/stream?after=" + Math.max(0, anchor.sequence - 1), {
            headers: { authorization: "Bearer " + hub.owner }, redirect: "error", signal: stop,
          });
          if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
            await response.body?.cancel();
            return;
          }
          let expected = Math.max(1, anchor.sequence);
          connected = anchor.sequence === 0;
          for await (const { fact, fingerprint } of factFrames(response.body)) {
            if (stop.aborted) break;
            if (fact.seq !== expected || (fact.seq === anchor.sequence && anchor.fingerprint && anchor.fingerprint !== fingerprint)) {
              reset(identity, target ?? state.seq);
              return;
            }
            if (fact.seq === anchor.sequence && (target ?? state.seq) - fact.seq > 256) {
              cursor = { ...anchor, sequence: target ?? state.seq, fingerprint: null };
              save(cursor);
              return;
            }
            cursor = { ...anchor, sequence: fact.seq, fingerprint };
            if (fact.seq >= (target ?? state.seq) && Date.now() - persisted > 5000) {
              save(cursor);
              persisted = Date.now();
            }
            record(fact);
            connected = true;
            expected++;
          }
        })().catch(() => {}).finally(() => { active = undefined; connected = false; });
      }
      if (connected && cursor && cursor.sequence >= state.seq) {
        if (++stable >= 2) changed = false;
      } else stable = 0;
      return { cursor: cursor!, connected, changed, verified: connected && !!cursor && cursor.sequence >= state.seq,
        deliveries: [...deliveries].filter(([, runs]) => runs.size > 1).map(([event, runs]) => ({ event, runs: [...runs] })) };
    },
    invalidate() { connected = false; stable = 0; subscription?.abort(); },
    async close() { subscription?.abort(); await active; if (cursor) save(cursor); },
  };
}

type View = Pick<WatchdogPage, "workers" | "workload">;
export function inspectHub(state: State, hub: string, now: number, settings: WatchdogSettings, findings: Finding[]): View {
  const active = state.runs.filter((run) => ["claimed","queued","unknown"].includes(run.state));
  const agents = new Map(state.agents.map((agent) => [agent.id, agent]));
  const workers = new Map<string, View["workers"][number]>();
  const sessions = new Map<string, number>();
  for (const agent of agents.values()) {
    const stamp = agent.seenAt ? Date.parse(agent.seenAt) : NaN;
    const seen = Number.isFinite(stamp) && stamp <= now ? stamp : null;
    const entry = workers.get(agent.worker) ?? { id: agent.worker, state: "unknown", seen, agents: [], runs: [] };
    if (!entry.agents.includes(agent.use)) entry.agents.push(agent.use);
    workers.set(agent.worker, entry);
  }
  for (const run of active) {
    const agent = agents.get(run.agent);
    const worker = agent && workers.get(agent.worker);
    if (worker && run.state !== "queued") worker.runs.push(run.id);
    const claimed = run.claimedAt ? Date.parse(run.claimedAt) : NaN;
    const age = now - claimed;
    if (run.state === "unknown") findings.push({ component: "run", kind: "run-unknown", reference: String(run.id), hub, run: run.id,
      severity: "warning", evidence: "Hub 报告执行结果未知。", threshold: settings.unknown, wait: settings.unknown });
    if (run.state !== "claimed") continue;
    if (!run.stopping && age >= settings.progress && worker?.seen && now - worker.seen < settings.heartbeat) {
      findings.push({ component: "run", kind: "progress-unverified", reference: String(run.id), hub, run: run.id, severity: "info",
        evidence: "领取时间已超过监督阈值，Worker 心跳正常，Agent 实际进展待核对。", threshold: settings.progress });
    }
    if (!run.session || !agent) continue;
    const key = JSON.stringify([agent.use, agent.worker, run.session]);
    if (sessions.has(key)) findings.push({ component: "run", kind: "session-overlap", reference: String(run.id), hub, run: run.id,
      severity: "critical", evidence: "同一 Worker 的原生会话有多个已领取 Run。", threshold: 1 });
    sessions.set(key, run.id);
  }
  for (const worker of workers.values()) {
    const age = worker.seen === null ? null : now - worker.seen;
    worker.state = age === null ? worker.runs.length ? "unknown" : "offline" :
      age > 2 * settings.heartbeat && !worker.runs.length ? "offline" : age > settings.heartbeat ? "stale" :
      worker.runs.length ? "busy" : "idle";
    if (worker.state === "stale" || worker.state === "offline") {
      findings.push({ component: "worker", kind: "heartbeat", reference: worker.id, hub, run: worker.runs[0] ?? null,
        severity: "warning", evidence: age === null ? "登记后尚无 Hub 心跳。" : "Hub 记录的心跳已过期。",
        threshold: settings.heartbeat, wait: age === null ? settings.heartbeat : 0 });
    }
  }
  for (const run of state.runs) {
    const timeout = typeof run.error === "string" && /^超过 (\d+) 分钟还没结束，已停止$/.exec(run.error);
    if (run.attempts > 0 && timeout) findings.push({ component: "run", kind: "worker-timeout-reported", reference: String(run.id),
      hub, run: run.id, severity: "warning", evidence: "Hub 已接收 Worker 的超时停止回执。", threshold: +timeout[1] * 60000 });
  }
  const approvals = state.cards.filter(({ kind, state }) => kind === "ask" && state === "open");
  for (const card of approvals) if (now - Date.parse(card.createdAt) >= settings.approval) {
    findings.push({ component: "approval", kind: "approval-wait", reference: String(card.id), hub,
      severity: "info", evidence: "审批仍在等待用户，执行故障未成立。", threshold: settings.approval });
  }
  return { workers: [...workers.values()], workload: { queued: state.totals.queued, running: state.totals.running,
    unknown: state.totals.unknown, approval: approvals.length } };
}

export function inspectConsole(sample: ConsoleSupervision, hub: string | null, settings: WatchdogSettings, findings: Finding[],
  queues: Map<string, { marker: string; size: number; since: number }>, now: number) {
  for (const entry of sample.operations) {
    const unknown = ["posting", "checking", "unknown", "model-unknown"].includes(entry.state);
    if (entry.retries >= 5) findings.push({ component: "operation", kind: "retries-stalled", reference: entry.id,
      operation: entry.key, run: entry.run, task: entry.task, project: entry.project, severity: "warning",
      evidence: "原操作已达到既有退避上限，仍待核对。", threshold: 5, wait: settings.waiting });
    findings.push({ component: "operation", kind: unknown ? "unknown-receipt" : "recovery-wait",
      reference: entry.id, operation: entry.key, project: entry.project, task: entry.task, run: entry.run, hub,
      severity: "warning", evidence: (unknown ? "等待核对原回执" : "等待提交前恢复") + "，重试次数 " + entry.retries + "。",
      threshold: unknown ? settings.unknown : settings.waiting, wait: unknown ? settings.unknown : settings.waiting });
  }
  for (const queue of sample.queues) {
    const old = queues.get(queue.name);
    const stable = old?.marker === queue.marker && queue.size >= old.size;
    const since = stable ? old.since : now;
    queues.set(queue.name, { ...queue, since });
    if (queue.size >= settings.backlog || (queue.size > 0 && now - since >= settings.waiting)) {
      findings.push({ component: "queue", kind: "backlog", reference: queue.name, hub, severity: "warning",
        evidence: "记录数 " + queue.size + "，队列标记 " + (stable ? "持续未变" : "已有变化") + "。", threshold: queue.size >= settings.backlog ? settings.backlog : settings.waiting });
    }
  }
  for (const policy of sample.policies) {
    if (policy.model <= policy.modelLimit && policy.tasks <= policy.taskLimit) continue;
    findings.push({ component: "budget", kind: "budget-exceeded", reference: policy.id, project: policy.project, hub, severity: "warning",
      evidence: "模型 " + policy.model + "/" + policy.modelLimit + "，自动任务 " + policy.tasks + "/" + policy.taskLimit +
        "。修改上限可能低于已预留数量。", threshold: policy.tasks > policy.taskLimit ? policy.taskLimit : policy.modelLimit });
  }
  if (sample.active.length > sample.master.parallel) {
    findings.push({ component: "budget", kind: "parallel-exceeded", reference: "global", hub, severity: "warning",
      evidence: "活跃或待核对数量 " + sample.active.length + "，当前上限 " + sample.master.parallel + "。", threshold: sample.master.parallel });
  }
  for (const item of sample.active) for (const violation of item.violations) {
    findings.push({ component: "budget", kind: violation, reference: item.id, operation: item.id, project: item.project, run: item.run, hub,
      severity: "critical", evidence: ({
        "invalid-authorization": "待提交主动操作的授权代次、期限或策略状态不再匹配。",
        "unsafe-access": "自动策略记录的权限已偏离只读。",
        cooldown: "同一策略在记录的冷却期内再次预留了自动任务。",
        "event-claim": "主动操作与事件认领记录不一致。",
        "proactive-recursion": "内部状态或定时通知形成了主动派发操作。",
        "repeated-classification": "同一个签名事件占用多份分类预算。",
      } as Record<string,string>)[violation], threshold: 1 });
  }
  for (const conflict of sample.conflicts) findings.push({ component: "conflict", kind: "event-conflict",
    reference: conflict.event, operation: conflict.id, project: conflict.project, run: conflict.run, hub, severity: "warning",
    evidence: conflict.state === "blocked" ? "原主动提交明确受阻，须核对 Hub 再人工处置。" : "原主动提交尚待核对，认领继续保留。",
    threshold: 1 });
}

export const health = (state: ComponentHealth["state"], at: number, source: string, evidence: string): ComponentHealth =>
  ({ state, at, source, evidence });
