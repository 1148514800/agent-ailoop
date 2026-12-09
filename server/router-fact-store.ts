import type { DatabaseSync } from "node:sqlite";
import type { RouterTaskMemory } from "../shared/router-memory.ts";
import type { Fact } from "../shared/types.ts";

export const factSchema = `
  CREATE INDEX router_messages_hub_run ON router_messages(hub_identity,run_id) WHERE run_id IS NOT NULL;
  CREATE TABLE router_fact_cursor (
    slot INTEGER PRIMARY KEY CHECK(slot=1), identity TEXT NOT NULL, seq INTEGER NOT NULL, fingerprint TEXT
  ) STRICT;
  CREATE TABLE router_task_refresh (
    task TEXT PRIMARY KEY REFERENCES router_tasks(id), version TEXT NOT NULL, due INTEGER NOT NULL, priority INTEGER NOT NULL, observed INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX router_refresh_due ON router_task_refresh(priority DESC,due,task);
  CREATE TABLE router_task_snapshot (
    task TEXT PRIMARY KEY REFERENCES router_tasks(id), status TEXT NOT NULL, data TEXT NOT NULL, verified INTEGER NOT NULL,
    updated INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX router_snapshot_status ON router_task_snapshot(status,updated DESC,task);
  CREATE INDEX router_snapshot_updated ON router_task_snapshot(updated DESC,task);
`;

export type TaskSnapshot = RouterTaskMemory & {
  stage: number | null; assistant: string; plan: string; finished: number | null; updated: number | null;
};

export function factStore(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
  const cursor = () => db.prepare("SELECT identity,seq,fingerprint FROM router_fact_cursor WHERE slot=1").get() as
    { identity: string; seq: number; fingerprint: string | null } | undefined;
  const dirty = (task: string, priority = 1, observed = 0) => {
    db.prepare(`INSERT INTO router_task_refresh(task,version,due,priority,observed) VALUES(?,lower(hex(randomblob(16))),0,?,?)
      ON CONFLICT(task) DO UPDATE SET version=excluded.version,proposal_before=NULL,due=0,priority=max(priority,excluded.priority),observed=max(observed,excluded.observed)`).run(task, priority, observed);
  };
  return {
    cursor, dirty,
    reset(identity: string, seq: number) {
      transaction(() => {
        db.exec("DELETE FROM router_task_refresh; DELETE FROM router_task_snapshot;");
        db.prepare(`INSERT INTO router_task_refresh(task,version,due,priority,observed)
          SELECT t.id,lower(hex(randomblob(16))),0,0,0 FROM router_tasks t JOIN router_messages m ON m.request_id=t.origin WHERE m.hub_identity=?`).run(identity);
        db.prepare("INSERT OR REPLACE INTO router_fact_cursor VALUES(1,?,?,NULL)").run(identity, seq);
      });
    },
    ingest(identity: string, fact: Fact, fingerprint: string) {
      return transaction(() => {
        const current = cursor();
        if (!current || current.identity !== identity) return false;
        if (fact.seq === current.seq) return current.fingerprint === fingerprint;
        if (fact.seq < current.seq) return true;
        if (fact.seq !== current.seq + 1) return false;
        const affected = new Set<string>();
        for (const { table, row } of fact.changes) {
          if (!row || !["runs", "events", "cards", "timers"].includes(table)) continue;
          const lane = table === "events" ? row.subject : row.lane;
          if (typeof lane !== "string" || !/^task-[a-f0-9-]{36}$/.test(lane)) continue;
          const found = db.prepare(`SELECT t.id FROM router_messages m JOIN router_tasks t ON t.origin=m.request_id
            WHERE m.dispatch_id=? AND m.hub_identity=?`).get(lane.slice(5), identity);
          if (found) affected.add(String(found.id));
        }
        const observed = typeof fact.at === "number" ? fact.at : Date.parse(fact.at);
        for (const task of affected) dirty(task, 2, Number.isSafeInteger(observed) && observed > 0 ? observed : 0);
        db.prepare("UPDATE router_fact_cursor SET seq=?,fingerprint=? WHERE slot=1").run(fact.seq, fingerprint);
        return true;
      });
    },
    pending(now = Date.now()) {
      return db.prepare("SELECT task,version,proposal_before AS before FROM router_task_refresh WHERE due<=? ORDER BY priority DESC,due,task LIMIT 8")
        .all(now) as { task: string; version: string; before: number | null }[];
    },
    owns(id: string, version: string) {
      return !!db.prepare("SELECT 1 FROM router_task_refresh WHERE task=? AND version=?").get(id, version);
    },
    publish(id: string, version: string, snapshot: TaskSnapshot | null, done: boolean, nextPage?: number) {
      transaction(() => {
        const pending = db.prepare("SELECT version,observed FROM router_task_refresh WHERE task=?").get(id);
        if (pending?.version !== version) return;
        if (snapshot) db.prepare(`INSERT INTO router_task_snapshot VALUES(?,?,?,?,?)
          ON CONFLICT(task) DO UPDATE SET status=excluded.status,data=excluded.data,verified=excluded.verified,
          updated=max(updated,excluded.updated)`).run(id, snapshot.status, JSON.stringify(snapshot), Date.now(),
          Math.max(Number(pending.observed), snapshot.updated ?? 0) || Date.now());
        if (done) db.prepare("DELETE FROM router_task_refresh WHERE task=?").run(id);
        else if (nextPage === undefined) {
          db.prepare("UPDATE router_task_refresh SET due=? WHERE task=?").run(Date.now() + 10_000, id);
        } else {
          db.prepare("UPDATE router_task_refresh SET proposal_before=?,due=? WHERE task=?").run(nextPage, Date.now(), id);
        }
      });
    },
    reconcile(after: number, identity: string) {
      return transaction(() => {
        const rows = db.prepare(`SELECT t.id,m.sequence FROM router_messages m JOIN router_tasks t ON t.origin=m.request_id
          JOIN router_task_snapshot p ON p.task=t.id
          WHERE m.sequence>? AND m.hub_identity=? AND p.status IN ('claimed','queued','approval','continuing','retry','review','unknown','stopping')
          ORDER BY m.sequence LIMIT 4`)
          .all(after, identity) as { id: string; sequence: number }[];
        for (const { id } of rows) {
          db.prepare("INSERT OR IGNORE INTO router_task_refresh(task,version,due,priority,observed) VALUES(?,lower(hex(randomblob(16))),0,0,0)").run(id);
        }
        return rows.at(-1)?.sequence ?? 0;
      });
    },
  };
}
