// Agy tool output and interrupted conversations must never be treated as completed business work.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseModels, validateModel } from "../plugins/antigravity/catalog.ts";
import { readAgy } from "../plugins/antigravity/agent.ts";

const session = "6f2f914f-1a25-4fb5-a352-68df62a93d4b";
const other = "7a4bbc11-1a25-4fb5-a352-68df62a93d4b";
const init = {
  event: "init",
  conversation_id: session,
  init: { cwd: process.cwd(), permission_mode: "request-review" },
};
const step = {
  event: "step_update",
  step_update: { conversation_id: session, state: "DONE", step_type: "agent_response", text_delta: "这不是最终回执" },
};
const result = {
  event: "result",
  result: {
    conversation_id: session,
    status: "SUCCESS",
    response: "完成\n\n## 中文报告\n正文",
    num_turns: 1,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 4, thinking_tokens: 3 },
  },
};
const output = (...events: object[]) => events.map((event) => JSON.stringify(event)).join("\n");

test("takes the final response and only verified token fields", () => {
  const text = output(init, step, result);
  assert.deepEqual(readAgy(text, null, ""), { session, started: true });
  assert.deepEqual(readAgy(text, 0, ""), {
    text: result.result.response,
    session,
    started: true,
    finished: true,
    usage: { input: 10, output: 5, cached: 4 },
  });
  const resumed = { event: "result", result: { ...result.result, num_turns: 2 } };
  const continued = readAgy(output(init, step, resumed), 0, "", { cwd: process.cwd(), resume: session });
  assert.equal(continued.text, result.result.response);
  assert.equal(continued.usage, undefined);
});

test("never completes on partial, mismatched, unapproved or non-zero output", () => {
  for (const [stdout, code, stderr] of [
    [output(init, step) + '\n{"event":', 0, ""],
    [output(init, step, result), 1, ""],
    [output(init, step, result), 0, "Tool run_command requires approval and was skipped"],
    [output(init, step, { event: "result", result: { ...result.result, conversation_id: other } }), 0, ""],
    [output({ ...init, init: { ...init.init, permission_mode: "always-proceed" } }, result), 0, ""],
  ] as const) {
    const reading = readAgy(stdout, code, stderr, { cwd: process.cwd(), resume: session });
    assert.equal(reading.text, undefined);
    assert.ok(reading.error);
  }
  for (const status of ["ERROR", "CANCELED", "INTERRUPTED", "INVALID", "WAITING", "RUNNING"]) {
    assert.ok(readAgy(output(init, { event: "result", result: { ...result.result, status } }), 0, "").error);
  }
  assert.match(readAgy("", 1, "login required").error!, /登录/);
  assert.match(readAgy("", 1, "invalid model selection").error!, /模型/);
  assert.match(readAgy("", 1, "request timed out").error!, /超时/);
  assert.match(readAgy("", 1, "conversation not found").error!, /会话/);
});

test("uses exact catalog ids and rejects unknown effort combinations", () => {
  const models = parseModels(
    "Fetching available models...\r\ngemini-3.6-flash-low\tGemini Flash (Low)\r\n model-pro  Pro\nmodel-default\n",
  );
  assert.deepEqual(models, [
    { id: "gemini-3.6-flash-low", fixedEffort: true },
    { id: "model-pro", fixedEffort: false },
    { id: "model-default", fixedEffort: false },
  ]);
  assert.equal(validateModel(models, "", ""), undefined);
  assert.equal(validateModel(models, "gemini-3.6-flash-low", ""), undefined);
  assert.throws(() => validateModel(models, "gemini-3.6-flash-low", "high"), /强度/);
  assert.throws(() => validateModel(models, "unknown", ""), /模型/);
});
