import { readFileSync } from "node:fs";
import { posix } from "node:path";
import type { Rule, Rules } from "../agent-autoloop/kernel/rules.ts";
import { RouterError } from "./router.ts";

export type RemoteProject = { device: string; directory: string; agents: string[] };
export type RemoteConfig = {
  devices: Record<string, { name: string; os: "macOS" }>;
  projects: Record<string, RemoteProject>;
  codexModels: string[];
};

export const idPattern = /^[a-z][a-z0-9-]{0,62}$/;
export const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export function absoluteDirectory(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && value !== "/" &&
    posix.normalize(value) === value && !value.endsWith("/") && !/[\\\x00-\x1f\x7f]/.test(value) &&
    !value.startsWith("//");
}

export function loadRemoteConfig(file: string): RemoteConfig {
  const config = JSON.parse(readFileSync(file, "utf8")) as RemoteConfig;
  for (const [id, device] of Object.entries(config.devices)) {
    if (!idPattern.test(id) || typeof device.name !== "string" || !device.name.trim() || device.os !== "macOS") {
      throw new Error("设备配置无效");
    }
  }
  for (const [id, project] of Object.entries(config.projects)) {
    if (!idPattern.test(id) || !Object.hasOwn(config.devices, project.device) || !absoluteDirectory(project.directory) ||
        !Array.isArray(project.agents) || !project.agents.length || !project.agents.every((agent) => idPattern.test(agent))) {
      throw new Error("项目设备绑定配置无效");
    }
  }
  if (!Array.isArray(config.codexModels) || !config.codexModels.every((model) => modelPattern.test(model))) {
    throw new Error("远程 Codex 模型配置无效");
  }
  return config;
}

export function validateRemoteRoute(config: RemoteConfig, rules: Rules, projectId: string, rule: Rule) {
  const project = Object.hasOwn(config.projects, projectId) ? config.projects[projectId] : undefined;
  const agent = Object.hasOwn(rules.agents, rule.to) ? rules.agents[rule.to] : undefined;
  if (agent?.use === "dsh") throw new RouterError(409, "DSH 当前版本未通过远程文件隔离验收，仅可本地使用。");
  if (!project || !agent || project.device !== agent.worker || project.directory !== rule.cwd ||
      !project.agents.includes(rule.to) || agent.use !== "codex" ||
      !["read", "edit"].includes(agent.access) || agent.program || agent.command || rule.skill || rule.emits ||
      rule.execution?.providerRef) {
    throw new RouterError(409, "项目路径、设备或 Agent 不在服务器登记的授权范围内。");
  }
  return project;
}
