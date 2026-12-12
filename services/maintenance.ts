import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadHub } from "../server/hub.ts";
import { factFrames } from "../server/router-facts.ts";
import type { State } from "../shared/types.ts";
import { jsonResponse, supervisionIdentity } from "../watchdog/monitor.ts";
import { directory, home } from "./config.ts";

export const upgradeFile = join(directory, "upgrade.json");
export type Gate = { phase: "normal" | "draining" | "frozen"; token: string | null };
export const maintenanceProtocol = 1;

export async function maintenance(phase?: Gate["phase"], token?: string) {
  const hub = await loadHub();
  const response = await fetch(hub.url + "/v1/maintenance", {
    redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { authorization: "Bearer " + hub.owner, ...(phase && { "content-type": "application/json" }) },
    ...(phase && { method: "POST", body: JSON.stringify({ phase, token }) }),
  });
  if (response.status === 409) {
    const value = await jsonResponse<{ error: string }>(response.clone(), 16384).catch(() => null);
    throw Error(value?.error ?? "中台未确认维护状态。");
  }
  if (!response.ok) throw Error("Hub 未提供可核对的维护门禁。");
  const gate = await jsonResponse<Gate>(response, 16384);
  if (gate.phase === "normal" ? gate.token !== null :
      !["draining", "frozen"].includes(gate.phase) || !/^[a-f0-9]{48}$/.test(gate.token ?? "")) {
    throw Error("Hub 维护状态无效。");
  }
  return gate;
}

export async function verifyNoLocalAgent() {
  const runs = join(home, "worker", "runs");
  const entries = await readdir(runs, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isDirectory()) throw Error("无法核对本机 Worker 账本目录。");
    const record = await lstat(join(runs, entry.name, "entry.json")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (record) throw Error("本机 Worker 账本仍有未清理的执行，请核对 Agent 进程及回执。");
  }
}

type Snapshot = { hub: Awaited<ReturnType<typeof loadHub>>; state: State };

async function anchor({ hub, state }: Snapshot, sequence: number) {
  if (sequence === 0) return null;
  const response = await fetch(hub.url + "/v1/stream?after=" + (sequence - 1), {
    redirect: "error", headers: { authorization: "Bearer " + hub.owner }, signal: AbortSignal.timeout(5000),
  });
  if (response.ok && response.body && response.headers.get("content-type")?.startsWith("text/event-stream")) {
    for await (const { fact, fingerprint } of factFrames(response.body)) {
      if (fact.seq === sequence && state.seq >= sequence) return fingerprint;
      break;
    }
  } else await response.body?.cancel();
  throw Error("无法找到原 Hub 事实锚点。");
}

async function localProof(sequence: number) {
  const hubFile = join(home, "hub.db");
  const consoleFile = join(home, "router-memory", "router-memory.sqlite");
  const data = await realpath(home);
  const files = await Promise.all([home, hubFile, consoleFile].map(async (file) => {
    const info = await lstat(file, { bigint: true });
    if (info.isSymbolicLink()) throw Error("无法验证数据目录或数据库的文件身份。");
    return [info.dev.toString(), info.ino.toString()];
  }));
  const hubDb = new DatabaseSync(hubFile, { readOnly: true });
  const consoleDb = new DatabaseSync(consoleFile, { readOnly: true });
  try {
    const hash = createHash("sha256");
    let count = 0;
    for (const { seq, fact } of hubDb.prepare("SELECT seq,fact FROM facts WHERE seq<=? ORDER BY seq").iterate(sequence)) {
      if (seq !== ++count) throw Error("Hub 事实历史不连续。");
      hash.update(JSON.stringify([seq, fact]));
    }
    if (count !== sequence) throw Error("Hub 本地事实与接口序列不一致。");
    for (const db of [hubDb, consoleDb]) {
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw Error("数据库完整性核对失败。");
    }
    const rules = resolve(process.env.AGENT_AUTOLOOP_RULES ?? join(home, "rules.json"));
    const optional = async (file: string) => readFile(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const config = createHash("sha256").update(JSON.stringify([
      await readFile(join(home, "config.json"), "utf8"), await realpath(rules), await readFile(rules, "utf8"),
      await optional(rules + ".router-projects.json"), await optional(rules + ".router-plans.json"),
    ])).digest("hex");
    return {
      data, files, history: hash.digest("hex"),
      schemas: [hubDb, consoleDb].map((db) => Number(db.prepare("PRAGMA user_version").get()?.user_version)),
      config,
    };
  } finally { consoleDb.close(); hubDb.close(); }
}

export async function captureContinuity(snapshot: Snapshot) {
  const { state } = snapshot;
  if (!state.hubIdentity || state.maintenance !== "frozen") throw Error("无法核对已冻结的本机 Hub 身份。");
  return { identity: supervisionIdentity(snapshot.hub, state), sequence: state.seq,
    fingerprint: await anchor(snapshot, state.seq), local: await localProof(state.seq) };
}

export async function verifyContinuity(snapshot: Snapshot, prior: Awaited<ReturnType<typeof captureContinuity>>) {
  if (!snapshot.state.hubIdentity || snapshot.state.maintenance !== "frozen" ||
      supervisionIdentity(snapshot.hub, snapshot.state) !== prior.identity || snapshot.state.seq < prior.sequence) {
    throw Error("Hub 身份、维护门禁或事实序号已变化。");
  }
  const current = await localProof(prior.sequence);
  if (JSON.stringify(current) !== JSON.stringify(prior.local) ||
      await anchor(snapshot, prior.sequence) !== prior.fingerprint) throw Error("升级后的数据库、配置或事实锚点不一致。");
}
