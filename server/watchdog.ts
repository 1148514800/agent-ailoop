import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { authorized, localPort, readToken, watchdogDirectory } from "../watchdog/settings.ts";
import { jsonResponse } from "../watchdog/monitor.ts";
import type { WatchdogSettings } from "../shared/watchdog.ts";

export function watchdogAuthorizes(home: string, header: string | undefined) {
  try { return authorized(header, readToken(home)); }
  catch { return false; }
}

export function watchdogGrant(home: string, operation: string, name: "pause" | "review" | "receipt", reference?: string) {
  try {
    const db = new DatabaseSync(join(watchdogDirectory(home), "incidents.sqlite"), { readOnly: true });
    try {
      const row = db.prepare(`SELECT i.reference,i.kind FROM recoveries r JOIN incidents i ON i.id=r.incident
        WHERE r.operation=? AND r.state='checking' AND r.at>? AND i.state<>'resolved'`).get(operation, Date.now() - 30000);
      if (!row) return false;
      if (name === "review") return row.reference === reference;
      if (name === "receipt") return row.reference === reference && row.kind === "unknown-receipt";
      const value = db.prepare("SELECT data FROM settings WHERE id=1").get();
      const settings = value && JSON.parse(String(value.data)) as WatchdogSettings;
      return process.env.AUTOLOOP_WATCHDOG_ALLOW_PAUSE === "1" && settings?.enabled === true && settings.mode === "intervene";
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
