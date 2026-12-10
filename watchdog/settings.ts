import { timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { WatchdogSettings } from "../shared/watchdog.ts";

export const defaults: WatchdogSettings = {
  enabled: true, mode: "notify", interval: 15000, failures: 2, recovery: 2,
  heartbeat: 180000, progress: 3600000, unknown: 600000, waiting: 900000,
  approval: 1800000, backlog: 64, cooldown: 900000,
};
const limits = {
  interval: [1000, 300000], failures: [1, 10], recovery: [1, 10], heartbeat: [60000, 3600000],
  progress: [60000, 86400000], unknown: [1000, 86400000], waiting: [1000, 86400000],
  approval: [60000, 86400000], backlog: [1, 256], cooldown: [1000, 86400000],
} as const;
export function parseSettings(input: unknown): WatchdogSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("设置格式无效。");
  const value = input as WatchdogSettings;
  if (Object.keys(value).length !== Object.keys(defaults).length || typeof value.enabled !== "boolean" ||
      !["monitor", "notify", "intervene"].includes(value.mode)) throw Error("设置格式无效。");
  for (const [name, [min, max]] of Object.entries(limits) as [keyof typeof limits, readonly [number, number]][]) {
    if (!Number.isSafeInteger(value[name]) || value[name] < min || value[name] > max) throw Error("监督阈值或检查间隔超出范围。");
  }
  return value;
}

export const watchdogDirectory = (home: string) => join(home, "watchdog");
export function readToken(home: string) {
  const path = join(watchdogDirectory(home), "token");
  const info = lstatSync(path);
  if (!info.isFile() || info.size !== 64 || (process.platform !== "win32" && info.mode & 0o077)) throw Error("监督凭据不可用。");
  const token = readFileSync(path, "utf8");
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error("监督凭据不可用。");
  return token;
}
export function authorized(header: string | undefined, token: string) {
  const value = Buffer.from(header ?? "");
  const expected = Buffer.from("Bearer " + token);
  return value.length === expected.length && timingSafeEqual(value, expected);
}
export function localPort(raw: string | undefined, fallback: number) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535 || (raw !== undefined && !/^\d+$/.test(raw))) throw Error("本机端口无效。");
  return value;
}
