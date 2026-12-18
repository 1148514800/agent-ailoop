import { immediateTransaction } from "./sqlite.ts";
import { watchdogSnapshot } from "./watchdog-snapshot.ts";
import type { InboxItem } from "../shared/router-proactive.ts";
import { proactiveReliabilitySchema, proactiveSchema, proactiveStore } from "./router-proactive-store.ts";
import { globalSchema, globalStore } from "./router-global-store.ts";
import { randomUUID } from "node:crypto";
import { lstatSync, openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { privateDirectory } from "../agent-autoloop/host/files.ts";
import type { RouterConversation, RouterTurn } from "../shared/router-memory.ts";
import type { ExecutionPolicy, RouterTaskAction, TaskActionKind, TaskActionStatus } from "../shared/router-controls.ts";
import { eventHardeningUpgrade, eventSchema, eventStore, eventUpgrade } from "./router-event-store.ts";
import { factSchema, factStore } from "./router-fact-store.ts";
import { RouterError } from "./router.ts";

export type MemorySession = RouterConversation & { directoryIdentity: string | null; policyRevision: number };
type Session = MemorySession;
export type StoredTask = { id: string; sessionId: string; origin: string };
export type StoredAction = RouterTaskAction & {
  hubKey: string; eventId: number | null; policyRevision: number; order: number; approved: number;
};
const taskColumns = "id, session_id AS sessionId, origin";
const actionColumns = `sequence AS "order",request_id AS requestId,task_id AS taskId,kind,instruction,status,message,
  run_id AS runId,hub_key AS hubKey,event_id AS eventId,policy_revision AS policyRevision,approved`;
export type StoredTurn = Omit<RouterTurn, "allowExecution" | "action"> & { sessionId: string; dispatchId: string; digest: string; allowExecution: number;
  lease: number; decision: string | null; hubIdentity: string | null };
const sessions = `id,title,project_id AS projectId,scope AS projectScope,identity AS directoryIdentity,created,updated,archived,policy,policy_revision AS policyRevision`;
const turns = `sequence,request_id AS requestId,session_id AS sessionId,dispatch_id AS dispatchId,digest,content,allow_execution AS allowExecution,
  answer,status,lease,decision,hub_identity AS hubIdentity,event_id AS eventId,run_id AS runId,created`;

// Presentation metadata only. Original Hub facts and operation receipts remain immutable.
const queryIndexes = `
  CREATE TABLE IF NOT EXISTS router_message_profiles (
    request TEXT PRIMARY KEY REFERENCES router_messages(request_id) ON DELETE CASCADE,
    profile TEXT NOT NULL, revision TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS router_message_targets (
    request TEXT PRIMARY KEY REFERENCES router_messages(request_id) ON DELETE CASCADE,
    project TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS router_sidebar (
    item TEXT PRIMARY KEY, title TEXT, deleted INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS router_project_policies (
    project_id TEXT PRIMARY KEY,
    visible INTEGER NOT NULL DEFAULT 1,
    allow_execution INTEGER NOT NULL DEFAULT 0,
    scope TEXT,
    identity TEXT,
    description TEXT NOT NULL DEFAULT '',
    updated INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS router_unified_sessions (
    session TEXT PRIMARY KEY REFERENCES router_global_sessions(session)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS router_accepted_run ON router_task_actions(run_id,task_id) WHERE status='accepted';
  CREATE INDEX IF NOT EXISTS router_watchdog_messages ON router_messages(status) WHERE status IN ('checking','unknown','blocked');
  CREATE INDEX IF NOT EXISTS router_watchdog_conflicts ON router_subscriptions(conflict_event) WHERE conflict_event IS NOT NULL;
  CREATE INDEX IF NOT EXISTS router_watchdog_issued ON router_proactive_activity(policy,issued) WHERE automatic=1;
`;
const reliabilitySchema = `
  ALTER TABLE router_task_refresh ADD COLUMN proposal_before INTEGER;
  INSERT OR IGNORE INTO router_task_refresh(task,version,due,priority,observed)
    SELECT task,lower(hex(randomblob(16))),0,1,0 FROM router_task_snapshot
    WHERE json_array_length(data,'$.approvals')>=8;
  ALTER TABLE router_global_operations ADD COLUMN check_after INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX router_global_operations_pending ON router_global_operations(status,check_after);
  CREATE TABLE router_global_memory (
    turn TEXT PRIMARY KEY REFERENCES router_messages(request_id), revision INTEGER NOT NULL,
    bindings TEXT NOT NULL, sources TEXT NOT NULL, generated INTEGER NOT NULL
  ) STRICT;
  CREATE VIEW router_active_proposal_sources AS
    SELECT repo,revision,project FROM router_event_sources s WHERE enabled=1 AND NOT EXISTS (SELECT 1 FROM router_env_sources e WHERE e.repo=s.repo)
    UNION ALL SELECT repo,revision,NULL FROM router_env_sources;
  CREATE TABLE router_work_constraints (
    session TEXT PRIMARY KEY REFERENCES router_sessions(id), content TEXT NOT NULL, updated INTEGER NOT NULL
  ) STRICT;
  PRAGMA user_version=7;
`;

export function openRouterMemory(home: string) {
  const directory = join(home, "router-memory");
  const existing = lstatSync(directory, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new Error("Invalid Router memory directory");
  privateDirectory(directory);
  const file = join(directory, "router-memory.sqlite");
  try { closeSync(openSync(file, "ax", 0o600)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = lstatSync(file);
  if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077))) throw new Error("Invalid Router memory database");
  const journal = lstatSync(file + "-journal", { throwIfNoEntry: false });
  if (journal && (!journal.isFile() || (process.platform !== "win32" && (journal.mode & 0o077)))) {
    throw new Error("Invalid Router memory journal");
  }
  const db = new DatabaseSync(file);
  const transaction = immediateTransaction(db);
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;");
    transaction(() => {
      const version = db.prepare("PRAGMA user_version").get()!.user_version;
      const upgrades = [eventSchema, eventUpgrade, eventHardeningUpgrade, factSchema + globalSchema,
        reliabilitySchema, proactiveSchema, proactiveReliabilitySchema];
      if (typeof version !== "number" || version < 0 || version > upgrades.length + 2) throw new Error("Unsupported Router memory version");
      if (version === 0) db.exec(`
        CREATE TABLE router_sessions (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, project_id TEXT, scope TEXT, identity TEXT,
          created INTEGER NOT NULL, updated INTEGER NOT NULL, archived INTEGER
        ) STRICT;
        CREATE INDEX router_sessions_recent ON router_sessions(archived, updated DESC, id);
        CREATE TABLE router_messages (
          sequence INTEGER PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, dispatch_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL REFERENCES router_sessions(id),
          digest TEXT NOT NULL, content TEXT NOT NULL, allow_execution INTEGER NOT NULL, answer TEXT,
          status TEXT NOT NULL, lease INTEGER NOT NULL, decision TEXT, hub_identity TEXT,
          event_id INTEGER, run_id INTEGER, created INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX router_messages_session ON router_messages(session_id, sequence DESC);
        CREATE INDEX router_messages_by_run ON router_messages(session_id,run_id) WHERE run_id IS NOT NULL;
        CREATE INDEX router_messages_linked ON router_messages(session_id, sequence DESC) WHERE event_id IS NOT NULL;
      `);
      if (version < 2) db.exec(`
        ALTER TABLE router_sessions ADD COLUMN policy TEXT NOT NULL DEFAULT 'chat' CHECK (policy IN ('chat','smart'));
        ALTER TABLE router_sessions ADD COLUMN policy_revision INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE router_tasks (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES router_sessions(id),
          origin TEXT NOT NULL UNIQUE REFERENCES router_messages(request_id),
          stopped INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE INDEX router_tasks_session ON router_tasks(session_id);
        CREATE TABLE router_task_actions (
          sequence INTEGER PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL REFERENCES router_tasks(id),
          kind TEXT NOT NULL, instruction TEXT NOT NULL, status TEXT NOT NULL, message TEXT NOT NULL DEFAULT '',
          hub_key TEXT NOT NULL UNIQUE, policy_revision INTEGER NOT NULL, approved INTEGER NOT NULL, checked INTEGER NOT NULL DEFAULT 0,
          event_id INTEGER, run_id INTEGER
        ) STRICT;
        CREATE INDEX router_task_actions_task ON router_task_actions(task_id,sequence);
        CREATE INDEX router_task_actions_pending ON router_task_actions(status,sequence);
        INSERT INTO router_tasks(id,session_id,origin)
          SELECT request_id,session_id,request_id FROM router_messages WHERE event_id IS NOT NULL;
      `);
      for (const upgrade of upgrades.slice(Math.max(0, version - 2))) db.exec(upgrade);
    });
    db.exec(queryIndexes);
  } catch (error) {
    db.close();
    throw error;
  }

  const events = eventStore(db, transaction);
  const facts = factStore(db, transaction);
  const global = globalStore(db, transaction, discardSession);
  const proactive = proactiveStore(db, transaction);
  proactive.recover();
  const session = (id: string) => db.prepare("SELECT " + sessions + " FROM router_sessions WHERE id=?").get(id) as Session | undefined;
  const turn = (id: string) => db.prepare("SELECT " + turns + " FROM router_messages WHERE request_id=?").get(id) as StoredTurn | undefined;
  const task = (id: string) => db.prepare("SELECT " + taskColumns + " FROM router_tasks WHERE id=?").get(id) as StoredTask | undefined;
  const action = (id: string) => db.prepare("SELECT " + actionColumns + " FROM router_task_actions WHERE request_id=?").get(id) as StoredAction | undefined;
  const inFlight = (id: string) => !!db.prepare(
    "SELECT 1 FROM router_task_actions WHERE task_id=? AND status IN ('posting','unknown')"
  ).get(id);
  const sessionCanAct = (id: string, revision: number) => {
    const owner = session(id);
    return !!owner && owner.archived === null && owner.policy === "smart" && owner.policyRevision === revision;
  };
  transaction(() => global.restrictOrigins());
  function discardSession(id: string) {
    global.revoke(id);
    if (global.scope(id)) global.restrictOrigins(id);
    const targets = db.prepare("SELECT id FROM router_tasks WHERE session_id=?").all(id);
    for (const target of targets) events.revoke(String(target.id));
    db.prepare(`UPDATE router_task_actions SET status='discarded',message='会话权限已变更。'
      WHERE status IN ('confirm','queued') AND task_id IN (SELECT id FROM router_tasks WHERE session_id=?)`).run(id);
  }
  const pendingStop = (id: string) => !!db.prepare(
    "SELECT 1 FROM router_task_actions WHERE task_id=? AND kind='cancel_task' AND status IN ('queued','posting','unknown')"
  ).get(id);
  function armStop(id: string, except: string) {
    if (inFlight(id)) throw new RouterError(409, "请先核对尚未确认的任务操作。");
    if (pendingStop(id)) throw new RouterError(409, "已有停止请求等待处理。");
    events.revoke(id);
    db.prepare(`UPDATE router_task_actions SET status='discarded',message='任务已请求停止。'
      WHERE task_id=? AND request_id<>? AND status IN ('queued','confirm')`).run(id, except);
  }
  return {
    supervision: () => watchdogSnapshot(db, proactive),
    close: () => db.close(),
    events, facts, global, proactive,
    session,
    turn,
    messageProfile(request: string) {
      const profile = db.prepare("SELECT profile AS executionProfile, revision AS executionRevision FROM router_message_profiles WHERE request=?")
        .get(request) as { executionProfile: string; executionRevision: string } | undefined;
      const target = db.prepare("SELECT project AS targetProject FROM router_message_targets WHERE request=?")
        .get(request) as { targetProject: string } | undefined;
      if (!profile && !target) return undefined;
      return {
        ...(profile && { executionProfile: profile.executionProfile, ...(profile.executionRevision && { executionRevision: profile.executionRevision }) }),
        ...target,
      };
    },
    task,
    action,
    pendingStop,
    inFlight,
    actions(id: string) {
      return db.prepare("SELECT " + actionColumns + " FROM router_task_actions WHERE task_id=? ORDER BY sequence DESC LIMIT 12").all(id) as StoredAction[];
    },
    proactiveSessions() {
      return (db.prepare(`SELECT s.id,s.title,g.scope FROM router_sessions s JOIN router_global_sessions g ON g.session=s.id
        WHERE s.archived IS NULL ORDER BY s.updated DESC LIMIT 50`).all() as { id: string; title: string; scope: string }[])
        .map(({ scope, ...row }) => ({ ...row, projects: JSON.parse(scope) as string[] }));
    },
    inbox(hub: string | null) {
      const taskHref = "'#router?conversation='||t.session_id||'&task='||m.request_id";
      const pending = db.prepare(`
        SELECT id,kind AS "group",title,href FROM (
          SELECT 'sub:'||p.task||':'||p.run||':'||p.position AS id,'confirm' AS kind,
            '订阅提议 · T'||m.sequence AS title,${taskHref} AS href,m.created AS at
          FROM router_subscription_proposals p JOIN router_tasks t ON t.id=p.task JOIN router_messages m ON t.origin=m.request_id
          JOIN router_sessions s ON s.id=t.session_id
          WHERE p.status='pending' AND p.expires>? AND s.archived IS NULL AND s.policy_revision=p.revision AND EXISTS
            (SELECT 1 FROM router_active_proposal_sources r WHERE r.repo=json_extract(p.request,'$.repo')
              AND r.revision=p.source_revision AND (r.project IS NULL OR r.project=s.project_id))
          UNION ALL
          SELECT 'global:'||g.id,CASE WHEN g.status='proposed' THEN 'confirm' WHEN g.status='blocked' THEN 'exception' ELSE 'unknown' END,
            '全局协调 · '||json_extract(g.data,'$.project'),'#router?conversation='||g.session,m.created
          FROM router_global_operations g JOIN router_messages m ON m.request_id=g.turn
          LEFT JOIN router_messages issued ON issued.request_id=g.id
          WHERE g.status IN ('proposed','blocked') OR issued.status IN ('unknown','checking')
          UNION ALL
          SELECT 'control:'||a.request_id,CASE a.status WHEN 'confirm' THEN 'confirm' WHEN 'blocked' THEN 'exception' ELSE 'unknown' END,
            '任务控制 · T'||m.sequence,${taskHref},m.created
          FROM router_task_actions a JOIN router_tasks t ON t.id=a.task_id JOIN router_messages m ON t.origin=m.request_id
          WHERE a.status IN ('confirm','blocked','unknown','posting')
          UNION ALL
          SELECT 'event:'||e.id||':'||t.id,'confirm','事件关联 · T'||m.sequence,${taskHref},e.received
          FROM router_events e JOIN json_each(e.candidate_revisions) c JOIN router_tasks t ON t.id=c.key
          JOIN router_messages m ON t.origin=m.request_id JOIN router_sessions s ON s.id=t.session_id
          WHERE e.status='confirm' AND s.archived IS NULL AND s.policy_revision=c.value AND EXISTS
            (SELECT 1 FROM router_active_proposal_sources r WHERE r.repo=e.repo AND r.revision=e.source_revision
              AND (r.project IS NULL OR r.project=s.project_id))
          UNION ALL
          SELECT 'snapshot:'||t.id,CASE p.status WHEN 'unknown' THEN 'unknown' ELSE 'exception' END,
            '任务状态 · T'||m.sequence,${taskHref},p.updated
          FROM router_task_snapshot p JOIN router_tasks t ON t.id=p.task JOIN router_messages m ON t.origin=m.request_id
          WHERE m.hub_identity=? AND p.status IN ('failed','review','unknown') AND NOT EXISTS
            (SELECT 1 FROM router_task_refresh q WHERE q.task=t.id)
        ) ORDER BY at DESC LIMIT 100`).all(Date.now(), hub) as InboxItem[];
      return [...pending, ...proactive.recent().flatMap((row): InboxItem[] => {
        const group = row.status === "proposed" ? "confirm" : row.status === "unknown" ? "unknown" :
          ["blocked", "failed", "review"].includes(row.status) ? "exception" :
          ["notified", "done"].includes(row.status) ? "notification" : undefined;
        return group ? [{ id: row.id, group, title: row.objective || row.reason, href: "#router?global=proactive" }] : [];
      })];
    },
    pending() {
      return db.prepare(`SELECT ${actionColumns} FROM router_task_actions AS a WHERE status IN ('queued','posting','unknown')
        AND checked<=? AND NOT EXISTS (SELECT 1 FROM router_task_actions AS older WHERE older.task_id=a.task_id AND
          older.sequence<a.sequence AND older.status IN ('confirm','queued','posting','unknown'))
        ORDER BY checked,sequence LIMIT 16`).all(Date.now()) as StoredAction[];
    },
    deferAction(request: string) {
      db.prepare(`UPDATE router_task_actions SET checked=?+min(60000,2000*(1<<retry_count)),retry_count=min(5,retry_count+1)
        WHERE request_id=? AND status IN ('queued','posting','unknown')`).run(Date.now(), request);
    },
    saveAction(id: string, request: string, kind: TaskActionKind, instruction: string, confirm: boolean, revision?: number) {
      return transaction(() => {
        const previous = action(request);
        if (previous) {
          if (previous.taskId !== id || previous.kind !== kind || previous.instruction !== instruction) {
            throw new RouterError(409, "该编号已用于另一项任务操作。");
          }
          return previous;
        }
        if (!events.permitAction(request, id)) throw new RouterError(409, "事件授权已失效。");
        const target = task(id);
        if (!target) throw new RouterError(404, "没有该任务。");
        const owner = session(target.sessionId)!;
        if (!sessionCanAct(owner.id, revision ?? owner.policyRevision)) throw new RouterError(403, "会话须启用智能执行。");
        const coordinated = global.get(request);
        if (coordinated && (coordinated.data.target !== id || !global.authorized(coordinated))) {
          throw new RouterError(403, "全局会话执行授权已变更。");
        }
        if (pendingStop(id)) throw new RouterError(409, "已有停止请求等待处理。");
        if (kind === "cancel_task" && !confirm) armStop(id, request);
        db.prepare(`INSERT INTO router_task_actions(request_id,task_id,kind,instruction,status,hub_key,policy_revision,approved)
          VALUES(?,?,?,?,?,?,?,?)`).run(request, id, kind, instruction, confirm ? "confirm" : "queued", randomUUID(), owner.policyRevision, Number(!confirm));
        return action(request)!;
      });
    },
    approveAction(request: string, accept: boolean) {
      return transaction(() => {
        const previous = action(request)!;
        if (previous.status !== "confirm") return previous;
        const target = task(previous.taskId)!;
        if (!sessionCanAct(target.sessionId, previous.policyRevision)) throw new RouterError(403, "会话须重新授权。");
        if (accept && previous.kind === "cancel_task") armStop(target.id, request);
        db.prepare("UPDATE router_task_actions SET status=?,approved=? WHERE request_id=?")
          .run(accept ? "queued" : "discarded", Number(accept), request);
        return action(request)!;
      });
    },
    pinAction(request: string, proof: string) {
      return db.prepare(`UPDATE router_task_actions SET preflight=?
        WHERE request_id=? AND status='queued' AND (preflight IS NULL OR preflight=?)`).run(proof, request, proof).changes === 1;
    },
    startAction(request: string) {
      return transaction(() => {
        const previous = action(request)!;
        const target = task(previous.taskId)!;
        const coordinated = global.get(request);
        if (previous.status === "queued" && (!events.permitAction(request, target.id) || (coordinated && !global.authorized(coordinated)))) {
          db.prepare("UPDATE router_task_actions SET status='discarded',message='事件授权已失效。' WHERE request_id=?").run(request);
          return false;
        }
        if (previous.status !== "queued" || !sessionCanAct(target.sessionId, previous.policyRevision) ||
            (previous.kind !== "cancel_task" && pendingStop(target.id)) || inFlight(target.id)) return false;
        if (db.prepare(`SELECT 1 FROM router_task_actions WHERE task_id=? AND sequence<? AND
          status IN ('queued','confirm','posting','unknown')`).get(target.id, previous.order)) return false;
        return db.prepare("UPDATE router_task_actions SET status='posting' WHERE request_id=?").run(request).changes === 1;
      });
    },
    finishAction(request: string, status: TaskActionStatus, message: string, event: number | null = null, run: number | null = null) {
      return transaction(() => {
        const previous = action(request)!;
        if (previous.status === "accepted" || previous.status === "discarded") return previous;
        db.prepare("UPDATE router_task_actions SET status=?,message=?,event_id=?,run_id=? WHERE request_id=?")
          .run(status, message, event, run, request);
        return action(request)!;
      });
    },
    removed(id: string) {
      return !!db.prepare("SELECT 1 FROM router_sidebar WHERE item=? AND deleted=1").get("chat:" + id);
    },
    hide(id: string, hidden: boolean) {
      db.prepare("INSERT INTO router_sidebar(item,deleted) VALUES(?,?) ON CONFLICT(item) DO UPDATE SET deleted=excluded.deleted")
        .run("hidden:" + id, Number(hidden));
    },
    hasTasks(id: string) {
      return !!db.prepare("SELECT 1 FROM router_messages WHERE session_id=? AND event_id IS NOT NULL LIMIT 1").get(id);
    },
    sidebarTask(dispatch: string) {
      if (db.prepare("SELECT 1 FROM router_messages WHERE dispatch_id=?").get(dispatch)) return { hidden: true };
      const row = db.prepare("SELECT title, deleted FROM router_sidebar WHERE item=?").get("task:" + dispatch);
      return row?.deleted ? { hidden: true } : row?.title ? { title: String(row.title) } : undefined;
    },
    editSidebarTask(dispatch: string, title: string | null) {
      if (db.prepare("SELECT 1 FROM router_messages WHERE dispatch_id=?").get(dispatch))
        throw new RouterError(409, "请直接编辑该任务所属的会话。");
      const result = db.prepare(`INSERT INTO router_sidebar(item,title,deleted) VALUES(?,?,?)
        ON CONFLICT(item) DO UPDATE SET title=excluded.title,deleted=excluded.deleted WHERE deleted=0`)
        .run("task:" + dispatch, title, Number(title === null));
      if (!result.changes) throw new RouterError(409, "该记录已删除。");
    },
    list(before: number, beforeId: string, search: string, archived: boolean) {
      const run = Number(/^(?:run\s*)?#?([1-9]\d*)$/i.exec(search.trim())?.[1]);
      // Keep archived IS NULL visible to SQLite so the default feed uses router_sessions_recent
      // in display order and stops at the page boundary, even with a deep cursor.
      const hidden = "EXISTS (SELECT 1 FROM router_sidebar WHERE item='hidden:'||router_sessions.id AND deleted=1)";
      const visibility = archived ? "(archived IS NOT NULL OR " + hidden + ")" : "archived IS NULL AND NOT " + hidden;
      const match = search ? `AND (instr(lower(title),lower(?))>0 OR (? > 0 AND EXISTS (
          SELECT 1 FROM router_messages WHERE session_id=router_sessions.id AND run_id=?
        )))` : "";
      return db.prepare(`SELECT ${sessions} FROM router_sessions
        WHERE ${visibility}
        AND NOT EXISTS (SELECT 1 FROM router_sidebar WHERE item='chat:'||router_sessions.id AND deleted=1)
        AND updated<=? AND (updated<? OR id>?) ${match}
        ORDER BY updated DESC,id LIMIT 41`).all(before, before, beforeId, ...(search ? [search, run || 0, run || 0] : [])) as unknown as Session[];
    },
    create(projectId: string | null, scope: string | null, identity: string | null, projects?: string[]) {
      const id = randomUUID();
      const now = Date.now();
      return transaction(() => {
        db.prepare("INSERT INTO router_sessions(id,title,project_id,scope,identity,created,updated,archived) VALUES (?,?,?,?,?,?,?,NULL)")
          .run(id, "新会话", projectId, scope, identity, now, now);
        if (projects) global.create(id, projects);
        return session(id)!;
      });
    },
    createUnified(bindings: import("./router-global-store.ts").Grant[]) {
      const id = randomUUID();
      const now = Date.now();
      return transaction(() => {
        db.prepare("INSERT INTO router_sessions(id,title,project_id,scope,identity,created,updated,archived) VALUES (?,?,NULL,NULL,NULL,?,?,NULL)")
          .run(id, "新会话", now, now);
        global.createUnified(id, bindings);
        return session(id)!;
      });
    },
    rename(id: string, title: string) {
      db.prepare("UPDATE router_sessions SET title=? WHERE id=?").run(title, id);
    },
    // Approved operations persist after dispatch. Inspect their receipts and the sessions
    // created by the coordinator, without treating independent target sessions as children.
    removalTasks(id: string) {
      const scope = "SELECT ? UNION SELECT origin_session FROM router_global_operations WHERE session=? AND origin_session IS NOT NULL";
      if (db.prepare(`SELECT 1 FROM router_messages WHERE session_id IN (${scope})
          AND status IN ('thinking','checking','unknown','ready') LIMIT 1`).get(id, id)) {
        throw new RouterError(409, "请先核对尚未完成的消息，或使用「隐藏会话」。");
      }
      if (db.prepare(`SELECT 1 FROM router_global_operations o WHERE o.session=? AND (
          o.status='proposed' OR (o.status='approved'
            AND NOT EXISTS (SELECT 1 FROM router_messages m WHERE m.request_id=o.id AND m.status IN ('done','blocked','cancelled','error'))
            AND NOT EXISTS (SELECT 1 FROM router_task_actions a WHERE a.request_id=o.id AND a.status IN ('accepted','blocked','discarded'))))
          LIMIT 1`).get(id)) {
        throw new RouterError(409, "还有待确认或待核对的协调操作，请先处理或使用「隐藏会话」。");
      }
      const tasks = db.prepare(`SELECT t.id, t.session_id AS sessionId, t.origin,
        (SELECT max(sequence) FROM router_task_actions WHERE task_id=t.id) AS lastAction,
        EXISTS (SELECT 1 FROM router_task_actions WHERE task_id=t.id AND status IN ('confirm','queued','posting','unknown'))
        OR EXISTS (SELECT 1 FROM router_subscriptions WHERE task=t.id AND status='active' AND expires>?)
        OR EXISTS (SELECT 1 FROM router_subscription_proposals WHERE task=t.id AND status='pending')
        OR EXISTS (SELECT 1 FROM router_events WHERE task=t.id AND status='waiting') AS pending
        FROM router_tasks t WHERE t.session_id IN (${scope}) ORDER BY t.id`).all(Date.now(), id, id) as unknown as
          (StoredTask & { lastAction: number | null; pending: number })[];
      if (tasks.some(t => t.pending)) throw new RouterError(409, "还有任务操作或事件订阅待处理，请先处理或使用「隐藏会话」。");
      return tasks;
    },
    archive(id: string, archived: boolean, remove = false, verified?: string) {
      transaction(() => {
        if (remove) {
          const tasks = this.removalTasks(id);
          if (!archived || ((tasks.length || verified) && JSON.stringify(tasks) !== verified))
            throw new RouterError(409, "关联任务尚未核对或已变化，请重试或使用「隐藏会话」。");
          db.prepare("INSERT INTO router_sidebar(item,deleted) VALUES(?,1) ON CONFLICT(item) DO UPDATE SET deleted=1").run("chat:" + id);
        }
        db.prepare("UPDATE router_sessions SET archived=?,policy_revision=policy_revision+1 WHERE id=?").run(archived ? Date.now() : null, id);
        if (archived) discardSession(id);
        else {
          this.hide(id, false);
          db.prepare("UPDATE router_sidebar SET deleted=0 WHERE item=?").run("chat:" + id);
        }
      });
    },
    setPolicy(id: string, policy: ExecutionPolicy) {
      transaction(() => {
        if (policy === "smart" && !global.originPermitted(id)) throw new RouterError(403, "原全局会话未授权此项目。");
        if (policy === "smart" && session(id)?.archived !== null) throw new RouterError(409, "请先恢复会话。");
        db.prepare("UPDATE router_sessions SET policy=?,policy_revision=policy_revision+1,events_after=? WHERE id=? AND policy<>?").run(policy, Date.now(), id, policy);
        if (policy === "chat") discardSession(id);
      });
    },
    page(id: string, before: number, limit: number) {
      return db.prepare("SELECT " + turns +
        " FROM router_messages WHERE session_id=? AND sequence<? ORDER BY sequence DESC LIMIT ?").all(id, before, limit) as unknown as StoredTurn[];
    },
    byRef(id: string, sequence: number, before = Number.MAX_SAFE_INTEGER) {
      return db.prepare("SELECT " + turns + ` FROM router_messages WHERE session_id=? AND sequence=? AND sequence<? AND event_id IS NOT NULL`)
        .get(id, sequence, before) as StoredTurn | undefined;
    },
    byRun(id: string, run: number, before: number) {
      // Both branches must apply the same session and cursor bounds, even if a Run ID was reused.
      const scoped = `SELECT ${turns} FROM router_messages WHERE session_id=$id AND sequence<$before`;
      return db.prepare(`${scoped} AND run_id=$run
        UNION ALL ${scoped} AND sequence IN (
          SELECT m.sequence FROM router_task_actions a JOIN router_messages m ON m.request_id=a.task_id
          WHERE a.run_id=$run AND a.status='accepted')
        ORDER BY sequence DESC LIMIT 1`).get({ $id: id, $before: before, $run: run }) as StoredTurn | undefined;
    },
    linked(id: string, before: number) {
      return db.prepare("SELECT " + turns + ` FROM router_messages WHERE session_id=? AND sequence<?
        AND event_id IS NOT NULL ORDER BY sequence DESC LIMIT 30`).all(id, before) as unknown as StoredTurn[];
    },
    begin(id: string, request: string, digest: string, content: string, allow: boolean, selection?: { profile: string; revision: string }, targetProject?: string) {
      return transaction(() => {
        const current = session(id);
        if (!current || current.archived !== null) throw new RouterError(409, "该会话已归档或不存在。");
        const previous = turn(request);
        if (previous && (previous.sessionId !== id || previous.digest !== digest)) throw new RouterError(409, "请求编号已用于其他消息。");
        const now = Date.now();
        db.prepare(`UPDATE router_messages SET status='error', lease=0, answer='上次模型请求中断，可核对后重试。'
          WHERE session_id=? AND status='thinking' AND lease<=?`).run(id, now);
        const saved = previous && turn(request)!;
        if (saved && saved.status !== "error") return { entry: saved, claimed: false };
        const busy = db.prepare("SELECT 1 FROM router_messages WHERE session_id=? AND status='thinking'").get(id);
        if (busy) throw new RouterError(409, "本会话正在处理上一条消息，请稍后发送。");
        // Only the last unclassified message may be retried; older turns cannot be moved out of order.
        if (saved && db.prepare("SELECT 1 FROM router_messages WHERE session_id=? AND sequence>?").get(id, saved.sequence)) {
          return { entry: saved, claimed: false };
        }
        const lease = now + 120_000;
        if (saved) db.prepare("UPDATE router_messages SET status='thinking',answer=NULL,lease=? WHERE request_id=?").run(lease, request);
        else db.prepare(`INSERT INTO router_messages(session_id,request_id,dispatch_id,digest,content,allow_execution,status,lease,created)
          VALUES (?,?,?,?,?,?,'thinking',?,?)`).run(id, request, randomUUID(), digest, content, Number(allow), lease, now);
        if (!saved && selection) db.prepare("INSERT INTO router_message_profiles VALUES (?,?,?)").run(request, selection.profile, selection.revision);
        if (!saved && targetProject) db.prepare("INSERT INTO router_message_targets VALUES (?,?)").run(request, targetProject);
        const title = content.replace(/\s+/gu, " ").trim();
        db.prepare("UPDATE router_sessions SET title=CASE WHEN title='新会话' THEN ? ELSE title END,updated=? WHERE id=?")
          .run([...title].slice(0, 42).join(""), now, id);
        return { entry: turn(request)!, claimed: true };
      });
    },
    decide(request: string, lease: number, status: "ready" | "done" | "error", answer: string | null, decision: string | null, identity: string | null) {
      db.prepare(`UPDATE router_messages SET status=?,answer=?,decision=?,hub_identity=?,lease=0
        WHERE request_id=? AND status='thinking' AND lease=?`).run(status, answer, decision, identity, request, lease);
      return turn(request)!;
    },
    startDispatch(request: string, revision?: number) {
      return transaction(() => {
        const current = turn(request);
        if (!current || !["ready", "blocked", "cancelled"].includes(current.status) ||
            (revision !== undefined && !sessionCanAct(current.sessionId, revision))) return false;
        if (!proactive.claim(request)) {
          db.prepare(`UPDATE router_global_operations SET status='cancelled',reason='事件执行权或主动授权已变化。'
            WHERE id=? AND status='approved'`).run(request);
          db.prepare(`UPDATE router_messages SET status='cancelled' WHERE request_id=? AND status='ready'`).run(request);
          return false;
        }
        db.prepare("UPDATE router_messages SET status='checking' WHERE request_id=?").run(request);
        return true;
      });
    },
    rejectDispatch(request: string, status: "blocked" | "cancelled", answer: string) {
      db.prepare(`UPDATE router_messages SET status=?,answer=? WHERE request_id=? AND status IN ('ready','checking','blocked','cancelled')`)
        .run(status, answer, request);
      return turn(request)!;
    },
    complete(request: string, event: number | null, run: number | null, answer: string | null) {
      return transaction(() => {
        db.prepare(`UPDATE router_messages SET status=?,event_id=?,run_id=?,answer=?
          WHERE request_id=? AND status IN ('ready','checking','unknown','blocked','cancelled')`).run(event === null ? "unknown" : "done", event, run, answer, request);
        const saved = turn(request)!;
        if (saved.eventId !== null && db.prepare("INSERT OR IGNORE INTO router_tasks(id,session_id,origin) VALUES(?,?,?)")
          .run(request, saved.sessionId, request).changes) facts.dirty(request);
        return saved;
      });
    },
  };
}
