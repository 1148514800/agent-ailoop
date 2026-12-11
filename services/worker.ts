import { readConfig } from "../agent-autoloop/host/config.ts";
import { hubClient } from "../agent-autoloop/protocol/client.ts";
import { createWorker } from "../agent-autoloop/worker/worker.ts";

const config = readConfig();
const worker = config.worker;
if (!worker) throw Error("本机 Worker 未登记。");
const stop = new AbortController();
for (const signal of ["SIGINT","SIGTERM"] as const) process.once(signal, () => stop.abort());
const agent = createWorker({ hub: hubClient(config.url, worker.key), name: worker.name,
  capacity: worker.capacity, unreachable: worker.unreachable, log: (message) => console.log(message) });
await agent.run(stop.signal);
