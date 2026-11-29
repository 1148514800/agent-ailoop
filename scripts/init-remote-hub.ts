import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { CONFIG_FILE, parseListen, writeConfig } from "../agent-autoloop/host/config.ts";
import { HOME, RULES_FILE } from "../agent-autoloop/host/home.ts";
import { parseRules } from "../agent-autoloop/protocol/rules.ts";

if (!process.env.AGENT_AUTOLOOP_HOME || existsSync(CONFIG_FILE)) throw new Error("需要全新的 Server Mode 配置目录");
const listen = process.argv[2] ?? "127.0.0.1:3350";
if (parseListen(listen).host !== "127.0.0.1") throw new Error("Hub 仅监听回环地址");
const rules = parseRules(readFileSync(RULES_FILE, "utf8"), Date.now(), "UTC");
if (!Object.hasOwn(rules.sources, "console")) throw new Error("请在规则中登记 console 来源");
mkdirSync(HOME, { recursive: true, mode: 0o700 });
const { addKey } = await import("../agent-autoloop/host/runtime.ts");
const url = `http://${listen}`;
writeConfig({ url, hub: { listen }, owner: addKey("owner", "owner"), source: { name: "console", key: addKey("source", "console") } });
console.log("服务端独立配置已初始化。");
