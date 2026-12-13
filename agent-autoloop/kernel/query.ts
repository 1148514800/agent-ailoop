import { Conflict, NotFound } from "./errors.ts";
// Reading the view: what the decisions and the doors ask of it, and the shapes they hand out.
import { credential, type Environment } from "./credentials.ts";
import { rows, type Fact, type Row, type View } from "./evolve.ts";
import { eventRule, ruleOf, typeMatches, type Rule, type Rules } from "./rules.ts";
import { CONTROL_SOURCE, CONTINUATION_EVENT, RESTART_EVENT, STOP_EVENT, type Job } from "../protocol/job.ts";

export function configuration(view: View, version?: number): Rules {
  const current = view.get("config", "rules");
  return (version === undefined || version === current?.version ? current : view.get("config", version))?.value;
}
/** The owner's pause that keeps a rule from taking work at this moment, if there is one. */
export function pauseOf(view: View, rule: Rule, now: number): Row | null {
  const active = (name: string) => {
    const row = view.get("pauses", name);
    return row && (row.until === null || Date.parse(row.until) > now) ? row : null;
  };
  return active(rule.name) ?? (rule.execution?.pauseWith ? active(rule.execution.pauseWith) : null);
}

export const workerOf = (view: View, run: Row) => configuration(view, run.rules_version).agents[run.agent]?.worker;
export function agentsOf(view: View, worker: string) {
  const agents = Object.entries(configuration(view).agents);
  return agents.filter(([, agent]) => agent.worker === worker).map(([id]) => id);
}
export const workers = (view: View) =>
  new Set([
    ...Object.values(configuration(view)?.agents ?? {}).map((agent) => agent.worker),
    ...rows(view, "runs", { state: "claimed" }).map((run) => workerOf(view, run)!),
  ]);

/** What a worker's agents have on: runs in hand and runs ready to be claimed. */
export function waitingOn(view: View, worker: string, now: number) {
  return rows(view, "runs", { state: ["queued", "claimed"] }).filter(
    (run) => workerOf(view, run) === worker && (run.state === "claimed" || Date.parse(run.not_before) <= now),
  );
}

export function eventsOf(view: View, runId: number) {
  const links = rows(view, "run_events", { run_id: runId });
  return links.map((link) => view.get("events", link.event_id)!).sort((a, b) => a.id - b.id);
}

/** The ids of the events a round worked on, with a wake-up it was called by followed back to what that was about. */
export function askedAbout(view: View, runId: number | null, seen = new Set<number>()): string[] {
  if (runId === null || seen.has(runId)) return [];
  seen.add(runId);
  const ids = eventsOf(view, runId).flatMap((event) => {
    const cards = rows(view, "cards", { answer_event: event.id });
    if (cards.length === 0) {
      // A check that came due: its row names no run, so what it was set for was written on it when it was set; the row
      // itself is gone once this round ends. A check set before that was written down keeps its own event.
      const [fired] = rows(view, "timers", { event_id: event.id }).filter((timer) => timer.events);
      return fired ? JSON.parse(fired.events) : [event.key];
    }
    return cards.flatMap((card) => (card.run_id === null ? [event.key] : askedAbout(view, card.run_id, seen)));
  });
  return [...new Set(ids)];
}

export function sourceOf(view: View, runId: number) {
  const sources = [...new Set(eventsOf(view, runId).map((event) => event.source))];
  if (sources.length !== 1) return null;
  if (sources[0] !== CONTROL_SOURCE) return sources[0];
  const run = view.get("runs", runId)!;
  const rule = ruleOf(configuration(view, run.rules_version), run.rule);
  return rule && eventRule(rule) ? rule.when.source : null;
}

/** The rules an event went to, and the ones that would have taken it but were paused. */
export function routingOf(event: Row) {
  const paused: string[] = JSON.parse(event.paused ?? "[]");
  return { routed: JSON.parse(event.routed).filter((name: string) => !paused.includes(name)), paused };
}

/**
 * What became of an event, for the source that sent it: every run it is in now, as retries can merge runs. A run's summary
 * and the events its receipt sent are what the Agent made of all its events, so only a run of this source's alone has them.
 */
export function eventOutcome(view: View, source: string, id: number) {
  const event = view.get("events", id);
  if (event?.source !== source || !event.sent) return null;
  const runs = rows(view, "run_events", { event_id: id })
    .map((link) => view.get("runs", link.run_id)!)
    .sort((a, b) => a.id - b.id);
  return {
    event: event.id,
    ...routingOf(event),
    runs: runs.map((run) => {
      const own = sourceOf(view, run.id) === source;
      const sent = (JSON.parse(run.emitted ?? "[]") as number[]).map((id) => view.get("events", id)!);
      return {
        run: run.id,
        rule: run.rule,
        state: run.state,
        attempts: run.attempts,
        error: run.error,
        finishedAt: run.finished_at,
        summary: own ? run.summary : null,
        events: own
          ? sent.map(({ key: id, type, subject, summary, detail, link }) => ({
              id,
              type,
              subject,
              summary,
              detail,
              link,
            }))
          : null,
      };
    }),
  };
}

/** The cards a run may close: open before it was claimed, from the same source and group. */
export function openInScope(view: View, run: Row) {
  const source = sourceOf(view, run.id);
  if (!source || !run.claimed_at) return [];
  return rows(view, "cards", { state: "open", grp: run.grp, source }).filter(
    (card) => card.created_at <= run.claimed_at,
  );
}

export function cardView(card: Row, env: Environment, ref: string | null = null, links = false) {
  const { id, version, kind, state, title, text, recommend, choice, answer, by, result } = card;
  const options: string[] = kind === "ask" ? JSON.parse(card.options) : state === "open" ? ["已处理"] : [];
  const link = links ? `${env.publicUrl.replace(/\/$/, "")}/c/${credential(env, "card", id, card.created_at)}` : null;
  const when = { createdAt: card.created_at, decidedAt: card.decided_at, closedAt: card.closed_at };
  return {
    id,
    version,
    ref,
    kind,
    state,
    title,
    text,
    options,
    recommend,
    choice,
    answer,
    by,
    result,
    link,
    rule: card.rule,
    ...when,
  };
}

const taskLane = /^task-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function routerEvent(event: Row) {
  return (
    !!event.sent &&
    taskLane.test(event.subject) &&
    event.key === "router-" + event.subject.slice(5) &&
    event.type.startsWith("router.")
  );
}

// The stored match list includes skipped rules. The public routing result deliberately does not.
// A match alone never proves execution: the original event must actually be linked to the root.
function matched(event: Row, rule: Rule) {
  return (
    eventRule(rule) &&
    rule.when.source === event.source &&
    !!rule.parallel &&
    typeMatches(rule.when.types, event.type) &&
    JSON.parse(event.routed).includes(rule.name)
  );
}

function linkedRun(view: View, event: Row, name: string) {
  return rows(view, "run_events", { event_id: event.id })
    .map(({ run_id }) => view.get("runs", run_id))
    .find((candidate) => candidate && candidate.rule === name && candidate.lane === event.subject && !candidate.manual);
}

export function taskOrigin(view: View, run: Row) {
  if (typeof run.lane !== "string" || !taskLane.test(run.lane)) return null;
  const historical = configuration(view, run.rules_version);
  const rule = historical && ruleOf(historical, run.rule);
  if (!rule || !eventRule(rule)) return null;
  const key = "router-" + run.lane.slice(5);
  const [event] = rows(view, "events", { source: rule.when.source, key }, 1);
  if (!event || !routerEvent(event) || event.subject !== run.lane || !matched(event, rule)) return null;
  const root = linkedRun(view, event, run.rule);
  return root ? { root, event } : null;
}

export const taskSession = (run: Row) =>
  run.session ?? (run.state === "cancelled" && run.continuation === "resume" ? run.resume : null);

export const taskStop = (view: View, root: Row) =>
  rows(
    view,
    "events",
    {
      subject: root.lane,
      source: CONTROL_SOURCE,
      type: STOP_EVENT,
      link: "run:" + root.id,
    },
    1,
    true,
  )[0];

export function taskThread(view: View, root: Row) {
  const thread = { rule: root.rule, lane: root.lane };
  const active = rows(view, "runs", { ...thread, state: ["queued", "claimed", "unknown"] });
  const latest = rows(view, "runs", thread, 1, true)[0] ?? root;
  const approvals = rows(view, "cards", { ...thread, kind: "ask", state: "open" });
  const decided = rows(view, "cards", { ...thread, kind: "ask", state: "decided" });
  const waiting = decided.some(
    ({ answer_event }) =>
      !answer_event ||
      !rows(view, "run_events", { event_id: answer_event }).some(({ run_id }) => {
        const next = view.get("runs", run_id);
        return !!next && next.rule === root.rule && next.lane === root.lane;
      }),
  );
  const timers = rows(view, "timers", thread);
  const stop = taskStop(view, root);
  const [continuation] = rows(
    view,
    "events",
    {
      subject: root.lane,
      source: CONTROL_SOURCE,
      routed: JSON.stringify([root.rule]),
    },
    1,
    true,
  );
  const stopped = !!stop && (!continuation || stop.id > continuation.id);
  return { active, latest, approvals, waiting, timers, stopped };
}

function sameBinding(view: View, version: number, current: Rule) {
  const previous = configuration(view, version);
  const original = previous && ruleOf(previous, current.name);
  const active = configuration(view);
  return (
    !!original &&
    !!active.agents[current.to] &&
    JSON.stringify([original, previous.agents[original.to], previous.askFirst]) ===
      JSON.stringify([current, active.agents[current.to], active.askFirst])
  );
}

export function replayAuthorized(view: View, event: Row, rule: Rule) {
  // Never let a missing pre-upgrade receipt version resolve to the current configuration.
  return (
    Number.isSafeInteger(event.rules_version) && matched(event, rule) && sameBinding(view, event.rules_version, rule)
  );
}

export function sameExecution(view: View, run: Row, origin = taskOrigin(view, run)) {
  const current = ruleOf(configuration(view), run.rule);
  if (!current || current.to !== run.agent || !sameBinding(view, run.rules_version, current)) return false;
  return !origin || !routingOf(origin.event).paused.includes(run.rule) || replayAuthorized(view, origin.event, current);
}

export function taskProjection(
  view: View,
  id: number,
  anchor: number,
  key: string,
  reports: boolean,
  before?: number,
  proposalsBefore?: number,
) {
  const root = view.get("runs", id);
  const origin = root && taskOrigin(view, root);
  if (!origin || origin.root.id !== id || origin.event.id !== anchor || origin.event.key !== key)
    throw new Conflict("没有可核对的原始任务");
  const { event } = origin;
  const thread = { rule: root.rule, lane: root.lane };
  const rule = ruleOf(configuration(view, root.rules_version), root.rule)!;
  if (
    !rule.cwd ||
    rows(view, "runs", { ...thread, manual: 1 }, 1).length ||
    rows(view, "events", { subject: root.lane, sent: 1 }).some(
      (other) =>
        other.id !== event.id && (routingOf(other).routed.includes(root.rule) || linkedRun(view, other, root.rule)),
    )
  )
    throw new Conflict("任务通道归属无法核对");
  const { active, latest, approvals, waiting, timers, stopped } = taskThread(view, root);
  const stage = active.at(-1) ?? latest;
  const agent = assignedAgent(configuration(view, stage.rules_version), stage);
  const statusRow = (run: Row) => ({
    id: run.id,
    state: run.state,
    attempts: run.attempts,
    summary: run.summary,
    error: run.error,
    stopping: !!run.cancel_at,
  });
  const page = reports ? view.select("runs", thread, 11, true, before) : [];
  const proposalPage = view.select("runs", { ...thread, subscriptions: { not: null } }, 65, true, proposalsBefore);
  return {
    root: id,
    anchor,
    key,
    rule: root.rule,
    cwd: rule.cwd,
    source: event.source,
    subject: event.subject,
    type: event.type,
    executionMatches: sameExecution(view, stage),
    stage: {
      ...statusRow(stage),
      session: taskSession(stage),
      pickedUp: !!stage.claimed_at || stage.attempts > 0 || stage.state === "done",
      model: agent.model,
      effort: agent.effort,
      assistant: agent.name,
      use: agent?.use,
      updatedAt: stage.finished_at ?? stage.claimed_at ?? stage.created_at,
      finishedAt: stage.finished_at ?? null,
    },
    active: active.map(statusRow),
    approvals: approvals.map(({ id, title }) => ({ id, title })),
    waiting: waiting || timers.length > 0,
    stopped,
    subscriptionRequests: proposalPage.slice(0, 64).map((run) => ({
      run: run.id,
      created: Date.parse(run.created_at),
      finished: Date.parse(run.finished_at),
      requests: JSON.parse(run.subscriptions) as import("../protocol/validate.ts").SubscriptionRequest[],
    })),
    subscriptionBefore: proposalPage.length > 64 ? proposalPage[63].id : null,
    ...(reports && {
      history: page.slice(0, 10).map((run) => ({ ...statusRow(run), detail: run.detail })),
      before: page.length > 10 ? page[9].id : null,
    }),
  };
}

export function controlReceipt(view: View, root: number, anchor: number, anchorKey: string, key: string) {
  const original = view.get("runs", root);
  if (!original?.lane || !eventsOf(view, root).some(({ id, key }) => id === anchor && key === anchorKey))
    throw new NotFound("没有这个原始任务");
  const [event] = rows(view, "events", { source: CONTROL_SOURCE, key: "action:" + key });
  if (!event) return null;
  if (
    event.subject !== original.lane ||
    (event.type === STOP_EVENT ? event.link !== "run:" + root : !JSON.parse(event.routed).includes(original.rule))
  ) {
    throw new Conflict("操作编号已用于其他任务");
  }
  const [linked] = rows(view, "run_events", { event_id: event.id });
  return { event: event.id, run: linked?.run_id ?? null, type: event.type };
}

function assignedAgent(rules: Rules, run: Row) {
  const { execution } = ruleOf(rules, run.rule)!;
  const { maxActive: _maxActive, ...agent } = rules.agents[run.agent];
  if (execution) {
    delete agent.providerRef;
    if (execution.model === null) delete agent.model;
    else agent.model = execution.model;
    if (execution.effort === null) delete agent.effort;
    else agent.effort = execution.effort;
  }
  return { ...agent, id: run.agent, ...(execution?.providerRef && { providerRef: execution.providerRef }) };
}

export function jobOf(view: View, run: Row, env: Environment): Job {
  const rules = configuration(view, run.rules_version);
  const { name, cwd, skill, prompt, title, emits } = ruleOf(rules, run.rule)!;
  const events = eventsOf(view, run.id);
  const eventIds = events.map((event) => event.id);
  const thread = { rule: run.rule, lane: run.lane };
  const answers = rows(view, "cards", { ...thread, answer_event: eventIds });
  const timers = rows(view, "timers", { ...thread, event_id: eventIds });
  const waiting = rows(view, "timers", { ...thread, event_id: null });
  const decided = ["decided", "done"]
    .flatMap((state) => rows(view, "cards", { ...thread, state }, 20, true))
    .sort((a, b) => b.id - a.id)
    .slice(0, 20);
  const timerView = (timer: Row) => ({
    key: timer.key,
    about: timer.about,
    at: timer.at,
    // Recorded when the check was set: the row names no run to follow back from, and it goes once the round it wakes ends.
    events: JSON.parse(timer.events ?? "[]"),
  });
  return {
    run: run.id,
    token: credential(env, "run", run.id, run.issued),
    attempt: run.attempts + 1,
    rule: { name, cwd, skill, prompt, title, emits },
    agent: assignedAgent(rules, run),
    session: run.session ?? run.resume,
    ...(run.continuation && { continuation: run.continuation }),
    ...(taskOrigin(view, run) && { subscriptionRequests: true as const }),
    askFirst: rules.askFirst,
    context: {
      events: events.map(({ key: id, source, type, subject, summary, detail, link, received_at: receivedAt, hops }) => {
        const sourceName = rules.sources[source]?.name ?? source;
        return { id, source, sourceName, type, subject, summary, detail, link, receivedAt, hops: hops ?? 0 };
      }),
      answers: answers.map(
        ({ id: card, title, options, choice, answer: text, about, by, decided_at: at, run_id: asked }) => {
          const picked: string[] = JSON.parse(options);
          return {
            card,
            title,
            options: picked,
            choice,
            chosen: choice === null ? text : picked[choice],
            text,
            about,
            by,
            at,
            // The round that asked is the only way back to what the question was about: this round's own events are the
            // answer alone, so without these a source cannot tie what the answer led to back to the id it sent (#320).
            events: askedAbout(view, asked),
          };
        },
      ),
      timers: timers.map(timerView),
      waiting: waiting.sort((a, b) => a.at.localeCompare(b.at)).map(timerView),
      open: openInScope(view, run).map(({ id, title, text, created_at }) => ({
        card: id,
        title,
        text,
        at: created_at,
      })),
      decided: decided
        .filter((card) => !answers.some((answer) => answer.id === card.id))
        .map(({ id, title, choice, answer, options, decided_at }) => {
          return { card: id, title, choice: choice === null ? answer : JSON.parse(options)[choice], at: decided_at };
        }),
    },
  };
}

export function cancels(view: View, worker: string): number[] {
  return rows(view, "runs", { state: "claimed" })
    .filter((run) => run.cancel_at !== null && workerOf(view, run) === worker)
    .map((run) => run.id);
}

export function unrouted(view: View, limit = 20) {
  return rows(view, "events", { routed: "[]" }, limit, true);
}

export const safeFact = (fact: Fact) => ({ ...fact, changes: fact.changes.filter(({ table }) => table !== "keys") });
