// DSH (DeepSeek Harness), 0.2.2 or newer: `dsh headless` answers one task and exits. With --json it prints one event per line:
// the opening `session` has the id a later turn goes on in, each `step_end` has that step's tokens, and the last line, `final`,
// has the answer and why the last turn ended. A turn can end with the run still going, waiting on background work that may
// start another turn, so only `final` says it's over. A resumed session keeps the permissions it was saved with unless told
// otherwise, so they're given every time; nobody is there to approve anything, so a call that needs it is refused rather than
// left waiting. It has no desktop session to open.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isNativePatch } from "./official.ts";
import { HOME } from "../../host/home.ts";
import { execFileSync } from "node:child_process";
import { commandLine } from "../../host/command.ts";
import { findProgram, tail, type Adapter, type Reading, type Usage } from "../../worker/agents.ts";
import { addUsage } from "../../protocol/validate.ts";

const PRESET = { read: "read-only", edit: "workspace-write", full: "danger-full-access" };
const NOT_FINISHED = "DSH 没跑完这一轮";
const NO_RESULT = "DSH 没有完成并留下实际结果";
const WHY_NOT: Record<string, string> = {
  aborted: "这一轮被中止了",
  blocked: "这一轮被卡住了，没有完成",
  "max-tokens": "这一轮用完了输出上限",
};

/** dsh reports each step's tokens as inputTokens / outputTokens / cacheReadTokens / cacheWriteTokens. Its inputTokens
 * leave out the cache's reads and writes; `input` counts all of it, as Codex's does. */
function stepUsage(reported: any): Usage | undefined {
  if (!reported || typeof reported !== "object") return undefined;
  const step: Usage = {};
  const count = (value: unknown) => (typeof value === "number" ? value : 0);
  if (typeof reported.inputTokens === "number")
    step.input = reported.inputTokens + count(reported.cacheReadTokens) + count(reported.cacheWriteTokens);
  if (typeof reported.outputTokens === "number") step.output = reported.outputTokens;
  if (typeof reported.cacheReadTokens === "number") step.cached = reported.cacheReadTokens;
  return Object.keys(step).length ? step : undefined;
}

function providerHome(ref: string) {
  if (!/^[a-f0-9]{32}$/.test(ref)) throw new Error("DSH 供应商配置编号不正确");
  return join(HOME, "dsh-routes", ref);
}

function providerKey(ref: string) {
  try {
    const data = JSON.parse(readFileSync(join(providerHome(ref), ".credentials.yaml"), "utf8"));
    const key = data?.refs?.AUTOLOOP_DSH_API_KEY;
    if (typeof key === "string" && key) return key;
  } catch {}
  throw new Error("本机 Worker 缺少该方案版本的 DSH API Key");
}

export default {
  command: (turn) => [
    turn.program ?? findProgram("dsh"),
    ...(turn.providerRef
      ? ["--profile", "headless", "--patch", join(providerHome(turn.providerRef), "route.yml")]
      : ["headless"]),
    "--json",
    "--permission-mode",
    PRESET[turn.access],
    "--approval-policy",
    "never",
    ...(turn.resume ? ["--session-id", turn.resume] : []),
    turn.prompt,
  ],
  environment(turn) {
    if (!turn.providerRef) return {};
    const home = providerHome(turn.providerRef);
    try {
      const patch = JSON.parse(readFileSync(join(home, "route.yml"), "utf8"));
      if (!isNativePatch(patch)) providerKey(turn.providerRef);
      const selection = patch.find((entry: { id: string }) => entry.id === "agent-default-model")?.config;
      if (selection?.model !== turn.model || selection?.reasoningEffort !== turn.effort) throw new Error();
    } catch {
      throw new Error("本机 Worker 的 DSH 供应商配置缺失或与任务版本不一致");
    }
    return { DSH_HOME: home };
  },
  read(stdout, code, stderr, providerRef) {
    const native =
      providerRef && isNativePatch(JSON.parse(readFileSync(join(providerHome(providerRef), "route.yml"), "utf8")));
    if (providerRef && !native) {
      const key = providerKey(providerRef);
      stdout = stdout.replaceAll(JSON.stringify(key).slice(1, -1), "[已隐藏]");
      stderr = stderr.replaceAll(key, "[已隐藏]");
    }
    let session: string | undefined;
    let final: { text?: unknown; reason?: { kind?: string; error?: { message?: string } } | null } | undefined;
    let failed: string | undefined;
    let usage: Usage | undefined;
    for (const line of stdout.split("\n")) {
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      // A login shell's profile prints here too, and `null` is valid JSON.
      if (!event || typeof event !== "object") continue;
      if (event.type === "session" && typeof event.sessionId === "string") session = event.sessionId;
      else if (event.type === "status" && event.phase === "step_end") usage = addUsage(usage, stepUsage(event.usage));
      else if (event.type === "final") final = event;
      // With --json a mistake in how it was started goes here and nowhere else.
      else if (event.type === "error" && typeof event.message === "string") failed = event.message;
    }
    const reading: Reading = { ...(session && { session }), ...(usage && { usage }) };
    // It has this turn's prompt in a Session that's there. From here on the work may be half done, so a later turn goes
    // on in the same Session instead of starting over.
    if (session) reading.started = true;
    if (final) {
      reading.finished = true;
      const kind = final.reason?.kind;
      if (kind === "completed") {
        if (typeof final.text === "string" && final.text.trim()) reading.text = final.text;
        else reading.error = NO_RESULT;
      } else if (kind === "error") reading.error = final.reason?.error?.message || NOT_FINISHED;
      else reading.error = WHY_NOT[kind ?? ""] ?? NOT_FINISHED;
    } else if (code !== null) {
      const why = failed || tail(stderr);
      if (code !== 0) reading.error = `退出码 ${code}：${why || "没留下原因"}`;
      else reading.error = why || NO_RESULT;
    }
    if (native && reading.error) {
      if (/ACCOUNT_QUOTA|quota|insufficient balance|余额不足/i.test(stdout))
        reading.error = "DeepSeek 官方额度不足，请检查对应账号的用量和余额。";
      else if (/SIGN_IN_REQUIRED|sign in|unauthorized|invalid api key/i.test(stdout))
        reading.error = "请在本机 DSH 中核对 DeepSeek 登录或 API Key。";
      else if (failed || final?.reason?.kind === "error" || !final)
        reading.error = "DeepSeek 官方请求未完成，请检查本机 DSH 的登录、网络和模型可用性。";
    }
    return reading;
  },
  check(program) {
    try {
      const help = execFileSync(...commandLine([program ?? findProgram("dsh"), "headless", "--help"]), {
        encoding: "utf8",
        timeout: 20_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      // The options this needs came in 0.2.2, and npm's `latest` is behind that for now.
      if (!help.includes("--approval-policy"))
        return "DSH 版本太旧，要 0.2.2 或更新：npm install -g @deepseek-ai/dsh@next --allow-scripts=koffi,node-pty,@deepseek-ai/dsh-subprocess-local";
      return null;
    } catch (error) {
      return `DSH 用不了：运行 dsh headless "hi" 看看（${(error as Error).message.split("\n")[0]}）`;
    }
  },
} satisfies Adapter;
