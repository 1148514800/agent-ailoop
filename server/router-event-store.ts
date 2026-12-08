import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { GithubCIEvent, RouterEventRecord, TaskSubscription } from "../shared/router-events.ts";
import { RouterError } from "./router.ts";

export const eventSchema = `
  CREATE TABLE router_subscriptions (
    id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES router_tasks(id),
    repo TEXT NOT NULL, sha TEXT NOT NULL, expires INTEGER NOT NULL, revision INTEGER NOT NULL,
    status TEXT NOT NULL
  ) STRICT;
  CREATE INDEX router_subscriptions_match ON router_subscriptions(repo,status,expires);
  CREATE INDEX router_subscriptions_task ON router_subscriptions(task);
  CREATE TABLE router_events (
    id TEXT PRIMARY KEY, repo TEXT NOT NULL, project TEXT NOT NULL, received INTEGER NOT NULL,
    event TEXT NOT NULL, path TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, model_called INTEGER NOT NULL DEFAULT 0, model_sent INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0,
    task TEXT REFERENCES router_tasks(id), candidate_revisions TEXT NOT NULL DEFAULT '{}',
    candidate_subscriptions TEXT NOT NULL DEFAULT '[]',
    action TEXT UNIQUE, subscription TEXT REFERENCES router_subscriptions(id)
  ) STRICT;
  CREATE INDEX router_events_project ON router_events(project,received DESC);
  CREATE INDEX router_events_pending ON router_events(status,checked,received);
  CREATE INDEX router_events_model_limit ON router_events(model_called) WHERE model_called>0;
  CREATE TABLE router_related_tasks (
    request TEXT PRIMARY KEY REFERENCES router_messages(request_id),
    task TEXT NOT NULL REFERENCES router_tasks(id), profile TEXT NOT NULL
  ) STRICT;
  PRAGMA user_version=3;
`;

type Candidate = { task: string; revision: number };
type Subscription = TaskSubscription & Candidate;
type StoredEvent = {
  id: string; project: string; path: RouterEventRecord["path"]; event: string; reason: string; status: string;
  task: string | null; action: string | null; modelCalled: number; received: number;
  subscription: string | null; revisions: string; offered: string;
};
const columns = "id,project,path,event,reason,status,task,action,model_sent AS modelCalled,received,subscription,candidate_revisions AS revisions,candidate_subscriptions AS offered";
const live = `s.policy='smart' AND s.archived IS NULL AND s.policy_revision=b.revision`;

export function eventStore(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
  const get = (id: string) => db.prepare("SELECT " + columns + " FROM router_events WHERE id=?").get(id) as StoredEvent | undefined;
  const update = (id: string, status: string, reason: string) =>
    db.prepare("UPDATE router_events SET status=?,reason=? WHERE id=?").run(status, reason, id);
  const own = (task: string, revision: number) => Number.isInteger(revision) && !!db.prepare(`
    SELECT 1 FROM router_tasks t JOIN router_sessions s ON s.id=t.session_id
    WHERE t.id=? AND s.policy_revision=? AND s.policy='smart' AND s.archived IS NULL
  `).get(task, revision);
  const matched = (repo: string, project: string, now: number, sha?: string) =>
    db.prepare(`SELECT b.id,b.task,b.repo,b.sha,b.expires,b.revision,b.status FROM router_subscriptions b
      JOIN router_tasks t ON t.id=b.task JOIN router_sessions s ON s.id=t.session_id
      WHERE b.repo=? AND s.project_id=? AND b.expires>? AND b.status='active' AND ${live}
      ${sha ? "AND b.sha=?" : ""} ORDER BY b.rowid LIMIT 24`).all(repo, project, now, ...(sha ? [sha] : [])) as Subscription[];
  const candidatesOf = (rows: Candidate[]) => Object.fromEntries(rows.map(({ task, revision }) => [task, revision]));
  const packed = (row: StoredEvent) => JSON.parse(row.event) as GithubCIEvent;
  const revisionsOf = (row: StoredEvent) => JSON.parse(row.revisions) as Record<string, number>;
  const offered = (row: StoredEvent, subs: Subscription[]) => {
    const ids = new Set<string>(JSON.parse(row.offered));
    return subs.filter((sub) => ids.has(sub.id));
  };
  function assign(id: string, sub: Subscription) {
    db.prepare("UPDATE router_subscriptions SET status='consumed' WHERE task=? AND repo=? AND sha=? AND status='active'")
      .run(sub.task, sub.repo, sub.sha);
    db.prepare(`UPDATE router_events SET task=?,subscription=?,action=?,status='waiting',
      reason='订阅已命中，等待安全的交付时点。' WHERE id=?`).run(sub.task, sub.id, randomUUID(), id);
  }
  function revoke(task: string, id?: string) {
    db.prepare(`UPDATE router_subscriptions SET status='revoked' WHERE task=? AND status IN ('active','consumed')
      ${id ? "AND id=?" : ""}`).run(task, ...(id ? [id] : []));
    db.prepare(`UPDATE router_events SET status='discarded',reason='事件授权已撤销。'
      WHERE task=? AND status='waiting' ${id ? "AND subscription=?" : ""}`).run(task, ...(id ? [id] : []));
    db.prepare(`UPDATE router_task_actions SET status='discarded',message='事件订阅授权已撤销。'
      WHERE status='queued' AND request_id IN (SELECT action FROM router_events WHERE task=? ${id ? "AND subscription=?" : ""})`)
      .run(task, ...(id ? [id] : []));
  }
  const eligible = (row: StoredEvent) => !!row.task && own(row.task, revisionsOf(row)[row.task]) &&
    row.status !== "discarded" && Date.now() - row.received <= 86_400_000 && !!row.subscription &&
    !!db.prepare("SELECT 1 FROM router_subscriptions WHERE id=? AND status=? AND expires>?")
      .get(row.subscription, row.path === "fast" ? "consumed" : "active", Date.now());
  return {
    get, packed, revisionsOf, own, update, revoke, eligible,
    permitAction(request: string, task: string) {
      const row = db.prepare("SELECT " + columns + " FROM router_events WHERE action=?").get(request) as StoredEvent | undefined;
      return !row || (row.task === task && eligible(row));
    },
    actionEvent(request: string) {
      return db.prepare("SELECT " + columns + " FROM router_events WHERE action=?").get(request) as StoredEvent | undefined;
    },
    relate(request: string, task: string, profile: string) {
      db.prepare("INSERT OR IGNORE INTO router_related_tasks VALUES (?,?,?)").run(request, task, profile);
    },
    related(request: string) {
      const row = db.prepare(`SELECT m.sequence,r.profile FROM router_related_tasks r JOIN router_messages m ON m.request_id=r.task
        WHERE r.request=?`).get(request);
      return row ? { relatedRef: "T" + row.sequence, executionProfile: String(row.profile) } : undefined;
    },
    create(task: string, repo: string, sha: string, expires: number, revision: number) {
      return transaction(() => {
        if (!own(task, revision)) throw new RouterError(409, "会话执行授权已变化。");
        const existing = db.prepare(`SELECT id,repo,sha,expires,status FROM router_subscriptions
          WHERE task=? AND repo=? AND sha=? AND status='active' AND expires>? AND revision=?`).get(task, repo, sha, Date.now(), revision);
        if (existing) return existing;
        if (db.prepare("SELECT count(*) AS n FROM router_subscriptions WHERE repo=? AND status='active' AND expires>?").get(repo, Date.now())!.n as number >= 20) {
          throw new RouterError(409, "该仓库的有效订阅已达上限。");
        }
        const id = randomUUID();
        db.prepare("INSERT INTO router_subscriptions VALUES (?,?,?,?,?,?,'active')").run(id, task, repo, sha, expires, revision);
        return { id, repo, sha, expires, status: "active" };
      });
    },
    remove(task: string, id: string) {
      transaction(() => revoke(task, id));
    },
    record(event: GithubCIEvent, project: string, slow: boolean, filtered?: string) {
      return transaction(() => {
        if (get(event.id)) return { duplicate: true };
        const now = Date.now();
        const exact = filtered ? [] : matched(event.repo, project, now, event.sha);
        const distinct = new Map(exact.map((sub) => [sub.task, sub]));
        const inactive = !exact.length && db.prepare(`SELECT 1 FROM router_subscriptions b
          JOIN router_tasks t ON t.id=b.task JOIN router_sessions s ON s.id=t.session_id
          WHERE b.repo=? AND b.sha=? AND s.project_id=? LIMIT 1`).get(event.repo, event.sha, project);
        const possible = slow && !exact.length && !filtered && !inactive ? matched(event.repo, project, now) : [];
        const path = exact.length ? "fast" : possible.length ? "slow" : "filter";
        const status = distinct.size > 1 ? "confirm" : exact.length ? "matching" : possible.length ? "unclassified" : "ignored";
        const reason = distinct.size > 1 ? "多个任务命中，请确认唯一目标。" : filtered ??
          (possible.length ? "等待语义分类。" : exact.length ? "已命中精确订阅。" :
            inactive ? "匹配的订阅已消费、撤销或过期。" : "没有有效的精确订阅。");
        db.prepare(`INSERT INTO router_events(id,repo,project,received,event,path,status,reason,candidate_revisions,candidate_subscriptions) VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(event.id, event.repo, project, now, JSON.stringify(event), path, status, reason, JSON.stringify(candidatesOf(exact.length ? exact : possible)),
            JSON.stringify((exact.length ? exact : possible).map(({ id }) => id)));
        if (distinct.size === 1) assign(event.id, distinct.values().next().value!);
        return { duplicate: false, path, status: get(event.id)!.status };
      });
    },
    pending() {
      return db.prepare(`SELECT ${columns} FROM router_events WHERE status IN ('unclassified','waiting') AND checked<=?
        ORDER BY checked,received,rowid LIMIT 16`).all(Date.now()) as StoredEvent[];
    },
    currentCandidates(repo: string, project: string, row: StoredEvent) {
      const revisions = revisionsOf(row);
      return [...new Set(offered(row, matched(repo, project, Date.now())).filter(({ task, revision }) =>
        revisions[task] === revision).map(({ task }) => task))].slice(0, 8);
    },
    defer(id: string) { db.prepare("UPDATE router_events SET checked=? WHERE id=?").run(Date.now() + 5000, id); },
    beginModel(id: string) {
      return transaction(() => {
        const row = get(id);
        if (row?.status !== "unclassified") return false;
        const now = Date.now();
        // Keep the rolling limit across restarts.
        const { n } = db.prepare("SELECT count(*) AS n FROM router_events WHERE model_called>?").get(now - 60_000)!;
        if (Number(n) >= 4 || now - row.received > 60_000) {
          update(id, "ignored", "已达到模型调用限制或分类窗口已过期。");
          return false;
        }
        db.prepare("UPDATE router_events SET model_called=?,status='model_unknown',reason='分类结果待核对，重启后不重放。' WHERE id=?").run(now, id);
        return true;
      });
    },
    markModelSent(id: string) { db.prepare("UPDATE router_events SET model_sent=1 WHERE id=? AND status='model_unknown'").run(id); },
    propose(id: string, task: string) {
      db.prepare("UPDATE router_events SET task=?,status='confirm',reason='模型建议关联此任务，等待用户确认。' WHERE id=? AND status='model_unknown'")
        .run(task, id);
    },
    confirm(id: string, task: string, approve: boolean) {
      return transaction(() => {
        const row = get(id);
        if (!row || row.status !== "confirm" || (row.task && row.task !== task) || !own(task, revisionsOf(row)[task])) {
          throw new RouterError(409, "事件目标或执行授权已变化。");
        }
        if (Date.now() - row.received > 86_400_000) throw new RouterError(409, "事件确认已过期。");
        if (!approve) return update(id, "ignored", "用户已忽略该事件。");
        const event = packed(row);
        const subs = matched(event.repo, row.project, Date.now(), row.path === "fast" ? event.sha : undefined);
        const sub = offered(row, subs).find((item) => item.task === task);
        if (!sub) throw new RouterError(409, "任务的事件订阅已失效。");
        if (row.path === "fast") assign(id, sub);
        else {
          db.prepare("UPDATE router_events SET task=?,subscription=?,action=?,status='waiting',reason='用户已确认关联。' WHERE id=?")
            .run(task, sub.id, randomUUID(), id);
        }
      });
    },
    list(task: string, project: string) {
      const subscriptions = db.prepare(`SELECT id,repo,sha,expires,
        CASE WHEN status='active' AND expires<=? THEN 'expired' ELSE status END AS status
        FROM router_subscriptions WHERE task=? ORDER BY rowid DESC LIMIT 30`).all(Date.now(), task) as TaskSubscription[];
      const records = db.prepare(`SELECT ${columns} FROM router_events WHERE project=? ORDER BY received DESC,rowid DESC LIMIT 60`)
        .all(project) as StoredEvent[];
      const events = records.filter((row) => row.task === task || (!row.task && (row.path === "filter" || Object.hasOwn(revisionsOf(row), task))))
        .slice(0, 20).map((row): RouterEventRecord => {
          const action = row.action ? db.prepare("SELECT status,message,run_id FROM router_task_actions WHERE request_id=?").get(row.action) : undefined;
          return { ...packed(row), path: row.path, modelCalled: !!row.modelCalled,
            status: action ? String(action.status) : row.status === "confirm" && !own(task, revisionsOf(row)[task]) ? "discarded" : row.status,
            reason: action?.message ? String(action.message) : row.reason, runId: action ? action.run_id as number | null : null };
        });
      return { subscriptions, events };
    },
  };
}
