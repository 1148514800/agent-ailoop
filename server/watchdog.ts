import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { authorized, localPort, readToken, watchdogDirectory } from "../watchdog/settings.ts";
import { jsonResponse } from "../watchdog/monitor.ts";
import type { WatchdogSettings } from "../shared/watchdog.ts";

export function watchdogAuthorizes(home: string, header: string | undefined) {
  try { return authorized(header, readToken(home)); }
  catch { return false; }
}

export function watchdogGrant(home: string, operation: string, name: "review" | "receipt", reference: string) {
  try {
    const db = new DatabaseSync(join(watchdogDirectory(home), "incidents.sqlite"), { readOnly: true });
    try {
      const row = db.prepare(`SELECT i.reference,i.kind FROM recoveries r JOIN incidents i ON i.id=r.incident
        WHERE r.operation=? AND r.state='checking' AND r.at>? AND i.state<>'resolved'`).get(operation, Date.now() - 30000);
      return row?.reference === reference && (name === "review" || row.kind === "unknown-receipt");
    } finally { db.close(); }
  } catch { return false; }
}

export async function watchdogProxy(home: string, url: URL, body?: object) {
  const suffix = url.pathname.slice("/api/watchdog".length);
  const route = suffix === "" ? "/status" : suffix;
  if (!(body === undefined ? suffix === "" : suffix === "/settings" ||
    /^\/incidents\/[a-f0-9-]{36}\/(acknowledge|suppress|review)$/.test(suffix))) return null;
  const port = localPort(process.env.AUTOLOOP_WATCHDOG_PORT, 4176);
  const token = readToken(home);
  const response = await fetch("http://127.0.0.1:" + port + route + url.search, {
    redirect: "error", signal: AbortSignal.timeout(6500),
    headers: { authorization: "Bearer " + token, ...(body && { "content-type": "application/json" }) },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  const value = await jsonResponse(new Response(response.body), 1024 * 1024);
  return { status: response.status, value };
}

import type { PauseEvidence } from "../shared/watchdog.ts";
import { pauseKinds } from "../shared/watchdog.ts";
import type { Hub } from "./hub.ts";
import type { State } from "../shared/types.ts";
import { factFrames } from "./router-facts.ts";
import { supervisionIdentity } from "../watchdog/monitor.ts";

export function matchPauseEvidence(evidence: PauseEvidence, sample: Pick<import("../shared/watchdog.ts").ConsoleSupervision, "master" | "active">) {
  return !!sample.master.enabled && sample.master.generation === evidence.generation &&
    pauseKinds.some((kind) => kind === evidence.kind) &&
    sample.active.some(({ id, version, violations }) => id === evidence.reference && version === evidence.version && violations.includes(evidence.kind));
}

export function withPauseGrant(home: string, operation: string, evidence: PauseEvidence, apply: () => string) {
  if (process.env.AUTOLOOP_WATCHDOG_ALLOW_PAUSE !== "1" ||
      !pauseKinds.some((kind) => kind === evidence.kind) || operation !== "pause:" + evidence.generation) return "declined";
  try {
    const path = join(watchdogDirectory(home), "incidents.sqlite");
    if (!lstatSync(path).isFile()) return "declined";
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE");
      const row = db.prepare(`SELECT p.proof FROM recoveries r JOIN incidents i ON i.id=r.incident JOIN recovery_proofs p ON p.operation=r.operation
        WHERE r.operation=? AND i.id=? AND i.kind=? AND i.reference=? AND i.last=?
        AND r.state='checking' AND r.at>? AND i.state IN ('open','recovering')`).get(
          operation, evidence.incident, evidence.kind, evidence.reference, evidence.observed, Date.now()-30000);
      const settings = db.prepare("SELECT data FROM settings WHERE id=1").get();
      if (row?.proof !== JSON.stringify(evidence) || !settings) return "declined";
      const value = JSON.parse(String(settings.data)) as WatchdogSettings;
      return value.enabled && value.mode === "intervene" ? apply() : "declined";
    } finally { db.close(); }
  } catch { return "declined"; }
}

export async function verifyPauseHub(loadHub: () => Promise<Hub>, evidence: PauseEvidence) {
  try {
    const hub = await loadHub();
    const signal = AbortSignal.timeout(2500);
    const headers = { authorization: "Bearer " + hub.owner };
    const state = await fetch(hub.url + "/v1/state", { headers, signal, redirect: "error" }).then((response) => jsonResponse<State>(response));
    const anchor = evidence.hub;
    if (supervisionIdentity(hub, state) !== anchor.config || !Number.isSafeInteger(state.seq) ||
        state.seq < anchor.sequence || !Number.isSafeInteger(anchor.sequence) || anchor.sequence <= 0) return false;
    const response = await fetch(hub.url + "/v1/stream?after=" + (anchor.sequence - 1), { headers, signal, redirect: "error" });
    if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
      await response.body?.cancel();
      return false;
    }
    for await (const { fact, fingerprint } of factFrames(response.body)) {
      if (fact.seq !== anchor.sequence || fingerprint !== anchor.fingerprint) return false;
      return supervisionIdentity(await loadHub(), {}) === supervisionIdentity(hub, {});
    }
    return false;
  } catch { return false; }
}
