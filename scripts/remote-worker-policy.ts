import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Job } from "../agent-autoloop/protocol/job.ts";
import { CODEX_EFFORTS } from "../shared/router.ts";
import { absoluteDirectory, idPattern, modelPattern } from "../server/remote-config.ts";

type Agent = { use: "codex"; program: string; access: "read" | "edit" };
type Policy = { device: string; projects: Record<string, { directory: string; agents: string[] }>; agents: Record<string, Agent> };
const sessionPattern = /^[a-z0-9][a-z0-9_-]{0,127}$/i;

function isRuleFor(rule: string, project: string) {
  return rule === (project === "default" ? "ai-router" : `ai-project-${project}`) ||
    new RegExp(`^(?:ai-profile-${project}-(?:fast|strong)-|ai-plan/${project}/)[0-9a-f]{24}$`).test(rule);
}

function authorize(home: string, policy: Policy, job: Job, resume: string | null) {
  if (job.agent.use !== "codex") throw new Error("远程模式仅启用已验证的 Codex 路由。DSH 执行需要独立文件系统隔离");
  const agent = Object.hasOwn(policy.agents, job.agent.id) ? policy.agents[job.agent.id] : undefined;
  const project = Object.entries(policy.projects).find(([id, config]) => idPattern.test(id) &&
    isRuleFor(job.rule.name, id) && config.directory === job.rule.cwd && config.agents.includes(job.agent.id));
  if (!project || !agent || job.agent.access === "full" || !["read", "edit"].includes(job.agent.access) ||
      !["read", "edit"].includes(agent.access) || (job.agent.access === "edit" && agent.access !== "edit") ||
      agent.use !== job.agent.use ||
      job.agent.program !== undefined || job.agent.command !== undefined || job.agent.providerRef !== undefined ||
      job.rule.skill !== undefined || job.rule.emits !== undefined) throw new Error("任务超出 Mac 本地授权范围");
  if ((job.agent.model !== undefined && !modelPattern.test(job.agent.model)) ||
      (job.agent.effort !== undefined && !CODEX_EFFORTS.some((effort) => effort === job.agent.effort)) ||
      (job.agent.tier !== undefined && !["default", "flex", "priority"].includes(job.agent.tier))) {
    throw new Error("任务模型参数超出 Mac 本地授权范围");
  }
  const { cwd } = job.rule;
  const user = realpathSync(homedir());
  const blocked = ["/System", "/Library", "/Applications", "/private/etc", "/usr", "/bin", "/sbin", "/dev",
    ...["Library", ".ssh", ".codex", ".dsh", ".config", ".aws", ".agent-autoloop"].map((name) => join(user, name)), home];
  try {
    if (!absoluteDirectory(cwd) || realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory() ||
        cwd === user || user.startsWith(cwd + "/") || home.startsWith(cwd + "/") ||
        blocked.some((path) => cwd === path || cwd.startsWith(path + "/"))) throw new Error();
  } catch { throw new Error("项目目录不存在、包含符号链接或超出 Mac 本地授权范围"); }
  for (let directory = cwd; directory !== dirname(directory); directory = dirname(directory)) {
    if (directory !== user && existsSync(join(directory, ".codex", "config.toml"))) {
      throw new Error("远程项目不能加载项目级 Codex 配置，请使用独立授权目录");
    }
  }
  if (resume) {
    try {
      const { projectId, agentId, directory, access } = JSON.parse(readFileSync(sessionFile(home, resume), "utf8"));
      if (projectId !== project[0] || agentId !== job.agent.id || directory !== cwd || access !== job.agent.access) throw new Error();
    } catch { throw new Error("会话未在此 Mac 的同一项目、Agent 和权限下登记"); }
  }
  let program: string;
  try {
    if (!absoluteDirectory(agent.program) || !statSync(agent.program).isFile()) throw new Error();
    accessSync(agent.program, constants.X_OK);
    program = realpathSync(agent.program);
    if (Object.values(policy.projects).some((entry) => program.startsWith(entry.directory + "/"))) throw new Error();
  } catch { throw new Error("Mac 上登记的 Agent CLI 不存在或无法执行"); }
  return { program };
}

function sessionFile(home: string, session: string) {
  if (!sessionPattern.test(session)) throw new Error("会话标识无效");
  return join(home, "sessions", session + ".json");
}

export function remoteWorkerPolicy(home: string, device: string) {
  const read = () => {
    const file = join(home, "allowlist.json");
    if ((statSync(file).mode & 0o077) !== 0) throw new Error("Mac 授权文件须为 0600");
    const policy = JSON.parse(readFileSync(file, "utf8")) as Policy;
    if (policy.device !== device) throw new Error("Mac 本地设备标识与 Worker 配置不一致");
    return policy;
  };
  read();
  const paused = () => existsSync(join(home, "STOP"));
  return {
    paused,
    allowsAdapter: (use: string) => use === "codex",
    launch(job: Job, resume: string | null) {
      if (paused()) throw new Error("Mac 已停止接单");
      return authorize(home, read(), job, resume);
    },
    remember(job: Job, session: string) {
      if (!sessionPattern.test(session)) return;
      const policy = read();
      const project = Object.entries(policy.projects).find(([id, value]) => idPattern.test(id) &&
        isRuleFor(job.rule.name, id) && value.directory === job.rule.cwd && value.agents.includes(job.agent.id));
      if (!project) return;
      mkdirSync(join(home, "sessions"), { recursive: true, mode: 0o700 });
      try {
        writeFileSync(sessionFile(home, session), JSON.stringify({ projectId: project[0], agentId: job.agent.id,
          directory: job.rule.cwd, access: job.agent.access }), { mode: 0o600, flag: "wx" });
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    },
  };
}
