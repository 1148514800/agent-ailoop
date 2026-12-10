import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CISelector, GithubCIEvent, RouterEventRecord, TaskSubscription } from "../shared/router-events.ts";
import type { SubscriptionRequest } from "../agent-autoloop/protocol/validate.ts";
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

export const eventUpgrade = `
  ALTER TABLE router_subscriptions ADD COLUMN workflow INTEGER;
  ALTER TABLE router_subscriptions ADD COLUMN run INTEGER;
  ALTER TABLE router_subscriptions ADD COLUMN attempt INTEGER;
  ALTER TABLE router_subscriptions ADD COLUMN historyHours INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE router_subscriptions ADD COLUMN source_revision TEXT NOT NULL DEFAULT '';
  ALTER TABLE router_events ADD COLUMN source_revision TEXT NOT NULL DEFAULT '';
  ALTER TABLE router_events ADD COLUMN allow_history INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE router_events ADD COLUMN association INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX router_events_history ON router_events(repo,project,source_revision,allow_history,received);
  CREATE TABLE router_event_sources (
    repo TEXT PRIMARY KEY, project TEXT NOT NULL, secret TEXT NOT NULL, enabled INTEGER NOT NULL,
    slow INTEGER NOT NULL, auto INTEGER NOT NULL, revision TEXT NOT NULL, changed INTEGER NOT NULL,
    received INTEGER, problem TEXT
  ) STRICT;
  CREATE TABLE router_env_sources (
    repo TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, revision TEXT NOT NULL, changed INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE router_subscription_proposals (
    task TEXT NOT NULL REFERENCES router_tasks(id), run INTEGER NOT NULL, position INTEGER NOT NULL,
    request TEXT NOT NULL, revision INTEGER NOT NULL, source_revision TEXT NOT NULL,
    expires INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY(task,run,position)
  ) STRICT;
  ALTER TABLE router_sessions ADD COLUMN events_after INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE router_tasks ADD COLUMN events_after INTEGER NOT NULL DEFAULT 0;
  PRAGMA user_version=4;
`;

export const eventHardeningUpgrade = `
  ALTER TABLE router_subscription_proposals ADD COLUMN reason TEXT;
  UPDATE router_events SET allow_history=1 WHERE status='unclassified' AND path='slow'
    AND source_revision<>'' AND model_called=0 AND task IS NULL AND action IS NULL;
  PRAGMA user_version=5;
`;

const SUBSCRIPTION_LIMIT = "该仓库的有效订阅已达上限。";
export type ProposalDecision =
  | { status: "accepted" | "pending"; source: string }
  | { status: "blocked" | "revoked"; reason: string };

function matches(sub: CISelector, event: GithubCIEvent) {
  return (!sub.workflow || sub.workflow === event.workflow) && (!sub.run || sub.run === event.run) &&
    (!sub.attempt || sub.attempt === event.attempt);
}

type Candidate = { task: string; revision: number };
type Subscription = TaskSubscription & Candidate;
type StoredEvent = {
  id: string; project: string; path: RouterEventRecord["path"]; event: string; reason: string; status: string;
  task: string | null; action: string | null; modelCalled: number; received: number;
  subscription: string | null; revisions: string; offered: string; sourceRevision: string; association: number;
};
const columns = "id,project,path,event,reason,status,task,action,model_sent AS modelCalled,received,subscription,candidate_revisions AS revisions,candidate_subscriptions AS offered,source_revision AS sourceRevision,association";
const live = `s.policy='smart' AND s.archived IS NULL AND s.policy_revision=b.revision`;

export type SavedEventSource = { repo: string; project: string; secret: string; enabled: number; slow: number;
  auto: number; revision: string; changed: number; received: number | null; problem: string | null };

type Proposal = { task: string; run: number; position: number; request: string; revision: number;
  source_revision: string; expires: number; status: string; reason: string | null };
const proposalSelector = (request: SubscriptionRequest) =>
  ({ workflow: request.workflow_id, run: request.run_id, attempt: request.attempt, historyHours: 24 });

export function eventStore(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
  const get = (id: string) => db.prepare("SELECT " + columns + " FROM router_events WHERE id=?").get(id) as StoredEvent | undefined;
  const update = (id: string, status: string, reason: string) =>
    db.prepare("UPDATE router_events SET status=?,reason=?,allow_history=0 WHERE id=?").run(status, reason, id);
  const skipModel = (id: string, reason: string) =>
    db.prepare("UPDATE router_events SET status='ignored',reason=? WHERE id=? AND status='unclassified'").run(reason, id);
  const own = (task: string, revision: number) => Number.isInteger(revision) && !!db.prepare(`
    SELECT 1 FROM router_tasks t JOIN router_sessions s ON s.id=t.session_id
    WHERE t.id=? AND s.policy_revision=? AND s.policy='smart' AND s.archived IS NULL
  `).get(task, revision);
  const matched = (repo: string, project: string, now: number, source: string, event?: GithubCIEvent) =>
    (db.prepare(`SELECT b.id,b.task,b.repo,b.sha,b.expires,b.revision,b.status,b.workflow,b.run,b.attempt,b.historyHours
      FROM router_subscriptions b JOIN router_tasks t ON t.id=b.task JOIN router_sessions s ON s.id=t.session_id
      WHERE b.repo=? AND s.project_id=? AND b.expires>? AND b.status='active' AND ${live}
      AND (b.source_revision=? OR b.source_revision='')
      ${event ? "AND b.sha=?" : ""} ORDER BY ((b.workflow IS NOT NULL)+(b.run IS NOT NULL)+(b.attempt IS NOT NULL)) DESC,b.rowid LIMIT 24`)
      .all(repo, project, now, source, ...(event ? [event.sha] : [])) as Subscription[])
      .filter((sub) => !event || matches(sub, event));
  const candidatesOf = (rows: Candidate[]) => Object.fromEntries(rows.map(({ task, revision }) => [task, revision]));
  const packed = (row: StoredEvent) => JSON.parse(row.event) as GithubCIEvent;
  const revisionsOf = (row: StoredEvent) => JSON.parse(row.revisions) as Record<string, number>;
  const offered = (row: StoredEvent, subs: Subscription[]) => {
    const ids = new Set<string>(JSON.parse(row.offered));
    return subs.filter((sub) => ids.has(sub.id));
  };
  function assign(id: string, sub: Subscription) {
    db.prepare(`UPDATE router_global_operations SET status='cancelled',reason='精确订阅已优先认领。' WHERE status='approved'
      AND id IN (SELECT id FROM router_proactive_activity WHERE event_id=? AND trigger LIKE 'github:%')`).run(id);
    db.prepare(`UPDATE router_messages SET status='cancelled' WHERE status='ready'
      AND request_id IN (SELECT id FROM router_proactive_activity WHERE event_id=? AND trigger LIKE 'github:%')`).run(id);
    db.prepare(`UPDATE router_proactive_activity SET status='superseded',reason='精确订阅已优先认领。'
      WHERE event_id=? AND trigger LIKE 'github:%' AND status IN ('new','deciding','proposed','coordinated')`).run(id);
    db.prepare("UPDATE router_subscriptions SET status='consumed' WHERE id=? AND status='active'").run(sub.id);
    db.prepare(`UPDATE router_events SET task=?,subscription=?,action=?,status='waiting',allow_history=0,
      candidate_revisions=?,reason='订阅已命中，等待安全的交付时点。' WHERE id=?`)
      .run(sub.task, sub.id, randomUUID(), JSON.stringify(candidatesOf([sub])), id);
  }
  function create(task: string, repo: string, sha: string, expires: number, revision: number,
    selector: CISelector, source: string) {
    if (!own(task, revision)) throw new RouterError(409, "会话执行授权已变化。");
    const { workflow = null, run = null, attempt = null, historyHours = 0 } = selector;
    const now = Date.now();
    const existing = db.prepare(`SELECT id,repo,sha,expires,status,workflow,run,attempt,historyHours FROM router_subscriptions
      WHERE task=? AND repo=? AND sha=? AND status IN ('active','consumed','conflict') AND expires>? AND revision=?
        AND workflow IS ? AND run IS ? AND attempt IS ? AND (source_revision=? OR source_revision='')`)
      .get(task, repo, sha, now, revision, workflow, run, attempt, source);
    if (existing) return existing;
    const project = db.prepare("SELECT s.project_id FROM router_tasks t JOIN router_sessions s ON t.session_id=s.id WHERE t.id=?").get(task)!.project_id;
    const count = db.prepare("SELECT count(*) AS n FROM router_subscriptions WHERE repo=? AND status='active' AND expires>? AND (source_revision=? OR source_revision='')").get(repo, now, source)!;
    if (Number(count.n) >= 20) throw new RouterError(409, SUBSCRIPTION_LIMIT);
    const id = randomUUID();
    db.prepare(`INSERT INTO router_subscriptions(id,task,repo,sha,expires,revision,status,workflow,run,attempt,historyHours,source_revision)
      VALUES (?,?,?,?,?,?,'active',?,?,?,?,?)`).run(id, task, repo, sha, expires, revision, workflow, run, attempt, historyHours, source);
    if (historyHours) {
      const since = now - historyHours * 3_600_000;
      const historical = db.prepare(`SELECT id,proactive_claim FROM router_events WHERE repo=? AND project=? AND source_revision=? AND (allow_history=1 OR proactive_claim IS NOT NULL)
        AND received>=? AND task IS NULL AND action IS NULL AND model_called=0
        AND status IN ('ignored','unclassified')
        AND json_extract(event,'$.sha')=? AND json_extract(event,'$.occurred')>=?
        AND (? IS NULL OR json_extract(event,'$.workflow')=?) AND (? IS NULL OR json_extract(event,'$.run')=?)
        AND (? IS NULL OR json_extract(event,'$.attempt')=?)
        ORDER BY received,rowid LIMIT 1`).get(repo, project, source, since, sha, since, workflow, workflow, run, run, attempt, attempt);
      if (historical?.proactive_claim) {
        db.prepare("UPDATE router_subscriptions SET status='conflict',conflict_event=? WHERE id=?").run(historical.id, id);
        return { id, repo, sha, expires, status: "conflict" };
      }
      if (historical) {
        assign(String(historical.id), { id, task, repo, sha, expires, revision, status: "active" });
        update(String(historical.id), "waiting", "已补匹配早于订阅到达的事件。");
        db.prepare("UPDATE router_events SET path='fast' WHERE id=?").run(historical.id);
        return { id, repo, sha, expires, status: "consumed" };
      }
    }
    return { id, repo, sha, expires, status: "active" };
  }
  function revoke(task: string, id?: string) {
    if (!id) {
      db.prepare("UPDATE router_tasks SET events_after=? WHERE id=?").run(Date.now(), task);
      db.prepare("UPDATE router_subscription_proposals SET status='revoked',reason='任务停止或会话授权已变更。' WHERE task=? AND status='pending'").run(task);
    }
    db.prepare(`UPDATE router_subscriptions SET status='revoked' WHERE task=? AND (
      status='active' OR (status='consumed' AND EXISTS (SELECT 1 FROM router_events e
        LEFT JOIN router_task_actions a ON a.request_id=e.action WHERE e.subscription=router_subscriptions.id
        AND (e.status='waiting' AND a.request_id IS NULL OR a.status='queued'))))
      ${id ? "AND id=?" : ""}`).run(task, ...(id ? [id] : []));
    db.prepare(`UPDATE router_events SET status='discarded',reason='事件授权已撤销。'
      WHERE task=? AND status='waiting' ${id ? "AND subscription=?" : ""}`).run(task, ...(id ? [id] : []));
    db.prepare(`UPDATE router_task_actions SET status='discarded',message='事件订阅授权已撤销。'
      WHERE status='queued' AND request_id IN (SELECT action FROM router_events WHERE task=? ${id ? "AND subscription=?" : ""})`)
      .run(task, ...(id ? [id] : []));
  }
  const eligible = (row: StoredEvent) => !!row.task && own(row.task, revisionsOf(row)[row.task]) &&
    row.status !== "discarded" && Date.now() - row.received <= 86_400_000 && (row.association === 1 || (!!row.subscription &&
      !!db.prepare("SELECT 1 FROM router_subscriptions WHERE id=? AND status='consumed' AND expires>?")
        .get(row.subscription, Date.now())));
  return {
    get, packed, revisionsOf, own, update, skipModel, revoke, eligible,
    proposeSubscription(task: string, run: number, position: number, created: number, finished: number,
      request: SubscriptionRequest, revision: number, decision: ProposalDecision) {
      transaction(() => {
        const now = Date.now();
        if (!Number.isFinite(created) || !Number.isFinite(finished) || finished < created || finished > now + 60_000) return;
        const cutoff = db.prepare(`SELECT max(t.events_after,s.events_after) AS cutoff FROM router_tasks t
          JOIN router_sessions s ON s.id=t.session_id WHERE t.id=?`).get(task);
        if (!cutoff) return;
        const expires = finished + request.expires_in_hours * 3_600_000;
        const revoked = !own(task, revision) || created < Number(cutoff.cutoff);
        const status = revoked ? "revoked" : expires <= now ? "expired" : decision.status;
        const reason = revoked ? "任务已停止或会话授权已变更。" : expires <= now ? "提议的有效期已过。" :
          "reason" in decision ? decision.reason : null;
        const source = "source" in decision ? decision.source : "";
        const inserted = db.prepare(`INSERT OR IGNORE INTO router_subscription_proposals
          (task,run,position,request,revision,source_revision,expires,status,reason) VALUES (?,?,?,?,?,?,?,?,?)`)
          .run(task, run, position, JSON.stringify(request), revision, source, expires, status, reason);
        if (inserted.changes && status === "accepted") {
          try { create(task, request.repo, request.sha, expires, revision, proposalSelector(request), source); }
          catch (error) {
            if (!(error instanceof RouterError) || error.message !== SUBSCRIPTION_LIMIT) throw error;
            db.prepare("UPDATE router_subscription_proposals SET status='blocked',reason=? WHERE task=? AND run=? AND position=?")
              .run(SUBSCRIPTION_LIMIT, task, run, position);
          }
        }
      });
    },
    proposal(task: string, run: number, position: number) {
      const row = db.prepare("SELECT * FROM router_subscription_proposals WHERE task=? AND run=? AND position=?")
        .get(task, run, position) as Proposal | undefined;
      return row && { ...row, request: JSON.parse(row.request) as SubscriptionRequest };
    },
    confirmProposal(task: string, run: number, position: number, approve: boolean, source: string) {
      return transaction(() => {
        const row = db.prepare("SELECT * FROM router_subscription_proposals WHERE task=? AND run=? AND position=?")
          .get(task, run, position) as Proposal | undefined;
        if (!row || row.status !== "pending" || !own(task, row.revision) || row.expires <= Date.now() ||
            (approve && row.source_revision !== source)) throw new RouterError(409, "订阅提议已失效。");
        const request = JSON.parse(row.request) as SubscriptionRequest;
        if (approve) create(task, request.repo, request.sha, row.expires, row.revision, proposalSelector(request), source);
        db.prepare("UPDATE router_subscription_proposals SET status=? WHERE task=? AND run=? AND position=?")
          .run(approve ? "accepted" : "rejected", task, run, position);
      });
    },
    syncEnvironment(fingerprints: Map<string, string>) {
      return transaction(() => {
        const old = new Map((db.prepare("SELECT * FROM router_env_sources").all() as
          { repo: string; fingerprint: string; revision: string; changed: number }[]).map((row) => [row.repo, row]));
        const clear = db.prepare("DELETE FROM router_env_sources WHERE repo=?");
        const revokeSource = db.prepare("UPDATE router_subscriptions SET status='revoked' WHERE repo=? AND status='active'");
        const save = db.prepare("INSERT OR REPLACE INTO router_env_sources VALUES (?,?,?,?)");
        const generations = new Map<string, { revision: string; changed?: number }>();
        for (const repo of old.keys()) {
          if (fingerprints.has(repo)) continue;
          clear.run(repo);
          revokeSource.run(repo);
        }
        for (const [repo, fingerprint] of fingerprints) {
          const prior = old.get(repo);
          if (prior?.fingerprint === fingerprint) generations.set(repo, prior);
          else {
            if (prior) revokeSource.run(repo);
            const revision = randomUUID();
            const changed = Date.now();
            save.run(repo, fingerprint, revision, changed);
            generations.set(repo, { revision, changed });
          }
        }
        return generations;
      });
    },
    sourceSecrets() {
      return db.prepare("SELECT secret FROM router_event_sources").all().map(({ secret }) => String(secret));
    },
    sources() {
      return db.prepare("SELECT * FROM router_event_sources ORDER BY repo").all() as SavedEventSource[];
    },
    saveSource(source: Omit<SavedEventSource, "received" | "problem">, expected: string | null) {
      transaction(() => {
        const before = db.prepare("SELECT revision FROM router_event_sources WHERE repo=?").get(source.repo);
        if ((before?.revision ?? null) !== expected) throw new RouterError(409, "来源已变更，请刷新后重试。");
        db.prepare(`INSERT INTO router_event_sources(repo,project,secret,enabled,slow,auto,revision,changed)
          VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(repo) DO UPDATE SET project=excluded.project,secret=excluded.secret,
          enabled=excluded.enabled,slow=excluded.slow,auto=excluded.auto,revision=excluded.revision,
          changed=excluded.changed,received=NULL,problem=NULL`)
          .run(source.repo, source.project, source.secret, source.enabled, source.slow, source.auto, source.revision, source.changed);
        db.prepare("UPDATE router_subscriptions SET status='revoked' WHERE repo=? AND status IN ('active','consumed')").run(source.repo);
      });
    },
    noteSource(repo: string, problem: string | null) {
      db.prepare("UPDATE router_event_sources SET received=?,problem=? WHERE repo=?").run(Date.now(), problem, repo);
    },
    latestForSource(repo: string, revision: string) {
      return db.prepare("SELECT received,reason FROM router_events WHERE repo=? AND source_revision=? ORDER BY received DESC LIMIT 1").get(repo, revision);
    },
    stopWaiting(task: string) {
      transaction(() => revoke(task));
    },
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
    create(task: string, repo: string, sha: string, expires: number, revision: number, selector: CISelector = {}, source = "") {
      return transaction(() => create(task, repo, sha, expires, revision, selector, source));
    },
    remove(task: string, id: string) {
      transaction(() => revoke(task, id));
    },
    record(event: GithubCIEvent, project: string, slow: boolean, filtered?: string, source = "") {
      return transaction(() => {
        if (get(event.id)) return { duplicate: true };
        const now = Date.now();
        const exact = filtered ? [] : matched(event.repo, project, now, source, event);
        const distinct = new Map(exact.slice().reverse().map((sub) => [sub.task, sub]));
        const known = db.prepare(`SELECT 1 FROM router_subscriptions b
          JOIN router_tasks t ON t.id=b.task JOIN router_sessions s ON s.id=t.session_id
          WHERE b.repo=? AND b.sha=? AND s.project_id=? AND (b.source_revision=? OR b.source_revision='')
            AND (b.workflow IS NULL OR b.workflow=?) AND (b.run IS NULL OR b.run=?)
            AND (b.attempt IS NULL OR b.attempt=?) LIMIT 1`)
          .get(event.repo, event.sha, project, source, event.workflow ?? null, event.run, event.attempt);
        const sameSha = matched(event.repo, project, now, source).some((sub) => sub.sha === event.sha);
        const possible = slow && !exact.length && !filtered && !known && !sameSha ? matched(event.repo, project, now, source) : [];
        const path = exact.length ? "fast" : possible.length ? "slow" : "filter";
        const status = distinct.size > 1 ? "confirm" : exact.length ? "matching" : possible.length ? "unclassified" : "ignored";
        const reason = distinct.size > 1 ? "多个任务命中，请确认唯一目标。" : filtered ??
          (possible.length ? "等待语义分类。" : exact.length ? "已命中精确订阅。" :
            known ? "匹配的订阅已消费、撤销或过期。" : "没有有效的精确订阅。");
        db.prepare(`INSERT INTO router_events(id,repo,project,received,event,path,status,reason,candidate_revisions,candidate_subscriptions,allow_history,source_revision) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(event.id, event.repo, project, now, JSON.stringify(event), path, status, reason, JSON.stringify(candidatesOf(exact.length ? exact : possible)),
            JSON.stringify((exact.length ? exact : possible).map(({ id }) => id)), Number(!filtered && !known && !exact.length), source);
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
      return [...new Set(offered(row, matched(repo, project, Date.now(), row.sourceRevision)).filter(({ task, revision }) =>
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
          skipModel(id, "已达到模型调用限制或分类窗口已过期。");
          return false;
        }
        db.prepare("UPDATE router_events SET model_called=?,allow_history=0,status='model_unknown',reason='分类结果待核对，重启后不重放。' WHERE id=?").run(now, id);
        return true;
      });
    },
    markModelSent(id: string) { db.prepare("UPDATE router_events SET model_sent=1 WHERE id=? AND status='model_unknown'").run(id); },
    finishModel(id: string, status: "confirm" | "notified" | "ignored" | "model_error" | "discarded", reason: string) {
      db.prepare("UPDATE router_events SET status=?,reason=? WHERE id=? AND status='model_unknown'").run(status, reason, id);
    },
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
        const subs = matched(event.repo, row.project, Date.now(), row.sourceRevision, row.path === "fast" ? event : undefined);
        const sub = offered(row, subs).find((item) => item.task === task);
        if (!sub) throw new RouterError(409, "任务的事件订阅已失效。");
        if (row.path === "fast") assign(id, sub);
        else db.prepare(`UPDATE router_events SET task=?,action=?,association=1,status='waiting',
          reason='用户已授权此事件单独交付。' WHERE id=?`).run(task, randomUUID(), id);
      });
    },
    list(task: string, project: string) {
      const subscriptions = db.prepare(`SELECT id,repo,sha,expires,workflow,run,attempt,historyHours,
        CASE WHEN status='active' AND expires<=? THEN 'expired' ELSE status END AS status
        FROM router_subscriptions WHERE task=? ORDER BY rowid DESC LIMIT 30`).all(Date.now(), task) as TaskSubscription[];
      const records = db.prepare(`SELECT ${columns} FROM router_events WHERE project=? AND (id IN (SELECT conflict_event FROM router_subscriptions WHERE task=?)
          OR task=? OR (task IS NULL AND (path='filter' OR EXISTS
            (SELECT 1 FROM json_each(candidate_revisions) WHERE key=?))))
        ORDER BY (id IN (SELECT conflict_event FROM router_subscriptions WHERE task=?)) DESC,received DESC,rowid DESC LIMIT 20`)
        .all(project, task, task, task, task) as StoredEvent[];
      const events = records.map((row): RouterEventRecord => {
          const action = row.action ? db.prepare("SELECT status,message,run_id FROM router_task_actions WHERE request_id=?").get(row.action) : undefined;
          const claim = db.prepare(`SELECT op.origin_session AS session,t.id AS task,m.run_id AS run
            FROM router_events e JOIN router_global_operations op ON op.id=e.proactive_claim
            JOIN router_messages m ON m.request_id=op.id LEFT JOIN router_tasks t ON t.origin=m.request_id
            WHERE e.id=? AND EXISTS (SELECT 1 FROM router_subscriptions WHERE task=? AND conflict_event=e.id)`)
            .get(row.id, task) as { session: string; task: string | null; run: number | null } | undefined;
          if (claim) return { ...packed(row), path: row.path, modelCalled: false, status: "conflict",
            reason: "此事件已有主动执行认领，请核对原操作及结果。", runId: null, proactive: claim };
          return { ...packed(row), path: row.path, modelCalled: !!row.modelCalled,
            status: action ? String(action.status) : row.status === "confirm" && !own(task, revisionsOf(row)[task]) ? "discarded" : row.status,
            reason: action?.message ? String(action.message) : row.reason, runId: action ? action.run_id as number | null : null };
        });
      const proposals = (db.prepare(`SELECT run,position,request,expires,status,source_revision,reason FROM router_subscription_proposals
        WHERE task=? ORDER BY run DESC,position LIMIT 30`).all(task) as Pick<Proposal, "run" | "position" | "request" | "expires" | "status" | "source_revision" | "reason">[])
        .map(({ request, status, source_revision, ...row }) => {
          const expired = status === "pending" && row.expires <= Date.now();
          return { ...row, request: JSON.parse(request) as SubscriptionRequest, status: expired ? "expired" : status,
            reason: expired ? "提议的有效期已过。" : row.reason, sourceRevision: source_revision };
        });
      return { subscriptions, events, proposals };
    },
  };
}
