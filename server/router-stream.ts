// Preview only the conversational answer. No command is derived from partial JSON.
function answerPrefix(raw: string) {
  const match = /^\s*\{\s*"action"\s*:\s*"(?:reply|clarify)"\s*,\s*(?:"needs_plan"\s*:\s*false\s*,\s*)?"answer"\s*:\s*"((?:[^"\\]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*)/u.exec(raw);
  if (!match || match[1].length > 12000) return "";
  try {
    const value: string = JSON.parse('"' + match[1] + '"');
    return value.isWellFormed() && [...value].length <= 1000 ? value : "";
  } catch { return ""; }
}

export function safePrefix(answer: string, secrets: readonly string[]) {
  // Never publish the start of a known key split across frames.
  let end = answer.search(/sk-|gh[pousr]_|github_pat_|AIza|Bearer|-----BEGIN|~~~|\x60{3}/i);
  if (end < 0) end = answer.length;
  for (const key of secrets) {
    if (!key) continue;
    const start = answer.indexOf(key);
    if (start >= 0) end = Math.min(end, start);
    const from = Math.max(0, answer.length - key.length + 1);
    for (let i = answer.indexOf(key[0], from); i >= 0 && i < end; i = answer.indexOf(key[0], i + 1)) {
      if (key.startsWith(answer.slice(i))) { end = i; break; }
    }
  }
  return answer.slice(0, end);
}

export async function streamDecision(response: Response, preview: (answer: string) => void) {
  const reader = response.body?.getReader();
  const invalid = () => Error("Invalid model stream");
  if (!reader) throw invalid();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "", raw = "", size = 0, stopped = false;
  async function frame(block: string) {
    const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (!data) return false;
    if (data.trim() === "[DONE]") return true;
    const packet = JSON.parse(data);
    if (packet.error || !Array.isArray(packet.choices)) throw invalid();
    if (!packet.choices.length) return false;
    const choice = packet.choices[0];
    // Some compatible servers omit the empty delta on the final stop frame.
    const delta = choice.delta ?? (choice.finish_reason === "stop" && !choice.message && !choice.tool_calls && !choice.function_call ? {} : null);
    if (typeof delta !== "object" || Array.isArray(delta)) throw invalid();
    // Compatible gateways may serialize empty protobuf defaults on every frame.
    const fn = delta?.function_call;
    const emptyFunction = fn && typeof fn === "object" && !Array.isArray(fn) &&
      Object.entries(fn).every(([key, value]) => (key === "name" || key === "arguments") && value === "");
    if (packet.choices.length !== 1 || !delta ||
        (delta.tool_calls != null && (!Array.isArray(delta.tool_calls) || delta.tool_calls.length)) ||
        (fn != null && !emptyFunction) ||
        (choice.finish_reason != null && choice.finish_reason !== "" && choice.finish_reason !== "stop")) throw invalid();
    if (delta.content != null) {
      if (stopped || typeof delta.content !== "string") throw invalid();
      raw += delta.content;
      if (raw.length > 32768) throw invalid();
      const answer = answerPrefix(raw);
      if (answer) await preview(answer);
    }
    if (choice.finish_reason === "stop") stopped = true;
    return false;
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      size += value?.byteLength ?? 0;
      if (size > 1024 * 1024) throw invalid();
      pending += decoder.decode(value, { stream: !done });
      const blocks = pending.split(/\r?\n\r?\n/);
      pending = done ? "" : blocks.pop()!;
      for (const block of blocks) {
        if (await frame(block)) {
          if (!stopped) throw invalid();
          return raw;
        }
      }
      if (done) {
        if (!stopped) throw invalid();
        return raw;
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
}
