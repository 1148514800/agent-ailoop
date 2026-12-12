import test from "node:test";
import assert from "node:assert/strict";
import { safePrefix, streamDecision } from "../server/router-stream.ts";

const frame = (content: string, finish_reason: string | null = null) =>
  "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }) + "\r\n\r\n";
const start = '{"action":"reply","needs_plan":false,"answer":"';

test("stream previews decode UTF-8, split JSON escapes and withhold credential prefixes", async () => {
  const secret = "random-credential-04582";
  const text = frame(start + "中文\\") + frame('n\\"引号\\"') + frame("random-cre") + frame('dential-04582"}', "stop") + "data: [DONE]\n\n";
  const bytes = new TextEncoder().encode(text);
  const previews: string[] = [];
  const result = await streamDecision(new Response(new ReadableStream({
    start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); },
  })), value => previews.push(safePrefix(value, [secret])));
  assert.equal(previews[0], "中文");
  assert.equal(previews.at(-1), '中文\n"引号"');
  assert.ok(previews.every(value => !value.includes("random")));
  assert.ok(JSON.parse(result).answer.endsWith(secret));
});

test("control decisions have no preview and truncated streams fail closed", async () => {
  const control = '{"action":"execute","task":"only a proposal","answer":""}';
  assert.equal(await streamDecision(new Response(frame(control, "stop")), assert.fail), control);
  for (const end of [null, "length", "tool_calls"]) {
    await assert.rejects(streamDecision(new Response(frame(control, end) + "data: [DONE]\n\n"), assert.fail));
  }
  await assert.rejects(streamDecision(new Response(frame(control)), assert.fail));
});
