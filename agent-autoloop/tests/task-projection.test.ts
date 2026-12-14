// A long task must stay controllable, and an approval must not allow execution under a new session or configuration.
import assert from "node:assert/strict";
import { test } from "node:test";
import { World, rules } from "../sim/world.ts";
import { configuration, eventOutcome, taskOrigin, taskProjection } from "../kernel/query.ts";
import { rulesRevision } from "../protocol/rules.ts";

const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
function fixture() {
  const w = new World();
  const config = structuredClone(rules);
  config.rules[0].when = { source: "app", types: ["router.task.direct"] };
  w.call("rules", config);
  const ingest = (n: number) =>
    w.call(
      "ingest",
      "app",
      {
        id: "router-" + uuid(n),
        subject: "task-" + uuid(n),
        type: "router.task.direct",
      },
      true,
    ).event as number;
  const anchor = ingest(1);
  const first = w.call("claimNext", "w1", "root");
  const root = first.run;
  const anchorKey = "router-" + uuid(1);
  const control = (kind: string, id: number, from: number, session: string | null = "native") =>
    w.call("controlRun", root, {
      anchor,
      anchorKey,
      key: "control-" + id,
      kind,
      ...(kind !== "stop" && { from, session, instruction: "next", revision: rulesRevision(configuration(w.view)) }),
    });
  const current = (reports = false, before?: number) =>
    taskProjection(w.view, root, anchor, anchorKey, reports, before);
  const claim = (id: number, strict = true) => w.call("claimNext", "w1", "run-" + id, false, strict);
  const finish = (job: typeof first, extra = {}) =>
    w.call("finish", job.run, job.token, {
      outcome: "done",
      session: "native",
      summary: "stage " + job.run,
      ...extra,
    });
  return { w, config, ingest, first, root, anchor, anchorKey, control, current, claim, finish };
}

test("over 100 stages keep their current state and page only the anchored lane", () => {
  const { w, first, finish, current, claim, control, root, anchor, anchorKey, ingest } = fixture();
  finish(first, { detail: "first report" });
  let last = root;
  for (let i = 1; i <= 105; i++) {
    const receipt = control(i % 2 ? "supplement" : "resume", i, last);
    const job = claim(i);
    assert.equal(job.run, receipt.run);
    assert.equal(job.session, "native");
    finish(job, { detail: "report " + i });
    last = job.run;
  }
  const separate = ingest(2);
  const foreign = claim(110);
  finish(foreign, { session: "unrelated", detail: "do not expose" });
  w.restart();
  const live = current();
  assert.equal(live.stage.id, last);
  assert.equal(live.stage.session, "native");
  assert.equal(live.stage.pickedUp, true);
  assert.equal(live.stage.state, "done");
  assert.equal(live.history, undefined);
  assert.throws(() => taskProjection(w.view, foreign.run, anchor, anchorKey, true));
  assert.throws(() => taskProjection(w.view, root, separate, anchorKey, true));
  const ids: number[] = [];
  let page = current(true);
  while (true) {
    assert.ok(page.history!.length <= 10);
    ids.push(...page.history!.map(({ id }) => id));
    if (page.before === null) break;
    page = current(true, page.before);
  }
  assert.deepEqual(
    ids,
    Array.from({ length: 106 }, (_, index) => last - index),
  );
  const pending = control("resume", 111, last);
  control("stop", 112, last);
  assert.equal(current().stopped, true);
  assert.equal(w.view.get("runs", pending.run)?.state, "cancelled");
  assert.throws(() => control("supplement", 113, pending.run));
});

test("approvals and timers keep the exact session and queued execution revision across restart", () => {
  const { w, config, first, finish, current, claim, control } = fixture();
  finish(first);
  const supplement = control("supplement", 1, first.run);
  const work = claim(1);
  assert.equal(work.run, supplement.run);
  finish(work, { ask: [{ title: "Approve", text: "Review", options: ["yes", "no"] }] });
  const card = current().approvals[0];
  assert.ok(card);
  assert.throws(() => control("resume", 2, work.run));
  w.call("answer", card.id, { choice: 0 });
  assert.equal(claim(2, false), null);
  w.restart();
  const accepted = claim(2);
  assert.equal(accepted.continuation, "resume");
  assert.equal(accepted.session, "native");
  assert.throws(() => w.call("started", accepted.run, accepted.token, { session: "replacement" }));
  finish(accepted, { later: [{ key: "review", about: "Check", at: "1970-01-01T00:01:00.000Z" }] });
  assert.throws(() => control("resume", 3, accepted.run));
  w.now = 60_000;
  w.call("tick");
  const changed = structuredClone(config);
  changed.agents.a.name = "Changed";
  w.call("rules", changed);
  w.restart();
  assert.equal(claim(3), null);
  assert.match(current().stage.summary, /需人工核对/);
  assert.throws(() => control("resume", 4, current().stage.id));
});

test("rule changes at approval time and missing native receipts require manual review", () => {
  const { w, config, first, finish, current, claim, control } = fixture();
  finish(first, { ask: [{ title: "Approve", text: "Review", options: ["yes", "no"] }] });
  const changed = structuredClone(config);
  changed.agents.a.worker = "new-worker";
  w.call("rules", changed);
  w.call("answer", current().approvals[0].id, { choice: 0 });
  assert.equal(claim(1), null);
  assert.match(current().stage.summary, /需人工核对/);
  assert.equal(current().executionMatches, false);
  assert.throws(() => control("fresh", 2, current().stage.id, null), /执行配置已改变/);

  const other = fixture();
  other.finish(other.first);
  other.control("resume", 1, other.first.run);
  const job = other.claim(1);
  other.finish(job, { session: "unexpected" });
  assert.match(other.current().stage.summary, /需人工核对/);
  assert.equal(other.current().executionMatches, true);
  assert.throws(() => other.control("resume", 2, job.run));
  const fresh = other.control("fresh", 3, job.run, null);
  const next = other.claim(3);
  assert.equal(next.run, fresh.run);
  assert.equal(next.session, null);
  assert.equal(next.continuation, "fresh");
});

test("an active or unknown native session cannot be claimed a second time", () => {
  const { w, first, finish, ingest, claim, control, current } = fixture();
  finish(first);
  ingest(2);
  const foreign = claim(1);
  w.call("started", foreign.run, foreign.token, { session: "native" });
  control("resume", 2, first.run);
  assert.equal(claim(2), null);
  finish(foreign);
  const running = claim(3);
  w.now = 1_000_000;
  w.call("heartbeat", "w1", []);
  w.call("tick");
  assert.equal(current().stage.id, running.run);
  assert.equal(current().stage.state, "unknown");
  assert.throws(() => control("stop", 3, running.run));
  assert.throws(() => control("resume", 4, running.run));
});

test("a completed run keeps its report when it wins a race with stop", () => {
  const { w, first, finish, current, control } = fixture();
  control("stop", 1, first.run);
  assert.equal(current().stage.stopping, true);
  finish(first, { detail: "already completed", ask: [{ title: "Late", text: "Review", options: ["yes", "no"] }] });
  assert.equal(current().stopped, true);
  assert.equal(current().stage.state, "done");
  assert.equal(current().approvals.length, 0);
  assert.equal(current(true).history![0].detail, "already completed");

  const separate = fixture();
  separate.finish(separate.first);
  assert.throws(() => separate.control("stop", 1, separate.first.run), /任务已经结束/);
  assert.equal(separate.current().stopped, false);
});

test("a v0.5.1 queued approval is pinned or refused on the first upgraded claim", () => {
  const { w, first, finish, current, claim } = fixture();
  finish(first, { ask: [{ title: "Approve", text: "Review", options: ["yes", "no"] }] });
  w.call("answer", current().approvals[0].id, { choice: 0 });
  const pending = current().stage.id;
  // Replay the old wire shape without the continuation marker.
  const writes = w.log.at(-1)!.changes;
  for (const change of writes) {
    if (change.table === "runs" && change.row?.id === pending) {
      change.row = { ...change.row };
      delete change.row.continuation;
    }
  }
  w.restart();
  assert.equal(claim(1, false), null);
  const job = claim(2);
  assert.equal(job.run, pending);
  assert.equal(job.continuation, "resume");
  assert.equal(job.session, "native");
});

test("a scoped successful receipt preserves subscription requests across replay without routing them", () => {
  const { w, first, current, finish } = fixture();
  assert.equal(first.subscriptionRequests, true);
  const result = {
    subscribe: [
      {
        type: "workflow_run.completed",
        repo: "fixture/repo",
        sha: "a".repeat(40),
        workflow_id: 20,
        expires_in_hours: 24,
      },
    ],
  };
  assert.throws(() => finish(first, { subscribe: [{ ...result.subscribe[0], task: "different" }] }));
  finish(first, result);
  assert.equal(finish(first, result).duplicate, true);
  w.restart();
  const requests = current().subscriptionRequests;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].run, first.run);
  assert.deepEqual(requests[0].requests, result.subscribe);
  assert.equal(current().stage.session, "native");
  assert.equal(current().active.length, 0);
});

test("queued task authority is frozen across reload, worker change and restart; held claims keep their job", () => {
  for (const [from, field, value] of [
    ["read", "access", "full"],
    ["read", "access", "edit"],
    ["edit", "access", "full"],
    ["full", "access", "read"],
    ["read", "worker", "w2"],
    ["read", "use", "claude"],
    ["read", "model", "different"],
    ["read", "providerRef", "b".repeat(32)],
    ["read", "cwd", "/elsewhere"],
    ["read", "askFirst", []],
  ] as const) {
    const { w, first, ingest } = fixture();
    const before = structuredClone(configuration(w.view));
    Object.assign(before.agents.a, { access: from, use: "codex" });
    before.askFirst = ["a"];
    w.call("rules", before);
    const event = ingest(2);
    const after = structuredClone(before);
    if (field === "cwd") after.rules[0].cwd = value;
    else if (field === "askFirst") after.askFirst = [];
    else Object.assign(after.agents.a, { [field]: value });
    w.call("rules", after);
    w.restart();
    assert.deepEqual(w.call("claimNext", "w1", "root").agent, first.agent);
    for (const worker of ["w1", "w2"]) assert.equal(w.call("claimNext", worker, "new", true, true), null, field);
    const row = w.view.get("runs", 2)!;
    assert.equal(row.state, "cancelled");
    assert.equal(taskProjection(w.view, row.id, event, "router-" + uuid(2), false).stage.pickedUp, false);
    assert.match(row.summary, /人工核对/);
    assert.equal(taskProjection(w.view, row.id, event, "router-" + uuid(2), false).executionMatches, false);
  }
});

function pausedTask(ordinary = false) {
  const w = new World();
  const config = structuredClone(rules);
  config.rules[0].when = { source: "app", types: ["router.task.direct"] };
  config.agents.a = { name: "Test", worker: "w1", use: "codex", access: "read" };
  w.call("rules", config);
  w.call("pauseRule", "one", "owner", {});
  const key = ordinary ? "ordinary" : "router-" + uuid(6);
  const input = { id: key, subject: "task-" + uuid(6), type: "router.task.direct" };
  const { event } = w.call("ingest", "app", input, !ordinary);
  w.call("resumeRule", "one");
  const replay = () => w.call("replayRule", "one", [event, event]);
  const claim = (token = "claim", worker = "w1") => w.call("claimNext", worker, token, true, true);
  const project = () => taskProjection(w.view, 1, event, key, true);
  return { w, config, event, key, replay, claim, project };
}

test("paused Router replay keeps its anchor, history, approvals and native continuation exactly once", () => {
  const { w, config, event, key, replay, claim, project } = pausedTask();
  w.restart();
  assert.equal(claim(), null);
  assert.equal(
    taskOrigin(w.view, { rule: "one", lane: "task-" + uuid(6), rules_version: w.view.get("config", "rules")!.version }),
    null,
  );
  const other = structuredClone(config);
  other.agents.b.name = "unrelated";
  w.call("rules", other);
  assert.deepEqual(replay(), { events: [event], runs: [1] });
  w.restart();
  assert.deepEqual(replay(), { events: [], runs: [] });
  const outcome = eventOutcome(w.view, "app", event)!;
  assert.deepEqual(outcome.routed, []);
  assert.deepEqual(outcome.paused, ["one"]);
  assert.equal(outcome.runs.length, 1);
  assert.equal(project().stage.state, "queued");
  assert.throws(() => taskProjection(w.view, 1, event, "other", true));
  const first = claim();
  assert.equal(first.subscriptionRequests, true);
  w.finish(first.run, {
    outcome: "done",
    session: "native",
    summary: "initial",
    ask: [{ title: "Approve", text: "Proceed?", options: ["yes", "no"] }],
  });
  w.call("answer", project().approvals[0].id, { choice: 0 });
  const second = claim("answer");
  assert.equal(second.continuation, "resume");
  assert.equal(second.session, "native");
  w.finish(second.run, { outcome: "done", session: "native", summary: "approved" });
  w.call("controlRun", 1, {
    anchor: event,
    anchorKey: key,
    key: "resume-6",
    kind: "resume",
    from: second.run,
    session: "native",
    instruction: "verify",
    revision: rulesRevision(configuration(w.view)),
  });
  const third = claim("next");
  assert.equal(third.session, "native");
  w.finish(third.run, { outcome: "done", session: "native", summary: "verified" });
  w.restart();
  assert.deepEqual(
    project().history!.map((row) => row.summary),
    ["verified", "approved", "initial"],
  );
  assert.deepEqual(replay().runs, []);
  assert.equal(claim("duplicate"), null);
});

const replayChanges = [
  ["access", "edit"],
  ["access", "full"],
  ["worker", "w2"],
  ["use", "claude"],
  ["model", "other"],
  ["effort", "high"],
  ["providerRef", "b".repeat(32)],
  ["to", "b"],
  ["cwd", "/other"],
  ["askFirst", ["a"]],
] as const;

for (const when of ["before", "after"]) {
  test("Router authority changes " + when + " paused replay never authorize a new Job", () => {
    for (const [field, value] of replayChanges) {
      const { w, config, event, replay, claim, project } = pausedTask();
      if (when === "after") replay();
      const next = structuredClone(config);
      if (field === "to" || field === "cwd") Object.assign(next.rules[0], { [field]: value });
      else if (field === "askFirst") Object.assign(next, { askFirst: value });
      else Object.assign(next.agents.a, { [field]: value });
      w.call("rules", next);
      w.restart();
      if (when === "before") {
        assert.throws(replay, /重新提交/, field);
        assert.equal(eventOutcome(w.view, "app", event)!.runs.length, 0);
      } else {
        assert.equal(claim(), null, field);
        assert.equal(claim("other", "w2"), null, field);
        assert.equal(project().stage.state, "cancelled");
        assert.match(project().stage.summary, /人工核对/);
        assert.deepEqual(replay().runs, []);
      }
    }
  });
}

test("a replayed claim retains its assignment while a retry cannot borrow new permissions", () => {
  const { w, config, replay, claim, project } = pausedTask();
  replay();
  const held = claim();
  const next = structuredClone(config);
  next.agents.a.access = "full";
  w.call("rules", next);
  w.restart();
  assert.deepEqual(claim().agent, held.agent);
  w.finish(held.run, { outcome: "failed", error: "temporary" });
  w.advance(86400000);
  assert.equal(claim("retry"), null);
  assert.match(project().stage.summary, /人工核对/);
});

test("paused replay without a receipt version needs review even when queued by an older Hub", () => {
  for (const queued of [false, true]) {
    const { w, replay, claim, event } = pausedTask();
    if (queued) replay();
    w.log = structuredClone(w.log);
    for (const fact of w.log)
      for (const change of fact.changes)
        if (change.table === "events" && change.row?.id === event) delete change.row!.rules_version;
    w.restart();
    if (!queued) assert.throws(replay, /重新提交/);
    assert.equal(claim(), null);
  }
});

test("paused flags, wrong sources and fabricated replay links cannot establish task identity", () => {
  for (const patch of [
    { source: "other" },
    { routed: "[]" },
    { key: "wrong" },
    { sent: 0 },
    { type: "router.other" },
    { subject: "task-" + uuid(7) },
  ]) {
    const { w, replay, project, event } = pausedTask();
    replay();
    w.log = structuredClone(w.log);
    for (const fact of w.log)
      for (const change of fact.changes)
        if (change.table === "events" && change.row?.id === event) Object.assign(change.row!, patch);
    w.restart();
    assert.throws(project, /原始任务/);
  }
});

test("a skipped Router event cannot borrow a different run or a manually started lane", () => {
  for (const patch of [{ lane: "task-" + uuid(7) }, { manual: 1 }, { rule: "two" }]) {
    const { w, replay, project } = pausedTask();
    replay();
    w.log = structuredClone(w.log);
    for (const fact of w.log)
      for (const change of fact.changes)
        if (change.table === "runs" && change.row?.id === 1) Object.assign(change.row!, patch);
    w.restart();
    assert.throws(project, /原始任务/);
  }
});

test("a paused replay waiting for retry remains pinned across a restart", () => {
  const { w, replay, claim, config, project } = pausedTask();
  replay();
  const held = claim();
  w.finish(held.run, { outcome: "failed", error: "temporary" });
  assert.equal(project().stage.state, "queued");
  w.restart();
  const changed = structuredClone(config);
  changed.agents.a.access = "edit";
  w.call("rules", changed);
  w.restart();
  w.advance(86400000);
  assert.equal(claim("retry"), null);
  assert.match(project().stage.summary, /人工核对/);
  assert.deepEqual(replay().runs, []);
});

test("ordinary replay keeps independent hot reload semantics", () => {
  const { w, config, replay, claim } = pausedTask(true);
  const next = structuredClone(config);
  next.agents.a.access = "edit";
  w.call("rules", next);
  replay();
  const latest = structuredClone(next);
  latest.agents.a.access = "full";
  w.call("rules", latest);
  assert.equal(claim().agent.access, "full");
});
