import { lstat, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { format, parseEnv } from "node:util";
import { HOME } from "../agent-autoloop/host/home.ts";

const directory = process.env.AUTOLOOP_WINDOWS_CONTROL_DIR;
delete process.env.AUTOLOOP_WINDOWS_CONTROL_DIR;
const marker = new URL(import.meta.url).hash.slice(1);
if (!directory || !/^autoloop-[a-f0-9-]{36}$/.test(marker)) process.exit(1);
const nonce = marker.slice("autoloop-".length);
const start = join(directory, nonce + ".start");
const stop = join(directory, nonce + ".stop");

// The launcher publishes the identity record before allowing this process to listen.
const deadline = Date.now() + 20_000;
while (!(await lstat(start).catch(() => null))?.isFile()) {
  if (Date.now() >= deadline || await stat(stop).catch(() => null)) process.exit(1);
  await sleep(200);
}
await rm(start, { force: true });

const credentialName = /key|secret|token|password|credential|^owner$/i;
const secrets = new Set<string>();
function collect(value: unknown, field = "") {
  if (typeof value === "string") {
    if (value && credentialName.test(field)) secrets.add(value);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) collect(item, key);
  }
}
collect(process.env);
for (const file of [join(process.cwd(), ".env.local"), join(HOME, "secrets.env")]) {
  try { collect(parseEnv(await readFile(file, "utf8"))); } catch {}
}
try { collect(JSON.parse(await readFile(join(HOME, "config.json"), "utf8"))); } catch {}
const privateValues = [...secrets].sort((a, b) => b.length - a.length);
for (const method of ["log", "info", "warn", "error", "debug"] as const) {
  const write = console[method].bind(console);
  console[method] = (...args: unknown[]) => {
    let line = format(...args);
    for (const value of privateValues) line = line.replaceAll(value, "[已隐藏]");
    write(line.replace(/\b(?:Bearer\s+\S+|(?:sk-|gh[pousr]_|github_pat_)[\w.-]+)/gi, "[已隐藏]"));
  };
}


const control = setInterval(async () => {
  if (!process.listenerCount("SIGTERM") || !(await lstat(stop).catch(() => null))?.isFile()) return;
  clearInterval(control);
  // Invoke the same shutdown handlers as Ctrl+C, without Windows TerminateProcess.
  process.emit("SIGTERM", "SIGTERM");
}, 250);
control.unref();
