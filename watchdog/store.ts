import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Finding, Incident, WatchdogSettings } from "../shared/watchdog.ts";
import { defaults } from "./settings.ts";

const days = 86400000;
export function openIncidents(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS incidents (
      id TEXT PRIMARY KEY, signature TEXT NOT NULL, kind TEXT NOT NULL, component TEXT NOT NULL, severity TEXT NOT NULL,
      reference TEXT NOT NULL, hub TEXT, project TEXT, task TEXT, run INTEGER, operation TEXT, evidence TEXT NOT NULL,
      threshold INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL, missing INTEGER NOT NULL DEFAULT 0, streak INTEGER NOT NULL DEFAULT 1,
      acknowledged INTEGER, muted INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS incident_live ON incidents(signature) WHERE state<>'resolved';
    CREATE INDEX IF NOT EXISTS incident_page ON incidents(first DESC,id DESC);
    CREATE INDEX IF NOT EXISTS incident_component ON incidents(component,state);
    CREATE TABLE IF NOT EXISTS recoveries (
      operation TEXT PRIMARY KEY, incident TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      at INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL, authorization TEXT NOT NULL, attempts INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recovery_proofs (
      operation TEXT PRIMARY KEY REFERENCES recoveries(operation) ON DELETE CASCADE, proof TEXT NOT NULL
    );`);
  const transaction = <T>(action: () => T) => {
    db.exec("BEGIN IMMEDIATE");
    try { const result = action(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  const settings = () => {
    const row = db.prepare("SELECT data FROM settings WHERE id=1").get();
    return row ? JSON.parse(String(row.data)) as WatchdogSettings : { ...defaults };
  };
  const item = (id: string) => db.prepare("SELECT * FROM incidents WHERE id=? AND state<>'candidate'").get(id) as Incident | undefined;
  const signature = (finding: Finding) => createHash("sha256").update(JSON.stringify(
    [finding.component, finding.kind, finding.hub ?? null, finding.reference])).digest("hex");
  return {
    close: () => db.close(), settings, item,
    configure(value: WatchdogSettings) {
      db.prepare("INSERT INTO settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").run(JSON.stringify(value));
    },
    read<T>(key: string): T | null {
      const row = db.prepare("SELECT data FROM meta WHERE key=?").get(key);
      return row ? JSON.parse(String(row.data)) as T : null;
    },
    write(key: string, data: unknown) {
      db.prepare("INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(key, JSON.stringify(data));
    },
    observe(findings: Finding[], coverage: Set<string>, now: number, settings: WatchdogSettings, confirmed = new Set<string>()) {
      return transaction(() => {
        const seen = new Set<string>();
        for (const finding of findings) {
          const key = signature(finding);
          if (seen.has(key)) continue;
          seen.add(key);
          db.prepare(`INSERT INTO incidents(id,signature,kind,component,severity,reference,hub,project,task,run,operation,evidence,threshold,first,last,state)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'candidate') ON CONFLICT(signature) WHERE state<>'resolved' DO UPDATE SET
            last=excluded.last,count=count+1,streak=streak+1,missing=0,evidence=excluded.evidence,threshold=excluded.threshold,
            state=CASE WHEN state='suppressed' AND muted<=excluded.last THEN 'open' ELSE state END`)
            .run(randomUUID(), key, finding.kind, finding.component, finding.severity, finding.reference, finding.hub ?? null,
              finding.project ?? null, finding.task ?? null, finding.run ?? null, finding.operation ?? null,
              finding.evidence, finding.threshold, now, now);
          db.prepare("UPDATE incidents SET state='open' WHERE signature=? AND state='candidate' AND streak>=? AND first<=?")
            .run(key, settings.failures, now - (finding.wait ?? 0));
        }
        const rows = db.prepare("SELECT id,signature,component,state,hub,reference FROM incidents WHERE state<>'resolved'").all();
        for (const row of rows) {
          if (seen.has(String(row.signature)) || !coverage.has(String(row.component)) && !confirmed.has([row.component,row.hub,row.reference].join(":"))) continue;
          if (row.state === "candidate") db.prepare("DELETE FROM incidents WHERE id=?").run(row.id);
          else db.prepare("UPDATE incidents SET missing=missing+1,state=CASE WHEN missing+1>=? THEN 'resolved' ELSE state END WHERE id=?")
            .run(settings.recovery, row.id);
        }
        db.prepare(`DELETE FROM incidents WHERE id IN (SELECT id FROM incidents
          WHERE (state='resolved' AND last<?) OR (state='candidate' AND last<?) LIMIT 128)`).run(now - 30 * days, now - 2 * days);
        return db.prepare("SELECT * FROM incidents WHERE state='open' ORDER BY first,id LIMIT 256").all() as unknown as Incident[];
      });
    },
    page(filters: URLSearchParams) {
      const before = filters.get("before")?.split("_") ?? [];
      const time = (key: string, fallback: number) => {
        const raw = filters.get(key);
        return raw && /^\d{1,15}$/.test(raw) ? Number(raw) : fallback;
      };
      const rows = db.prepare(`SELECT id,kind,component,severity,reference,hub,project,task,run,operation,evidence,threshold,first,last,count,state,acknowledged
        FROM incidents WHERE state<>'candidate' AND (?='' OR state=?) AND (?='' OR project=?)
        AND (?='' OR severity=?) AND (?='' OR kind=?) AND first>=? AND first<=?
        AND (first<? OR (first=? AND id<?)) ORDER BY first DESC,id DESC LIMIT 31`).all(
          ...["state","project","severity","kind"].flatMap((key) => Array(2).fill(filters.get(key)?.slice(0, 96) ?? "")),
          time("from", 0), time("to", Number.MAX_SAFE_INTEGER), Number(before[0]) || Number.MAX_SAFE_INTEGER,
          Number(before[0]) || Number.MAX_SAFE_INTEGER, before[1] ?? "") as unknown as Incident[];
      return { incidents: rows.slice(0, 30), next: rows.length > 30 ? rows[29].first + "_" + rows[29].id : null };
    },
    acknowledge(id: string, suppress: boolean, now: number, cooldown: number) {
      return db.prepare(`UPDATE incidents SET state=?,acknowledged=?,muted=?
        WHERE id=? AND state IN ('open','acknowledged','suppressed','recovering')`)
        .run(suppress ? "suppressed" : "acknowledged", now, suppress ? now + cooldown : 0, id).changes === 1;
    },
    reserve(operation: string, incident: string, now: number, cooldown: number, reason: string, authorization: string, proof?: object) {
      return transaction(() => {
        const category = operation.split(":", 1)[0];
        if (db.prepare("SELECT 1 FROM recoveries WHERE operation LIKE ? AND at>? LIMIT 1").get(category + ":%", now - cooldown)) return false;
        const saved = db.prepare("INSERT OR IGNORE INTO recoveries(operation,incident,at,state,reason,authorization,attempts) VALUES(?,?,?,'checking',?,?,1)")
          .run(operation, incident, now, reason, authorization).changes === 1;
        if (saved && proof) db.prepare("INSERT INTO recovery_proofs VALUES(?,?)").run(operation, JSON.stringify(proof));
        if (saved) db.prepare("UPDATE incidents SET state='recovering' WHERE id=? AND state='open'").run(incident);
        return saved;
      });
    },
    finish(operation: string, state: string) {
      transaction(() => {
        db.prepare("UPDATE recoveries SET state=? WHERE operation=? AND state IN ('checking','receipt-unknown')").run(state, operation);
        db.prepare(`UPDATE incidents SET state='open' WHERE state='recovering' AND
          id=(SELECT incident FROM recoveries WHERE operation=?) AND
          NOT EXISTS (SELECT 1 FROM recoveries WHERE incident=incidents.id AND state='checking')`).run(operation);
      });
    },
    deadlines(hub: string) {
      return db.prepare("SELECT run FROM incidents WHERE component='deadline' AND hub=? AND state<>'resolved' LIMIT 256")
        .all(hub).map(({ run }) => Number(run));
    },
    recoveries() {
      return db.prepare(`SELECT r.operation,r.incident,r.at,r.state,r.reason,r.authorization,r.attempts,i.reference,i.operation AS original,i.state AS incidentState
        FROM recoveries r JOIN incidents i ON i.id=r.incident ORDER BY r.at DESC LIMIT 30`).all();
    },
  };
}
