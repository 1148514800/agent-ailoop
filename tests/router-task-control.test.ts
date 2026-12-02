import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DispatchUnknown, type RouterHandler } from "../server/router-dispatch.ts";
import { RouterError } from "../server/router.ts";
import { openRouterMemory } from "../server/router-memory-store.ts";
import { createTaskControl } from "../server/router-task-control.ts";

test("a lost Hub control response is recovered by key after restart without reposting or overtaking", async () => {
  const home = await mkdtemp(join(tmpdir(), "router-control-recovery-"));
  let database = openRouterMemory(home);
  let coordinator: ReturnType<typeof createTaskControl> | undefined;
  const signal = new AbortController().signal;
  const root = randomUUID();
  const follow = randomUUID();
  const next = randomUUID();
  let submissions = 0;
  let checks = 0;
  let eventKey = "";
  const receipt = { type: "resume", event: 21, run: 31 };
  const router: Pick<RouterHandler, "memoryTask" | "memoryControl"> = {
    async memoryTask() {
      return { eventId: 20, runId: 30, status: "done", approvals: [], summary: "原任务报告",
        proof: { root: 30, stage: 30, nativeSession: "original-session", assistant: "Codex", use: "codex",
          anchor: 20, anchorKey: "root-event", complete: true, stages: [30] } };
    },
    async memoryControl(_link, _proof, _kind, key, _instruction, _signal, post) {
      if (post) {
        if (!await post()) return null;
        assert.equal(++submissions, 1);
        eventKey = key;
        throw new DispatchUnknown();
      }
      checks++;
      assert.equal(key, eventKey);
      return receipt;
    },
  };
  const start = () => createTaskControl({ database: () => database, router,
    project: async () => {}, clean: async (text) => text });
  try {
    const { id } = database.create("test", "scope", "directory");
    database.setPolicy(id, "smart");
    const owner = database.session(id)!;
    const { entry } = database.begin(id, root, "digest", "原任务", true);
    database.decide(root, entry.lease, "ready", null, "{}", "hub");
    assert.equal(database.startDispatch(root), true);
    database.complete(root, 20, 30, null);
    coordinator = start();
    assert.equal((await coordinator.add(owner, root, "follow_up", follow, "增加说明", false, signal)).status, "unknown");
    assert.equal((await coordinator.add(owner, root, "follow_up", next, "增加测试", false, signal)).status, "queued");
    await coordinator.close();
    database.close();

    database = openRouterMemory(home);
    coordinator = start();
    const reopened = database.session(id)!;
    const duplicate = await coordinator.add(reopened, root, "follow_up", follow, "增加说明", false, signal);
    assert.equal(duplicate.hubKey, eventKey);
    assert.equal(duplicate.status, "unknown");
    assert.equal(database.startAction(next), false);
    const recovered = await coordinator.review(reopened, follow, undefined, signal);
    assert.equal(recovered.status, "accepted");
    assert.equal(recovered.runId, 31);
    assert.equal((await coordinator.review(reopened, follow, undefined, signal)).runId, 31);
    assert.equal(submissions, 1);
    assert.equal(checks, 1);
  } finally {
    await coordinator?.close();
    database.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("a withdrawn or rejected stop releases its restriction without replaying old supplements", async () => {
  const home = await mkdtemp(join(tmpdir(), "router-stop-rollback-"));
  const db = openRouterMemory(home);
  const signal = new AbortController().signal;
  const root = randomUUID();
  const beforeStop = randomUUID();
  const rejected = randomUUID();
  const { id } = db.create("test", "scope", "directory");
  db.setPolicy(id, "smart");
  const { entry } = db.begin(id, root, "digest", "原任务", true);
  db.decide(root, entry.lease, "ready", null, "{}", "hub");
  db.startDispatch(root);
  const origin = db.complete(root, 20, 30, null);
  const snapshot = { eventId: 20, runId: 30, status: "claimed" as const, approvals: [], summary: "",
    proof: { root: 30, stage: 30, nativeSession: "original-session", assistant: "Codex", use: "codex",
      anchor: 20, anchorKey: "root-event", complete: true, stages: [30] } };
  let submissions = 0;
  const control = createTaskControl({ database: () => db, project: async () => {}, clean: async (value) => value,
    router: { async memoryTask() { return snapshot; }, async memoryControl(_l, _p, _k, _key, _i, _s, post) {
      if (post && await post()) submissions++;
      throw new RouterError(409, "中台已拒绝停止");
    } } });
  const owner = () => db.session(id)!;
  const abilities = () => control.format(owner(), db.task(root)!, origin, snapshot);
  try {
    const unconfirmed = randomUUID();
    await control.add(owner(), root, "cancel_task", unconfirmed, "", true, signal);
    assert.equal((await control.review(owner(), unconfirmed, false, signal)).status, "discarded");
    assert.equal(abilities().canFollowUp, true);
    db.saveAction(root, beforeStop, "follow_up", "old", false);
    const pending = db.saveAction(root, randomUUID(), "cancel_task", "", false);
    assert.equal(abilities().canFollowUp, false);
    assert.equal(db.action(beforeStop)?.status, "discarded");
    assert.throws(() => db.saveAction(root, randomUUID(), "follow_up", "racing", false));
    db.setPolicy(id, "chat");
    db.setPolicy(id, "smart");
    assert.equal(db.startAction(pending.requestId), false);
    assert.equal(abilities().canFollowUp, true);
    assert.equal((await control.add(owner(), root, "cancel_task", rejected, "", false, signal)).status, "blocked");
    assert.equal(abilities().canFollowUp, true);
    assert.equal((await control.add(owner(), root, "follow_up", randomUUID(), "new", false, signal)).status, "queued");
    assert.equal(db.action(beforeStop)?.status, "discarded");
    assert.equal(submissions, 1);
  } finally {
    await control.close();
    db.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("a lost stop receipt survives restart and is read back with the original key", async () => {
  const home = await mkdtemp(join(tmpdir(), "router-stop-recovery-"));
  let db = openRouterMemory(home);
  const signal = new AbortController().signal;
  const root = randomUUID(), stop = randomUUID();
  const { id } = db.create("test", "scope", "directory");
  db.setPolicy(id, "smart");
  const { entry } = db.begin(id, root, "digest", "原任务", true);
  db.decide(root, entry.lease, "ready", null, "{}", "hub");
  db.startDispatch(root);
  const origin = db.complete(root, 20, 30, null);
  let stopped = false, posts = 0, reads = 0, eventKey = "";
  const router: Pick<RouterHandler, "memoryTask" | "memoryControl"> = {
    async memoryTask() {
      return { eventId: 20, runId: 30, status: stopped ? "cancelled" : "claimed", approvals: [], summary: "原任务",
        proof: { root: 30, stage: 30, nativeSession: "native", assistant: "Codex", use: "codex",
          anchor: 20, anchorKey: "root-event", complete: true, stages: [30] } };
    },
    async memoryControl(_l, _p, _k, key, _i, _s, post) {
      if (post) {
        if (!await post()) return null;
        posts++;
        eventKey = key;
        stopped = true;
        throw new DispatchUnknown();
      }
      assert.equal(key, eventKey);
      reads++;
      return { event: 21, run: null, type: "stop" };
    },
  };
  const reopen = () => createTaskControl({ database: () => db, router, project: async () => {}, clean: async (value) => value });
  let control = reopen();
  try {
    assert.equal((await control.add(db.session(id)!, root, "cancel_task", stop, "", false, signal)).status, "unknown");
    await control.close();
    db.close();
    db = openRouterMemory(home);
    control = reopen();
    assert.equal(db.pendingStop(root), true);
    assert.equal((await control.review(db.session(id)!, stop, undefined, signal)).status, "accepted");
    assert.equal(db.pendingStop(root), false);
    const buttons = control.format(db.session(id)!, db.task(root)!, origin, (await router.memoryTask({} as never, signal, false))!);
    assert.equal(buttons.canFollowUp, false);
    assert.equal(buttons.canResume, true);
    assert.equal(posts, 1);
    assert.equal(reads, 1);
  } finally {
    await control.close();
    db.close();
    await rm(home, { recursive: true, force: true });
  }
});
