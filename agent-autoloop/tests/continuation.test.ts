// Owner continuation must bind one real thread and must never fall back to another session or worker.
import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "../sim/world.ts";
import { rulesRevision } from "../protocol/rules.ts";
import { configuration } from "../kernel/query.ts";

test("owner controls only its anchored lane and the same continuation key returns its original run", () => {
  const world = new World();
  const dispatch = (id: string) => world.call("ingest", "app", { id, type: "one", subject: id }).event as number;
  const firstEvent = dispatch("thread-a");
  const first = world.call("claimNext", "w1", "initial");
  assert.ok(first);
  world.call("finish", first.run, first.token, { outcome: "done", session: "first-session", summary: "first" });
  const secondEvent = dispatch("thread-b");
  const control = {
    anchor: firstEvent,
    anchorKey: "thread-a",
    key: "original-request",
    kind: "resume",
    from: first.run,
    session: "first-session",
    instruction: "Continue the same work",
    revision: rulesRevision(configuration(world.view)),
  };
  assert.throws(() => world.call("controlRun", first.run, { ...control, anchor: secondEvent }));
  const accepted = world.call("controlRun", first.run, control);
  assert.deepEqual(world.call("controlRun", first.run, control), accepted);
  assert.throws(() => world.call("controlRun", first.run, { ...control, key: "duplicate-work" }));
  const stopped = world.call("controlRun", first.run, {
    anchor: firstEvent,
    anchorKey: "thread-a",
    key: "stop-1",
    kind: "stop",
  });
  assert.equal(stopped.run, null);
  assert.equal(world.view.get("runs", accepted.run)!.state, "cancelled");
  assert.equal(world.view.get("events", secondEvent)!.key, "thread-b");
  const unrelated = world.call("claimNext", "w1", "unrelated");
  assert.equal(unrelated.context.events[0].id, "thread-b");
});

test("only a capable worker can claim an exact continuation", () => {
  const world = new World();
  const anchor = world.call("ingest", "app", { id: "origin", type: "one", subject: "one" }).event;
  const original = world.call("claimNext", "w1", "first");
  world.call("finish", original.run, original.token, { outcome: "done", session: "same-native" });
  const receipt = world.call("controlRun", original.run, {
    anchor,
    anchorKey: "origin",
    key: "continue",
    kind: "resume",
    from: original.run,
    session: "same-native",
    instruction: "Next",
    revision: rulesRevision(configuration(world.view)),
  });
  assert.equal(world.call("claimNext", "w1", "old-worker"), null);
  const follow = world.call("claimNext", "w1", "capable", false, true);
  assert.equal(follow.run, receipt.run);
  assert.equal(follow.continuation, "resume");
  assert.equal(follow.session, "same-native");
  assert.throws(() =>
    world.call("controlRun", original.run, {
      anchor,
      anchorKey: "origin",
      key: "concurrent",
      kind: "resume",
      from: original.run,
      session: "same-native",
      instruction: "No duplicate",
      revision: rulesRevision(configuration(world.view)),
    }),
  );
});
