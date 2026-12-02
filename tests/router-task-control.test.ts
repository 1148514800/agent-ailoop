import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DispatchUnknown, type RouterHandler } from "../server/router-dispatch.ts";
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
