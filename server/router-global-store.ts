import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { GlobalOperationInput, GlobalScope } from "../shared/router-global.ts";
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
export type OperationData = {
  input: GlobalOperationInput; project: string; objective: string; plan: string;
  profile?: string; planProof?: string; target?: string; targetRef?: string; targetSession?: string; targetRevision?: number;
};
type OperationRow = { id: string; session: string; turn: string; revision: number; status: string; reason: string;
  data: string; origin_session: string | null };
export type StoredOperation = Omit<OperationRow, "data"> & { data: OperationData };

type IndexRow = {
  id: string; sequence: number; project: string; session: string; title: string; objective: string;
  run: number | null; identity: string; updated: number; snapshot: string | null; dirty: number;
  related: number | null; waiting: number; proposals: number;
};

export function globalStore(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
  const entry = (id: string) => db.prepare("SELECT scope,grants FROM router_global_sessions WHERE session=?").get(id);
  const scope = (id: string): GlobalScope | undefined => {
    const row = entry(id);
    if (row) return { projects: JSON.parse(String(row.scope)), execution: (JSON.parse(String(row.grants)) as Grant[]).map(({ id }) => id) };
  };
  const grant = (id: string, project: string) => (JSON.parse(String(entry(id)?.grants ?? "[]")) as Grant[]).find((item) => item.id === project);
  const unpack = (row: OperationRow): StoredOperation => ({ ...row, data: JSON.parse(row.data) });
  const get = (id: string) => {
    const row = db.prepare("SELECT * FROM router_global_operations WHERE id=?").get(id) as OperationRow | undefined;
    return row && unpack(row);
  };
  const operations = (turn: string) => (db.prepare("SELECT * FROM router_global_operations WHERE turn=? ORDER BY position").all(turn) as OperationRow[]).map(unpack);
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
  const select = `SELECT t.id,m.sequence,s.project_id AS project,s.id AS session,s.title,m.content AS objective,m.run_id AS run,
    m.hub_identity AS identity,coalesce(p.updated,m.created) AS updated,p.data AS snapshot,
    (q.task IS NOT NULL) AS dirty,
    (SELECT original.sequence FROM router_related_tasks link JOIN router_messages original ON original.request_id=link.task
      WHERE link.request=t.id) AS related,
    (SELECT count(*) FROM router_subscriptions sub WHERE sub.task=t.id AND sub.status='active' AND sub.expires>?) AS waiting,
    (SELECT count(*) FROM router_subscription_proposals proposal WHERE proposal.task=t.id AND proposal.status='pending' AND proposal.expires>?) AS proposals
    FROM router_tasks t JOIN router_messages m ON m.request_id=t.origin JOIN router_sessions s ON s.id=t.session_id
    LEFT JOIN router_task_snapshot p ON p.task=t.id LEFT JOIN router_task_refresh q ON q.task=t.id`;
  return {
    scope, grant, get, operations, authorized, revoke,
    create(id: string, projects: string[]) {
      db.prepare("INSERT INTO router_global_sessions VALUES(?,?,'[]')").run(id, JSON.stringify(projects));
      db.prepare("UPDATE router_sessions SET title='全局会话' WHERE id=?").run(id);
    },
    configure(id: string, projects: string[], grants: Grant[], smart: boolean, expected: number) {
      return transaction(() => {
        const changed = db.prepare(`UPDATE router_sessions SET policy=?,policy_revision=policy_revision+1
          WHERE id=? AND archived IS NULL AND policy_revision=?`).run(smart ? "smart" : "chat", id, expected);
        if (!changed.changes) return false;
        revoke(id);
        db.prepare("UPDATE router_global_sessions SET scope=?,grants=? WHERE session=?")
          .run(JSON.stringify(projects), JSON.stringify(grants), id);
        return true;
      });
    },
    propose(session: string, turn: string, lease: number, revision: number, items: OperationData[]) {
      transaction(() => {
        const changed = db.prepare(`UPDATE router_messages SET status='done',lease=0,answer='请核对各项操作，再确认派发。'
          WHERE request_id=? AND status='thinking' AND lease=? AND EXISTS (SELECT 1 FROM router_sessions
          WHERE id=? AND policy='smart' AND archived IS NULL AND policy_revision=?)`).run(turn, lease, session, revision);
        if (!changed.changes) return;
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
        db.prepare("UPDATE router_global_operations SET origin_session=? WHERE id=?").run(id, op.id);
        return id;
      });
    },
    rows(input: { projects?: string[]; project?: string; search?: string; state?: string; before: number; limit: number;
      identity?: string | null; updatedBefore?: number; refs?: number[]; runs?: number[]; autoRecall?: boolean }) {
      const { projects, project, search = "", state = "", before, limit, refs = [], runs = [], autoRecall } = input;
      const now = Date.now();
      return db.prepare(`${select}
        WHERE s.project_id IS NOT NULL AND (? IS NULL OR s.project_id=?)
        AND (? IS NULL OR s.project_id IN (SELECT value FROM json_each(?)))
        AND (coalesce(p.updated,m.created)<? OR (coalesce(p.updated,m.created)=? AND m.sequence<?))
        AND (?=0 OR s.archived IS NULL OR m.sequence IN (SELECT value FROM json_each(?)) OR m.run_id IN (SELECT value FROM json_each(?)))
        AND (?='' OR instr(lower(m.content),lower(?))>0 OR instr(lower(s.title),lower(?))>0 OR instr(lower(s.project_id),lower(?))>0
          OR 't'||m.sequence=lower(?) OR instr(lower(coalesce(json_extract(p.data,'$.summary'),'')),lower(?))>0)
        AND (?='' OR (?='event' AND EXISTS(SELECT 1 FROM router_subscriptions sub WHERE sub.task=t.id AND sub.status='active' AND sub.expires>?))
          OR (?='unverified' AND (? IS NULL OR m.hub_identity<>? OR p.task IS NULL OR q.task IS NOT NULL OR p.status='unknown'))
          OR (m.hub_identity=? AND q.task IS NULL AND ((?='active' AND p.status IN ('claimed','queued','stopping','retry','continuing'))
          OR (?='attention' AND (p.status IN ('approval','review') OR EXISTS(SELECT 1 FROM router_subscription_proposals pp
             WHERE pp.task=t.id AND pp.status='pending' AND pp.expires>?))) OR p.status=?)))
        ORDER BY updated DESC,m.sequence DESC LIMIT ?`).all(now, now, project ?? null, project ?? null,
        projects ? JSON.stringify(projects) : null, JSON.stringify(projects ?? []), input.updatedBefore ?? Number.MAX_SAFE_INTEGER,
        input.updatedBefore ?? Number.MAX_SAFE_INTEGER, before, Number(!!autoRecall), JSON.stringify(refs), JSON.stringify(runs),
        search, search, search, search, search, search, state, state, now, state, input.identity ?? null, input.identity ?? null,
        input.identity ?? null, state, state, now, state, limit) as IndexRow[];
    },
    explicit(sequence: number, projects: string[]) {
      const now = Date.now();
      return db.prepare(`${select} WHERE m.sequence=? AND s.project_id IN (SELECT value FROM json_each(?))`)
        .get(now, now, sequence, JSON.stringify(projects)) as IndexRow | undefined;
    },
    run(run: number, projects: string[], identity: string | null) {
      const now = Date.now();
      return identity ? db.prepare(`${select} WHERE m.hub_identity=? AND s.project_id IN (SELECT value FROM json_each(?))
        AND (m.run_id=? OR json_extract(p.data,'$.stage')=? OR EXISTS
          (SELECT 1 FROM router_task_actions a WHERE a.task_id=t.id AND a.run_id=? AND a.status='accepted')) LIMIT 2`)
        .all(now, now, identity, JSON.stringify(projects), run, run, run) as IndexRow[] : [];
    },
    recall(projects: string[], exclude: string, search: string, binding?: { scope: string; identity: string }) {
      return db.prepare(`SELECT s.project_id AS project,s.id AS session,m.sequence,m.content,m.answer,m.created
        FROM router_sessions s JOIN router_messages m ON m.session_id=s.id
        WHERE s.archived IS NULL AND s.id<>? AND m.status='done' AND s.project_id IN (SELECT value FROM json_each(?))
        AND (? IS NULL OR (s.scope=? AND s.identity=?))
        AND (instr(lower(m.content),lower(?))>0 OR instr(lower(s.project_id),lower(?))>0)
        ORDER BY m.sequence DESC LIMIT 4`).all(exclude, JSON.stringify(projects), binding?.scope ?? null,
          binding?.scope ?? null, binding?.identity ?? null, search, search) as
        (Pick<StoredTurn, "sequence" | "content" | "answer" | "created"> & { project: string; session: string })[];
    },
  };
}

export const parseSnapshot = (value: string | null) => value ? JSON.parse(value) as TaskSnapshot : null;
