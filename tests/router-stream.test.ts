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

test("a stream rejection or a broken decision never resends and JSON-only mode omits stream", async () => {
  const { classify } = await import("../server/router.ts");
  const config = { endpoint: new URL("https://fixture.invalid/v1/chat/completions"), model: "test", key: "fake" };
  const requests: unknown[] = [];
  const ask = (response: Response, stream: boolean) => classify(config, "test", new AbortController().signal,
    async (_, init) => { requests.push(JSON.parse(String(init?.body)).stream); return response; }, 1000, [], true,
    { data: "{}", taskRefs: [], allowExecution: true, ...(stream && { preview: () => {} }) });
  const json = () => Response.json({ choices: [{ message: { content: start + 'ok"}' } }] });
  await assert.rejects(ask(new Response("unsupported stream", { status: 400 }), true));
  for (const text of [frame('{"action":"execute"'), frame('{"action":"execute",}', "stop")]) {
    await assert.rejects(ask(new Response(text, { headers: { "content-type": "text/event-stream" } }), true));
  }
  assert.equal((await ask(json(), true)).action, "reply");
  assert.equal((await ask(json(), false)).action, "reply");
  assert.deepEqual(requests, [true, true, true, true, undefined]);
});

test("SSE metadata, comments and a stop-only terminal frame are supported", async () => {
  const decision = '{"action":"execute","answer":""}';
  const end = 'data: {"choices":[{"finish_reason":"stop"}]}\n\n';
  const data = ': ping\n\nevent: message\n' + frame(decision);
  assert.equal(await streamDecision(new Response(data + end), assert.fail), decision);
  await assert.rejects(streamDecision(new Response(data + end.replace('"stop"', '"length"')), assert.fail));
});

test("global chat streams only answers, rejects interruptions and cancellation, and accepts JSON fallback", async (t) => {
  const { classifyGlobal } = await import("../server/router-global.ts");
  const config = { endpoint: new URL("https://fixture.invalid/v1/chat/completions"), model: "test", key: "fake" };
  const reply = '{"action":"reply","answer":"彩虹"}';
  const stream = (text: string) => new Response(text, { headers: { "content-type": "text/event-stream" } });
  const previews: string[] = [];
  let response = stream(frame(reply.slice(0, -3)) + frame(reply.slice(-3), "stop"));
  const mock = t.mock.method(globalThis, "fetch", async (_: URL, options: RequestInit) => {
    assert.equal(JSON.parse(String(options.body)).stream, true);
    return response;
  });
  const ask = (signal = new AbortController().signal) => classifyGlobal(config, "测试", "{}", [], [], signal, [],
    async value => { previews.push(value); });
  assert.deepEqual(await ask(), JSON.parse(reply));
  assert.deepEqual(previews, ["彩", "彩虹"]);
  response = stream(frame(reply.slice(0, -3)));
  await assert.rejects(ask());
  await assert.rejects(ask(AbortSignal.abort()), /取消/);
  assert.equal(mock.mock.calls.length, 2);
  response = Response.json({ choices: [{ message: { content: reply } }] });
  assert.deepEqual(await ask(), JSON.parse(reply));
  response = stream(frame('{"action":"query","scope":"all"}', "stop"));
  previews.length = 0;
  assert.equal((await ask()).action, "query");
  assert.deepEqual(previews, []);
});

test("empty compatible gateway placeholders are inert but actual function calls never pass", async () => {
  const data = (content: string, finish_reason: string, function_call?: object) =>
    "data: " + JSON.stringify({ choices: [{ delta: { content, tool_calls: [], function_call }, finish_reason }] }) + "\n\n";
  const run = (fn: object) => streamDecision(new Response(data(start, "") + data('ok"}', "stop", fn)), () => {});
  assert.equal(await run({ name: "", arguments: "" }), start + 'ok"}');
  for (const fn of [{ name: "run" }, { arguments: "{}" }, { other: "" }]) await assert.rejects(run(fn));
});
