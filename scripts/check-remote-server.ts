import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.loadEnvFile(process.argv[2]);
const config = JSON.parse(readFileSync(join(process.env.AGENT_AUTOLOOP_HOME!, "config.json"), "utf8"));
const host = new URL(process.env.AUTOLOOP_CONSOLE_ORIGIN!).host;
const port = Number(process.env.AUTOLOOP_CONSOLE_PORT ?? "4175");
const key = process.env.AUTOLOOP_CONSOLE_PROXY_KEY!;
function session() {
  return new Promise<boolean>((resolve) => {
    const req = request({ host: "127.0.0.1", port, path: "/api/session", headers: { host, "x-naijia-console-key": key } }, (res) => {
      res.resume();
      resolve(res.statusCode === 200 && !!res.headers["set-cookie"]?.[0]?.includes("Secure"));
    });
    req.setTimeout(1000, () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });
}

for (let attempt = 0; attempt < 12; attempt++) {
  const hub = await fetch(new URL("/healthz", config.url), { signal: AbortSignal.timeout(1000) }).catch(() => null);
  if (hub?.ok && await session()) {
    console.log("Hub 与 Console 回环检查通过");
    process.exit(0);
  }
  await sleep(500);
}
throw new Error("Hub 或 Console 回环检查未通过");
