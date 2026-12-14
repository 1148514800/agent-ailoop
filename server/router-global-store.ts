import { RouterError } from "./router.ts";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { GlobalOperationInput, GlobalScope, MemorySource } from "../shared/router-global.ts";
import type { TaskSnapshot } from "./router-fact-store.ts";
import type { StoredTurn } from "./router-memory-store.ts";

export const globalSchema = `
  CREATE TABLE router_global_sessions (
    session TEXT PRIMARY KEY REFERENCES router_sessions(id), scope TEXT NOT NULL, grants TEXT NOT NULL
  ) STRICT;
  CREATE TABLE router_global_operations (
    id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES router_global_sessions(session),
    turn TEXT NOT NULL REFERENCES router_messages(request_id), revision INTEGER NOT NULL, position INTEGER NOT NULL,
    status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', data TEXT NOT NULL, origin_session TEXT REFERENCES router_sessions(id),
    UNIQUE(turn,position)
  ) STRICT;
  CREATE INDEX router_global_operations_session ON router_global_operations(session,status);
`;

export type Grant = { id: string; scope: string; identity: string };
export type StoredProjectPolicy = {
  projectId: string; visible: number; allowExecution: number;
  scope: string | null; identity: string | null; description: string; updated: number;
};
export function computeUnifiedScope(bindings: readonly Grant[], policies: ReadonlyMap<string, StoredProjectPolicy>) {
  const projects: string[] = [];
  const grants: Grant[] = [];
  for (const binding of bindings) {
    const policy = policies.get(binding.id);
    if (policy && policy.visible === 0) continue;
    projects.push(binding.id);
    if (policy?.allowExecution === 1 && policy.scope === binding.scope && policy.identity === binding.identity) {
      grants.push(binding);
    }
  }
  return { projects, grants };
}
export type OperationData = {
  related?: string; input: GlobalOperationInput; project: string; objective: string; plan: string;
  autoTier?: "fast" | "strong"; profile?: string; planProof?: string; configuration?: string; hubIdentity?: string; target?: string; targetRef?: string; targetSession?: string; targetRevision?: number;
};
type OperationRow = { id: string; session: string; turn: string; revision: number; status: string; reason: string;
  data: string; origin_session: string | null };
export type StoredOperation = Omit<OperationRow, "data"> & { data: OperationData };

export type IndexRow = {
  archived: number | null;
  id: string; sequence: number; project: string; session: string; title: string; objective: string;
  run: number | null; identity: string; updated: number; snapshot: string | null; dirty: number;
  related: number | null; waiting: number; proposals: number; scope: string; directoryIdentity: string; created: number;
};

type RegistryQuery = { projects?: string[]; project?: string; search?: string; state?: string;
  identity?: string | null; bindings?: Grant[]; history?: boolean; autoRecall?: boolean; finishedSince?: number; finishedBefore?: number };
const currentStates = "'claimed','queued','stopping','retry','continuing'";

export function globalStore(db: DatabaseSync, transaction: <T>(work: () => T) => T, discardSession: (id: string) => void) {
  function projectPolicies() {
    return db.prepare(`SELECT project_id AS projectId,visible,allow_execution AS allowExecution,scope,identity,description,updated
        FROM router_project_policies ORDER BY project_id`).all() as StoredProjectPolicy[];
  }
  function currentScope(bindings: Grant[]) {
    return computeUnifiedScope(bindings, new Map(projectPolicies().map(item => [item.projectId, item])));
  }
  const entry = (id: string) => db.prepare("SELECT scope,grants FROM router_global_sessions WHERE session=?").get(id);
  const isUnified = (id: string) => !!db.prepare("SELECT 1 FROM router_unified_sessions WHERE session=?").get(id);
  const scope = (id: string): GlobalScope | undefined => {
    const row = entry(id);
    if (row) return {
      projects: JSON.parse(String(row.scope)),
      execution: (JSON.parse(String(row.grants)) as Grant[]).map(({ id }) => id),
      ...(isUnified(id) && { unified: true }),
    };
  };
  const grant = (id: string, project: string) => (JSON.parse(String(entry(id)?.grants ?? "[]")) as Grant[]).find((item) => item.id === project);
  const unpack = (row: OperationRow): StoredOperation => ({ ...row, data: JSON.parse(row.data) });
  const get = (id: string) => {
    const row = db.prepare("SELECT * FROM router_global_operations WHERE id=?").get(id) as OperationRow | undefined;
    return row && unpack(row);
  };
  const operations = (turn: string) => (db.prepare("SELECT * FROM router_global_operations WHERE turn=? ORDER BY position").all(turn) as OperationRow[]).map(unpack);
  // Only synthetic execution sessions inherit their coordinator's permissions.
  // A control operation targeting an independent project never owns that session.
  const originJoin = `FROM router_global_operations op JOIN router_sessions child ON child.id=op.origin_session
    JOIN router_sessions parent ON parent.id=op.session JOIN router_global_sessions g ON g.session=parent.id`;
  const originAllowed = `parent.archived IS NULL AND parent.policy='smart' AND EXISTS (
    SELECT 1 FROM json_each(g.grants) b WHERE json_extract(b.value,'$.id')=child.project_id
      AND json_extract(b.value,'$.scope')=child.scope AND json_extract(b.value,'$.identity')=child.identity)
    AND (NOT EXISTS (SELECT 1 FROM router_unified_sessions WHERE session=parent.id)
      OR EXISTS (SELECT 1 FROM router_project_policies p WHERE p.project_id=child.project_id
        AND p.visible=1 AND p.allow_execution=1 AND p.scope=child.scope AND p.identity=child.identity))`;
  function originPermitted(id: string) {
    return !db.prepare(`SELECT 1 ${originJoin} WHERE child.id=? AND NOT (${originAllowed})`).get(id);
  }
  function restrictOrigins(parent?: string) {
    const lost = db.prepare(`SELECT child.id ${originJoin} WHERE child.policy='smart'
      AND (? IS NULL OR parent.id=?) AND NOT (${originAllowed})`).all(parent ?? null, parent ?? null);
    for (const row of lost) {
      db.prepare("UPDATE router_sessions SET policy='chat',policy_revision=policy_revision+1,events_after=? WHERE id=?")
        .run(Date.now(), row.id);
      discardSession(String(row.id));
    }
  }
  function authorized(op: StoredOperation) {
    const row = db.prepare("SELECT archived,policy,policy_revision FROM router_sessions WHERE id=?").get(op.session);
    const binding = grant(op.session, op.data.project);
    return op.status === "approved" && row?.archived === null && row.policy === "smart" && row.policy_revision === op.revision && binding &&
      (!op.data.target || !!db.prepare(`SELECT 1 FROM router_tasks t JOIN router_sessions s ON s.id=t.session_id
        WHERE t.id=? AND s.id=? AND s.policy='smart' AND s.archived IS NULL AND s.policy_revision=?
        AND s.project_id=? AND s.scope=? AND s.identity=?`).get(op.data.target, op.data.targetSession!, op.data.targetRevision!,
        binding.id, binding.scope, binding.identity)) ? binding : undefined;
  }
  function revoke(id: string) {
    db.prepare(`UPDATE router_global_operations SET status='cancelled',reason='全局会话执行授权已撤回。'
      WHERE session=? AND status IN ('proposed','approved')
      AND NOT EXISTS (SELECT 1 FROM router_task_actions a WHERE a.request_id=router_global_operations.id AND a.status IN ('posting','unknown','accepted','blocked','discarded'))
      AND NOT EXISTS (SELECT 1 FROM router_messages m WHERE m.request_id=router_global_operations.id AND m.status IN ('checking','unknown','done','blocked','cancelled'))`).run(id);
    db.prepare(`UPDATE router_task_actions SET status='discarded',message='全局会话执行授权已撤回。'
      WHERE status IN ('confirm','queued') AND request_id IN (SELECT id FROM router_global_operations WHERE session=?)`).run(id);
    db.prepare(`UPDATE router_messages SET status='cancelled',answer='全局会话执行授权已撤回。'
      WHERE status='ready' AND request_id IN (SELECT id FROM router_global_operations WHERE session=?)`).run(id);
  }
  const select = `SELECT s.archived,s.scope,s.identity AS directoryIdentity,m.created,t.id,m.sequence,s.project_id AS project,s.id AS session,s.title,m.content AS objective,m.run_id AS run,
    m.hub_identity AS identity,coalesce(p.updated,m.created) AS updated,p.data AS snapshot,
    (q.task IS NOT NULL) AS dirty, p.status AS projectionStatus,
    (s.policy='smart' AND s.archived IS NULL) AS permitted,
    (SELECT original.sequence FROM router_related_tasks link JOIN router_messages original ON original.request_id=link.task
      WHERE link.request=t.id) AS related,
    (SELECT count(*) FROM router_subscriptions sub WHERE sub.task=t.id AND sub.status='active' AND sub.expires>? AND sub.revision=s.policy_revision AND s.policy='smart' AND s.archived IS NULL
      AND EXISTS (SELECT 1 FROM router_active_proposal_sources src WHERE src.repo=sub.repo
        AND (src.revision=sub.source_revision OR sub.source_revision='') AND (src.project IS NULL OR src.project=s.project_id))) AS waiting,
    (SELECT count(*) FROM router_subscription_proposals proposal WHERE proposal.task=t.id AND proposal.status='pending' AND proposal.expires>?
      AND proposal.revision=s.policy_revision AND s.policy='smart' AND s.archived IS NULL
      AND EXISTS (SELECT 1 FROM router_active_proposal_sources src
        WHERE src.repo=json_extract(proposal.request,'$.repo') AND src.revision=proposal.source_revision AND (src.project IS NULL OR src.project=s.project_id))) AS proposals
    FROM router_tasks t JOIN router_messages m ON m.request_id=t.origin JOIN router_sessions s ON s.id=t.session_id
    LEFT JOIN router_task_snapshot p ON p.task=t.id LEFT JOIN router_task_refresh q ON q.task=t.id`;
  function registry(input: RegistryQuery) {
    const { projects, project, search = "", bindings, autoRecall, history, identity, state = "", finishedSince, finishedBefore } = input;
    const now = Date.now();
    const sql = `
      WITH indexed AS (${select}
        WHERE s.project_id IS NOT NULL AND (? IS NULL OR s.project_id=?)
        AND (? IS NULL OR s.project_id IN (SELECT value FROM json_each(?)))
        AND (? IS NULL OR ?=EXISTS(SELECT 1 FROM json_each(?) b
          WHERE s.project_id=json_extract(b.value,'$.id') AND s.scope=json_extract(b.value,'$.scope')
            AND s.identity=json_extract(b.value,'$.identity')))
        AND (?=0 OR s.archived IS NULL)
        AND (?='' OR instr(lower(m.content),lower(?))>0 OR instr(lower(s.title),lower(?))>0 OR instr(lower(s.project_id),lower(?))>0
          OR 't'||m.sequence=lower(?) OR instr(lower(coalesce(json_extract(p.data,'$.summary'),'')),lower(?))>0)),
      classified AS (SELECT *,
        CASE WHEN identity=? AND dirty=0 AND projectionStatus<>'unknown'
          THEN projectionStatus ELSE 'unverified' END AS current,
        json_extract(snapshot,'$.finished') AS finished
        FROM indexed),
      matching AS (SELECT *,CASE WHEN current<>'unverified' THEN coalesce(json_extract(snapshot,'$.approvalCount'),json_array_length(snapshot,'$.approvals'),0) ELSE 0 END AS approvals
        FROM classified
        WHERE (? IS NULL OR (current='done' AND finished>=? AND finished<?))
        AND (?='' OR current=? OR (?='active' AND current IN (${currentStates}))
          OR (?='attention' AND (current IN ('approval','review') OR proposals>0)) OR (?='event' AND waiting>0) OR (?='running' AND current IN ('claimed','stopping'))))
    `;
    const args = [now, now, project ?? null, project ?? null, projects ? JSON.stringify(projects) : null, JSON.stringify(projects ?? []),
      bindings ? JSON.stringify(bindings) : null, Number(!history), JSON.stringify(bindings ?? []), Number(!!autoRecall),
      search, search, search, search, search, search, identity ?? null, finishedSince ?? null, finishedSince ?? null,
      finishedBefore ?? Number.MAX_SAFE_INTEGER, state, state, state, state, state, state];
    return { sql, args };
  }
  const matchBinding = `(? IS NULL OR EXISTS (SELECT 1 FROM json_each(?) b
    WHERE s.project_id=json_extract(b.value,'$.id') AND s.scope=json_extract(b.value,'$.scope')
    AND s.identity=json_extract(b.value,'$.identity')))`;
  const scopeMatches = (id: string, revision: number) => !!db.prepare(
    "SELECT 1 FROM router_sessions WHERE id=? AND archived IS NULL AND policy_revision=?"
  ).get(id, revision);
  return {
    scope, grant, get, operations, authorized, revoke, scopeMatches, restrictOrigins, originPermitted,
    pending(now = Date.now()) {
      return db.prepare(`SELECT op.id FROM router_global_operations op
        LEFT JOIN router_messages m ON m.request_id=op.id
        WHERE op.status='approved' AND op.check_after<=?
          AND (m.request_id IS NULL OR m.status IN ('ready','checking','unknown'))
          AND NOT EXISTS (SELECT 1 FROM router_task_actions a WHERE a.request_id=op.id)
        ORDER BY op.check_after,op.rowid LIMIT 8`).all(now).map(({ id }) => String(id));
    },
    defer(id: string, reason?: string) {
      db.prepare("UPDATE router_global_operations SET check_after=?+min(60000,2000*(1<<retry_count)),retry_count=min(5,retry_count+1),reason=coalesce(?,reason) WHERE id=? AND status='approved'")
        .run(Date.now(), reason ?? null, id);
    },
    remember(id: string, revision: number, bindings: string, sources: readonly MemorySource[]) {
      db.prepare("INSERT OR REPLACE INTO router_global_memory VALUES(?,?,?,?,?)").run(id, revision, bindings, JSON.stringify(sources), Date.now());
    },
    sources(id: string) {
      const row = db.prepare("SELECT sources FROM router_global_memory WHERE turn=?").get(id);
      return row ? JSON.parse(String(row.sources)) as MemorySource[] : [];
    },
    conversation(id: string, before: number, revision: number, bindings: string) {
      return db.prepare(`SELECT m.request_id AS requestId,m.sequence,m.created,m.content,m.answer,g.sources
        FROM router_global_memory g JOIN router_messages m ON m.request_id=g.turn
        WHERE m.session_id=? AND m.sequence<? AND m.status='done' AND g.revision=? AND g.bindings=?
        AND NOT EXISTS (SELECT 1 FROM json_each(g.sources) src
          JOIN router_sessions s ON s.id=json_extract(src.value,'$.session') WHERE s.archived IS NOT NULL)
        ORDER BY m.sequence DESC LIMIT 6`).all(id, before, revision, bindings) as
        { requestId: string; sequence: number; created: number; content: string; answer: string; sources: string }[];
    },
    saveConstraint(id: string, text: string) {
      if (!text) db.prepare("DELETE FROM router_work_constraints WHERE session=?").run(id);
      else db.prepare("INSERT OR REPLACE INTO router_work_constraints VALUES(?,?,?)").run(id, text, Date.now());
    },
    constraints(bindings: Grant[]) {
      return db.prepare(`SELECT c.content,c.updated AS created,s.id AS session,s.project_id AS project
        FROM router_work_constraints c JOIN router_sessions s ON s.id=c.session
        JOIN json_each(?) AS b ON json_extract(b.value,'$.id')=s.project_id AND
          json_extract(b.value,'$.scope')=s.scope AND json_extract(b.value,'$.identity')=s.identity
        WHERE s.archived IS NULL ORDER BY c.updated DESC LIMIT 4`).all(JSON.stringify(bindings)) as
        { content: string; created: number; session: string; project: string }[];
    },
    isUnified,
    projectPolicies,
    projectPolicy(projectId: string) {
      return db.prepare(`SELECT project_id AS projectId,visible,allow_execution AS allowExecution,scope,identity,description,updated
        FROM router_project_policies WHERE project_id=?`).get(projectId) as StoredProjectPolicy | undefined;
    },
    saveProjectPolicies(entries: (StoredProjectPolicy & { expected: number })[], bindings: readonly Grant[]) {
      return transaction(() => {
        const upsert = db.prepare(`INSERT INTO router_project_policies(project_id,visible,allow_execution,scope,identity,description,updated)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET
          visible=excluded.visible,allow_execution=excluded.allow_execution,scope=excluded.scope,
          identity=excluded.identity,description=excluded.description,updated=excluded.updated`);
        for (const item of entries) {
          const saved = db.prepare("SELECT updated FROM router_project_policies WHERE project_id=?").get(item.projectId);
          if ((saved?.updated ?? 0) !== item.expected) throw new RouterError(409, "项目授权已变更，请刷新后重新确认。");
          upsert.run(item.projectId, item.visible, item.allowExecution, item.scope, item.identity, item.description, item.updated);
        }
        const map = new Map((db.prepare(`SELECT project_id AS projectId,visible,allow_execution AS allowExecution,scope,identity,description,updated
          FROM router_project_policies`).all() as StoredProjectPolicy[]).map((item) => [item.projectId, item]));
        const next = computeUnifiedScope(bindings, map);
        const nextScope = JSON.stringify(next.projects);
        const nextGrants = JSON.stringify(next.grants);
        const activeUnified = db.prepare(`SELECT s.id,s.policy,s.policy_revision AS revision,g.scope,g.grants
          FROM router_unified_sessions u JOIN router_sessions s ON s.id=u.session JOIN router_global_sessions g ON g.session=u.session
          WHERE s.archived IS NULL`).all() as { id: string; policy: string; revision: number; scope: string; grants: string }[];
        for (const row of activeUnified) {
          const wantPolicy = next.grants.length > 0 ? "smart" : "chat";
          if (row.scope === nextScope && row.grants === nextGrants && row.policy === wantPolicy) continue;
          db.prepare("UPDATE router_sessions SET policy=?,policy_revision=policy_revision+1 WHERE id=? AND archived IS NULL AND policy_revision=?")
            .run(wantPolicy, row.id, row.revision);
          revoke(row.id);
          db.prepare("UPDATE router_global_sessions SET scope=?,grants=? WHERE session=?").run(nextScope, nextGrants, row.id);
        }
        restrictOrigins();
        return map;
      });
    },
    create(id: string, projects: string[]) {
      db.prepare("INSERT INTO router_global_sessions VALUES(?,?,'[]')").run(id, JSON.stringify(projects));
      db.prepare("UPDATE router_sessions SET title='全局会话' WHERE id=?").run(id);
    },
    createUnified(id: string, bindings: Grant[]) {
      const { projects, grants } = currentScope(bindings);
      db.prepare("INSERT INTO router_global_sessions VALUES(?,?,?)").run(id, JSON.stringify(projects), JSON.stringify(grants));
      db.prepare("INSERT INTO router_unified_sessions VALUES(?)").run(id);
      if (grants.length > 0) db.prepare("UPDATE router_sessions SET policy='smart' WHERE id=?").run(id);
    },
    syncUnified(id: string, bindings: Grant[]) {
      return transaction(() => {
        if (!isUnified(id)) return false;
        const { projects, grants } = currentScope(bindings);
        const row = db.prepare(`SELECT s.policy,s.policy_revision AS revision,g.scope,g.grants
          FROM router_sessions s JOIN router_global_sessions g ON g.session=s.id
          WHERE s.id=? AND s.archived IS NULL`).get(id) as { policy: string; revision: number; scope: string; grants: string } | undefined;
        if (!row) return false;
        const nextScope = JSON.stringify(projects);
        const nextGrants = JSON.stringify(grants);
        const wantPolicy = grants.length > 0 ? "smart" : "chat";
        if (row.scope === nextScope && row.grants === nextGrants && row.policy === wantPolicy) return false;
        db.prepare("UPDATE router_sessions SET policy=?,policy_revision=policy_revision+1 WHERE id=? AND archived IS NULL AND policy_revision=?")
          .run(wantPolicy, id, row.revision);
        revoke(id);
        db.prepare("UPDATE router_global_sessions SET scope=?,grants=? WHERE session=?").run(nextScope, nextGrants, id);
        restrictOrigins(id);
        return true;
      });
    },
    configure(id: string, projects: string[], grants: Grant[], smart: boolean, expected: number) {
      return transaction(() => {
        if (isUnified(id)) throw new RouterError(409, "请使用统一项目授权。");
        const changed = db.prepare(`UPDATE router_sessions SET policy=?,policy_revision=policy_revision+1
          WHERE id=? AND archived IS NULL AND policy_revision=?`).run(smart ? "smart" : "chat", id, expected);
        if (!changed.changes) return false;
        revoke(id);
        db.prepare("UPDATE router_global_sessions SET scope=?,grants=? WHERE session=?")
          .run(JSON.stringify(projects), JSON.stringify(grants), id);
        restrictOrigins(id);
        return true;
      });
    },
    propose(session: string, turn: string, lease: number, revision: number, items: OperationData[]) {
      transaction(() => {
        const changed = db.prepare(`UPDATE router_messages SET status='done',lease=0,answer='请核对各项操作，再确认派发。'
          WHERE request_id=? AND status='thinking' AND lease=? AND EXISTS (SELECT 1 FROM router_sessions
          WHERE id=? AND policy='smart' AND archived IS NULL AND policy_revision=?)`).run(turn, lease, session, revision);
        if (!changed.changes) return;
        if (items.length === 1 && items[0].related) {
          db.prepare("INSERT INTO router_related_tasks VALUES(?,?,?)").run(turn, items[0].related, "auto");
        }
        const insert = db.prepare("INSERT INTO router_global_operations(id,session,turn,revision,position,status,data) VALUES(?,?,?,?,?,'proposed',?)");
        items.forEach((data, position) => insert.run(randomUUID(), session, turn, revision, position, JSON.stringify(data)));
      });
    },
    confirm(session: string, turn: string, selected: string[]) {
      transaction(() => {
        for (const op of operations(turn)) {
          if (op.session !== session || op.status !== "proposed") continue;
          const approve = selected.includes(op.id) && authorized({ ...op, status: "approved" });
          db.prepare("UPDATE router_global_operations SET status=?,reason=? WHERE id=?")
            .run(approve ? "approved" : "cancelled", approve ? "" : "未选择此操作或授权已变更。", op.id);
        }
      });
    },
    block(id: string, reason: string) {
      db.prepare("UPDATE router_global_operations SET status='blocked',reason=? WHERE id=? AND status='approved'").run(reason, id);
    },
    newOrigin(op: StoredOperation, binding: Grant, prepared: string, hubIdentity: string) {
      return transaction(() => {
        const current = get(op.id)!;
        if (current.origin_session) return current.origin_session;
        if (!authorized(current)) return null;
        const id = randomUUID();
        const now = Date.now();
        db.prepare(`INSERT INTO router_sessions(id,title,project_id,scope,identity,created,updated,policy)
          VALUES(?,?,?,?,?,?,?,'smart')`).run(id, [...op.data.objective].slice(0, 42).join(""), binding.id, binding.scope, binding.identity, now, now);
        db.prepare(`INSERT INTO router_messages(request_id,dispatch_id,session_id,digest,content,allow_execution,status,lease,decision,hub_identity,created)
          VALUES(?,?,?,?,?,1,'ready',0,?,?,?)`).run(op.id, randomUUID(), id, op.id, op.data.objective, prepared, hubIdentity, now);
        if (current.data.related) {
          db.prepare("INSERT INTO router_related_tasks VALUES(?,?,?)").run(op.id, current.data.related, current.data.profile ?? "auto");
        }
        db.prepare("UPDATE router_global_operations SET origin_session=? WHERE id=?").run(id, op.id);
        return id;
      });
    },
    rows(input: RegistryQuery & { before: number; limit: number; updatedBefore?: number }) {
      const { sql, args } = registry(input);
      const updated = input.updatedBefore ?? Number.MAX_SAFE_INTEGER;
      return db.prepare(sql + `SELECT page.*, permitted AND NOT EXISTS (
          SELECT 1 FROM router_task_actions a WHERE a.task_id=page.id
            AND (a.status IN ('posting','unknown') OR (a.kind='cancel_task' AND a.status='queued'))
        ) AS canAct FROM (
          SELECT * FROM matching WHERE updated<? OR (updated=? AND sequence<?)
          ORDER BY updated DESC,sequence DESC LIMIT ?
        ) page ORDER BY updated DESC,sequence DESC`).all(...args, updated, updated, input.before, input.limit) as (IndexRow & { canAct: number })[];
    },
    ranked(input: RegistryQuery, terms: string[], named: string[], dates?: [number, number], relatedOnly = false) {
      const { sql, args } = registry(input);
      return db.prepare(sql + `, ranked AS (
        SELECT *,coalesce((SELECT sum(
          (CASE WHEN instr(lower(objective),value)>0 THEN 4 ELSE 0 END)
          +(CASE WHEN instr(lower(coalesce(json_extract(snapshot,'$.summary'),'')),value)>0 THEN 3 ELSE 0 END)
          +(CASE WHEN ?=0 AND instr(lower(title),value)>0 THEN 2 ELSE 0 END)
          +(CASE WHEN ?=0 AND instr(lower(project),value)>0 THEN 1 ELSE 0 END)
          ) FROM json_each(?)),0) AS matches,
          (project IN (SELECT value FROM json_each(?))) AS named
        FROM matching WHERE (? IS NULL OR updated>=? AND updated<? OR created>=? AND created<?))
        SELECT * FROM ranked WHERE matches>0 OR named OR current IN (${currentStates})
        ORDER BY (matches+named*8) DESC,(current IN (${currentStates})) DESC,updated DESC,sequence DESC LIMIT 16`)
        .all(...args, Number(relatedOnly), Number(relatedOnly), JSON.stringify(terms), JSON.stringify(named), dates?.[0] ?? null, dates?.[0] ?? null, dates?.[1] ?? null,
          dates?.[0] ?? null, dates?.[1] ?? null) as IndexRow[];
    },
    stats(input: RegistryQuery) {
      const { sql, args } = registry(input);
      return db.prepare(sql + `SELECT count(*) AS total,count(DISTINCT project) AS projects,
        count(*) FILTER(WHERE current IN ('claimed','stopping')) AS running,
        count(DISTINCT project) FILTER(WHERE current IN ('claimed','stopping')) AS runningProjects,
        count(*) FILTER(WHERE current IN ('queued','retry','continuing')) AS queued,
        count(*) FILTER(WHERE current='approval') AS approval,
        count(*) FILTER(WHERE waiting>0) AS event,
        count(*) FILTER(WHERE current='review') AS review,
        count(*) FILTER(WHERE current='done') AS completed,
        count(*) FILTER(WHERE current='unverified') AS unverified,
        coalesce(sum(approvals),0)+coalesce(sum(proposals),0) AS confirmationItems
        FROM matching`).get(...args) as Omit<import("../shared/router-global.ts").GlobalTaskStats, "visibleProjects">;
    },
    explicit(sequence: number, projects: string[], bindings?: Grant[]) {
      const now = Date.now();
      return db.prepare(`${select} WHERE m.sequence=? AND s.project_id IN (SELECT value FROM json_each(?)) AND ${matchBinding}`)
        .get(now, now, sequence, JSON.stringify(projects), bindings ? JSON.stringify(bindings) : null, JSON.stringify(bindings ?? [])) as IndexRow | undefined;
    },
    run(run: number, projects: string[], identity: string | null, bindings?: Grant[]) {
      const now = Date.now();
      return identity ? db.prepare(`${select} WHERE m.hub_identity=? AND s.project_id IN (SELECT value FROM json_each(?))
        AND ${matchBinding} AND (m.run_id=? OR json_extract(p.data,'$.stage')=? OR EXISTS
          (SELECT 1 FROM router_task_actions a WHERE a.task_id=t.id AND a.run_id=? AND a.status='accepted')) LIMIT 2`)
        .all(now, now, identity, JSON.stringify(projects), bindings ? JSON.stringify(bindings) : null, JSON.stringify(bindings ?? []), run, run, run) as IndexRow[] : [];
    },
    recall(projects: string[], exclude: string, terms: string[], bindings?: Grant[], dates?: [number, number]) {
      return db.prepare(`WITH hits AS (
        SELECT s.project_id AS project,s.id AS session,m.sequence,m.content,m.created,
          (SELECT count(*) FROM json_each(?) WHERE instr(lower(m.content),value)>0 OR instr(lower(s.title),value)>0) AS matches
        FROM router_sessions s JOIN router_messages m ON m.session_id=s.id
        WHERE s.archived IS NULL AND s.id<>? AND m.status='done' AND s.project_id IN (SELECT value FROM json_each(?))
        AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(?) b WHERE s.project_id=json_extract(b.value,'$.id')
          AND s.scope=json_extract(b.value,'$.scope') AND s.identity=json_extract(b.value,'$.identity')))
        AND (? IS NULL OR m.created>=? AND m.created<?)
        AND NOT EXISTS (SELECT 1 FROM router_tasks t WHERE t.origin=m.request_id))
        SELECT * FROM hits WHERE matches>0 ORDER BY matches DESC,sequence DESC LIMIT 4`)
        .all(JSON.stringify(terms), exclude, JSON.stringify(projects), bindings ? JSON.stringify(bindings) : null,
          JSON.stringify(bindings ?? []), dates?.[0] ?? null, dates?.[0] ?? null, dates?.[1] ?? null) as
        (Pick<StoredTurn, "sequence" | "content" | "created"> & { project: string; session: string })[];
    },
  };
}

export const parseSnapshot = (value: string | null) => value ? JSON.parse(value) as TaskSnapshot : null;
