import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Fact } from "../shared/types.ts";
import type { Hub } from "./hub.ts";
import type { factStore } from "./router-fact-store.ts";

export const hubFingerprint = (hub: Hub) => hub.source && createHash("sha256")
  .update(JSON.stringify(["router-memory", hub.url, hub.source.name, hub.owner, hub.source.key])).digest("hex");

export async function* factFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<{ fact: Fact; fingerprint: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      pending += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = pending.indexOf("\n\n")) >= 0) {
        if (end > 16_000_000) throw Error("Fact frame exceeds limit");
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const lines = frame.split("\n");
        if (lines.every((line) => line.startsWith(":"))) continue;
        const id = lines.find((line) => line.startsWith("id: "))?.slice(4);
        const data = lines.find((line) => line.startsWith("data: "))?.slice(6);
        if (!id || !data || !lines.includes("event: fact")) throw Error("Invalid fact frame");
        const fact = JSON.parse(data) as Fact;
        if (!Number.isSafeInteger(fact.seq) || fact.seq < 1 || String(fact.seq) !== id || !Array.isArray(fact.changes)) {
          throw Error("Invalid fact sequence");
        }
        yield { fact, fingerprint: createHash("sha256").update(data).digest("hex") };
      }
      if (pending.length > 16_000_000) throw Error("Fact frame exceeds limit");
    }
  } finally { await reader.cancel().catch(() => {}); }
}

export function consumeRouterFacts(load: () => Promise<Hub>, store: () => ReturnType<typeof factStore>, request = fetch) {
  const stop = new AbortController();
  let active: Promise<void> | undefined;
  let online: { identity: string; head: number } | undefined;
  let reconcileAfter = 0;
  let reconcileAt = 0;

  async function connect() {
    const hub = await load();
    const identity = hubFingerprint(hub);
    if (!identity) return;
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]);
    const get = (path: string, requestSignal: AbortSignal) => request(hub.url + path, {
      redirect: "error", headers: { authorization: "Bearer " + hub.owner }, signal: requestSignal,
    });
    const state = await get("/v1/state", AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    if (!state.ok) { await state.body?.cancel(); return; }
    const { seq } = await state.json();
    if (!Number.isSafeInteger(seq) || seq < 0) return;
    const db = store();
    let cursor = db.cursor();
    if (!cursor || cursor.identity !== identity || cursor.seq > seq) {
      db.reset(identity, Math.max(0, seq - 1));
      cursor = db.cursor()!;
      reconcileAfter = 0;
    }
    const anchor = cursor.fingerprint ? cursor.seq : null;
    const after = anchor ? anchor - 1 : cursor.seq;
    const response = await get("/v1/stream?after=" + after, signal);
    if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
      await response.body?.cancel();
      return;
    }
    if (!anchor) online = { identity, head: seq };
    let checking = anchor;
    for await (const { fact, fingerprint } of factFrames(response.body)) {
      if ((checking !== null && fact.seq !== checking) || !db.ingest(identity, fact, fingerprint)) {
        db.reset(identity, Math.max(0, seq - 1));
        return;
      }
      checking = null;
      online = { identity, head: Math.max(seq, fact.seq) };
    }
  }

  function reconcile() {
    if (!online || Date.now() < reconcileAt) return;
    reconcileAfter = store().reconcile(reconcileAfter, online.identity);
    reconcileAt = Date.now() + 60_000;
  }

  return {
    start() {
      active ??= (async () => {
        while (!stop.signal.aborted) {
          try { await connect(); } catch { /* Keep the durable cursor on transient transport failure. */ }
          finally { online = undefined; }
          await delay(1500, undefined, { signal: stop.signal, ref: false }).catch(() => {});
        }
      })();
    },
    supervision() {
      const cursor = store().cursor();
      return { active: !!online && cursor?.identity === online.identity && cursor.seq >= online.head,
        identity: cursor?.identity ?? null, sequence: cursor?.seq ?? null };
    },
    current() {
      if (online) {
        reconcile();
        const cursor = store().cursor();
        if (cursor?.identity === online.identity && cursor.seq >= online.head) return online.identity;
      }
      return null;
    },
    async close() { stop.abort(); await active; },
  };
}
