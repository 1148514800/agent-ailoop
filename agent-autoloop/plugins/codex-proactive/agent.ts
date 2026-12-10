import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { readMessage, reportBody } from "../../worker/contract.ts";
import { findProgram, type Adapter } from "../../worker/agents.ts";
import codex, { IN_THE_APP } from "../codex/agent.ts";

export default {
  retryManually: true,
  read(stdout, code, stderr) {
    const result = codex.read(stdout, code, stderr);
    if (result.text) {
      const message = readMessage(result.text);
      const summary =
        message.outcome === "failed"
          ? "没跑成：" + message.error
          : message.outcome === "nothing"
            ? "没事可做：" + message.summary
            : message.summary;
      const asks = Array.isArray(message.receipt?.ask) && message.receipt.ask.length > 0;
      result.text = [
        summary,
        reportBody(result.text),
        asks ? "本轮有需要授权的后续步骤。请在普通会话中核对后再操作。" : "",
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    return result;
  },
  link: codex.link,
  command(turn) {
    if (process.platform !== "darwin" || turn.access !== "read" || turn.program || turn.command || turn.resume) {
      throw new Error("主动只读方案需要 macOS 原生 Codex，只允许开始独立的只读检查。");
    }
    const cwd = realpathSync(turn.cwd);
    const info = statSync(cwd, { bigint: true });
    const identity = createHash("sha256")
      .update(JSON.stringify([cwd, String(info.dev), String(info.ino), String(info.birthtimeNs)]))
      .digest("hex");
    const context = JSON.parse(readFileSync(turn.contextFile, "utf8"));
    const event = context.events?.length === 1 ? context.events[0] : undefined;
    if (
      !info.isDirectory() ||
      !event?.type?.startsWith("router.plan.") ||
      event.summary !== "主动只读目录 " + identity
    ) {
      throw new Error("主动只读任务的项目目录身份无法核对。");
    }
    return [
      findProgram("codex", () => IN_THE_APP),
      "exec",
      "--json",
      "--ephemeral",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "--ignore-rules",
      "--strict-config",
      "-c",
      'default_permissions="ailoop-readonly"',
      "-c",
      'permissions={ailoop-readonly={filesystem={":minimal"="read",":workspace_roots"={"."="read",".env"="deny",".env.*"="deny","**/.env"="deny","**/.env.*"="deny",".codex"="deny"},' +
        JSON.stringify(realpathSync(turn.contextFile)) +
        '="read"},network={enabled=false}}}',
      "-c",
      "projects={" + JSON.stringify(cwd) + '={trust_level="untrusted"}}',
      "--disable",
      "apps",
      "--disable",
      "plugins",
      "--disable",
      "request_permissions_tool",
      "--disable",
      "hooks",
      "--disable",
      "browser_use",
      "--disable",
      "in_app_browser",
      "--disable",
      "computer_use",
      "--disable",
      "multi_agent",
      "--disable",
      "memories",
      "--disable",
      "skill_mcp_dependency_install",
      "-c",
      'approval_policy="never"',
      "-c",
      "mcp_servers={}",
      "-c",
      'web_search="disabled"',
      "-c",
      "allow_login_shell=false",
      "-c",
      'shell_environment_policy={inherit="none",set={PATH="/usr/bin:/bin"}}',
      ...(turn.model ? ["-m", turn.model] : []),
      turn.prompt,
    ];
  },
} satisfies Adapter;
