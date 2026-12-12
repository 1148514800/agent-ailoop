import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { localPort } from "../watchdog/settings.ts";

export const components = ["hub", "worker", "console", "watchdog"] as const;
export type Component = typeof components[number];
export const root = resolve(import.meta.dirname, "..");
export const home = resolve(process.env.AGENT_AUTOLOOP_HOME ?? join(homedir(), ".agent-autoloop"));
export const directory = join(home, "service-manager");
export const ports = {
  manager: localPort(process.env.AUTOLOOP_SERVICE_PORT, 4177),
  console: localPort(process.env.AUTOLOOP_CONSOLE_PORT === "0" ? undefined : process.env.AUTOLOOP_CONSOLE_PORT, 4175),
  watchdog: localPort(process.env.AUTOLOOP_WATCHDOG_PORT, 4176),
};
export const address = (port: number) => "http://127.0.0.1:" + port;
export const runner = join(root, "services", "main.ts");
export const version = () => {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", timeout: 3000, stdio: ["ignore","pipe","ignore"] }).trim(); }
  catch { return "unknown"; }
};
export const id = createHash("sha256").update(home).digest("hex").slice(0, 20);

export type ServiceSettings = { watchdog: boolean; recover: boolean };
const defaults: ServiceSettings = { watchdog: true, recover: true };
export function makePrivate(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw Error("本地服务目录无效。");
  if (process.platform !== "win32") chmodSync(path, 0o700);
}
export function readLocal<T>(path: string, fallback?: T): T {
  if (!existsSync(path) && fallback !== undefined) return fallback;
  const info = lstatSync(path);
  if (!info.isFile() || info.size > 4 * 1024 * 1024) throw Error("本地服务配置无效。");
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
export function writeLocal(path: string, value: unknown) {
  makePrivate(dirname(path));
  const temporary = path + "." + randomBytes(8).toString("hex");
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temporary, path);
}
export function settings(): ServiceSettings {
  const value = readLocal(join(directory, "settings.json"), defaults);
  if (typeof value.watchdog !== "boolean" || typeof value.recover !== "boolean") throw Error("服务设置无效。");
  return value;
}
export function token(create = false) {
  const file = join(directory, "token");
  if (create) {
    makePrivate(directory);
    try { writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const info = lstatSync(file);
  if (!info.isFile() || info.size !== 64 || (process.platform !== "win32" && info.mode & 0o077)) throw Error("服务凭据不可用。");
  const value = readFileSync(file, "utf8");
  if (!/^[a-f0-9]{64}$/.test(value)) throw Error("服务凭据不可用。");
  return value;
}
export const mac = (secret: string, ...parts: string[]) => createHmac("sha256", secret).update(JSON.stringify(parts)).digest("hex");
export const sameSignature = (given: string, expected: string) =>
  /^[a-f0-9]{64}$/.test(given) && timingSafeEqual(Buffer.from(given), Buffer.from(expected));

export function serviceEnvironment() {
  const environment = { ...process.env, AGENT_AUTOLOOP_HOME: home };
  delete (environment as NodeJS.ProcessEnv).AUTOLOOP_BACKUP_PASSPHRASE;
  return environment;
}
