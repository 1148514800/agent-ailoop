import { bundledHubCommit } from "./hub-version.ts";

process.env.AGENT_AUTOLOOP_COMMIT = bundledHubCommit;
await import(new URL("../agent-autoloop/bin/agent-autoloop.ts", import.meta.url).href);
