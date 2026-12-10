import { once } from "node:events";
import { dataHome } from "../server/router-rule-config.ts";
import { jsonResponse } from "./monitor.ts";
import { createWatchdog } from "./service.ts";
import { localPort, readToken } from "./settings.ts";

async function main() {
  const mode = process.argv[2] ?? "start";
  const home = dataHome();
  const port = localPort(process.env.AUTOLOOP_WATCHDOG_PORT, 4176);
  if (mode === "status" || mode === "incidents") {
    const url = new URL("http://127.0.0.1:" + port + "/status");
    if (mode === "incidents") {
      for (const [name, value] of new URLSearchParams(process.argv[3] ?? "")) url.searchParams.set(name, value);
    }
    const page = await fetch(url, { headers: { authorization: "Bearer " + readToken(home) }, redirect: "error", signal: AbortSignal.timeout(5000) })
      .then((response) => jsonResponse<Record<string, unknown>>(response));
    console.log(JSON.stringify(mode === "incidents" ? { incidents: page.incidents, next: page.next, recoveries: page.recoveries } : page, null, 2));
    return;
  }
  if (mode !== "start") throw Error("用法：npm run watchdog -- [start|status|incidents]");
  const service = createWatchdog({ home, consolePort: localPort(process.env.AUTOLOOP_CONSOLE_PORT, 4175),
    allowPause: process.env.AUTOLOOP_WATCHDOG_ALLOW_PAUSE === "1", log: console.log });
  service.server.listen(port, "127.0.0.1");
  try { await once(service.server, "listening"); }
  catch { await service.close(); throw Error("无法监听监督端口，请检查端口占用。"); }
  process.once("SIGINT", () => { void service.close(); });
  process.once("SIGTERM", () => { void service.close(); });
  service.start();
  console.log("Watchdog 已启动，监督接口绑定 127.0.0.1:" + port);
}
main().catch((error: Error) => {
  const publicMessage = /^(监督|用法|无法监听|本机端口|此数据目录|接口不可用)/.test(error.message) ? error.message : "Watchdog 操作失败。";
  console.error(publicMessage);
  process.exitCode = 1;
});
