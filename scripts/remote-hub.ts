import { readConfig } from "../agent-autoloop/host/config.ts";

const config = readConfig();
if (!process.env.AGENT_AUTOLOOP_HOME || !config.hub || !/^127\.0\.0\.1:\d+$/.test(config.hub.listen) ||
    config.url !== `http://${config.hub.listen}` || config.worker || Object.keys(config.channels ?? {}).length) {
  throw new Error("Server Mode 的 Hub 须单独配置在回环地址，且不能配置 Worker 或通道");
}
const { up } = await import("../agent-autoloop/host/up.ts");
await up();
