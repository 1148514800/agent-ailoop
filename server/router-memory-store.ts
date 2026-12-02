import { randomUUID } from "node:crypto";
import { lstatSync, openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { privateDirectory } from "../agent-autoloop/host/files.ts";
import type { RouterConversation, RouterTurn } from "../shared/router-memory.ts";
import { RouterError } from "./router.ts";

type Session = RouterConversation & { directoryIdentity: string | null };
export type StoredTurn = Omit<RouterTurn, "allowExecution"> & { sessionId: string; dispatchId: string; digest: string; allowExecution: number;
  lease: number; decision: string | null; hubIdentity: string | null };
const sessions = `id,title,project_id AS projectId,scope AS projectScope,identity AS directoryIdentity,created,updated,archived`;
const turns = `sequence,request_id AS requestId,session_id AS sessionId,dispatch_id AS dispatchId,digest,content,allow_execution AS allowExecution,
  answer,status,lease,decision,hub_identity AS hubIdentity,event_id AS eventId,run_id AS runId,created`;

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
  function transaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;");
    transaction(() => {
      const version = db.prepare("PRAGMA user_version").get()!.user_version;
      if (version === 1) return;
      if (version !== 0) throw new Error("Unsupported Router memory version");
      db.exec(`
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
        PRAGMA user_version=1;
      `);
    });
  } catch (error) {
    db.close();
    throw error;
  }

  const session = (id: string) => db.prepare("SELECT " + sessions + " FROM router_sessions WHERE id=?").get(id) as Session | undefined;
  const turn = (id: string) => db.prepare("SELECT " + turns + " FROM router_messages WHERE request_id=?").get(id) as StoredTurn | undefined;
  return {
    close: () => db.close(),
    session,
    turn,
    list(before: number, beforeId: string, search: string, archived: boolean) {
      return db.prepare(`SELECT ${sessions} FROM router_sessions
        WHERE (archived IS NOT NULL)=? AND (updated<? OR (updated=? AND id>?)) AND instr(lower(title),lower(?))>0
        ORDER BY updated DESC,id LIMIT 41`).all(Number(archived), before, before, beforeId, search) as Session[];
    },
    create(projectId: string | null, scope: string | null, identity: string | null) {
      const id = randomUUID();
      const now = Date.now();
      db.prepare("INSERT INTO router_sessions VALUES (?,?,?,?,?,?,?,NULL)").run(id, "新会话", projectId, scope, identity, now, now);
      return session(id)!;
    },
    rename(id: string, title: string) {
      db.prepare("UPDATE router_sessions SET title=? WHERE id=?").run(title, id);
    },
    archive(id: string, archived: boolean) {
      db.prepare("UPDATE router_sessions SET archived=? WHERE id=?").run(archived ? Date.now() : null, id);
    },
    page(id: string, before: number, limit: number) {
      return db.prepare("SELECT " + turns +
        " FROM router_messages WHERE session_id=? AND sequence<? ORDER BY sequence DESC LIMIT ?").all(id, before, limit) as StoredTurn[];
    },
    byRun(id: string, run: number, before: number) {
      return db.prepare("SELECT " + turns + ` FROM router_messages WHERE session_id=? AND run_id=? AND sequence<?
        ORDER BY sequence DESC LIMIT 1`).get(id, run, before) as StoredTurn | undefined;
    },
    linked(id: string, before: number) {
      return db.prepare("SELECT " + turns + ` FROM router_messages WHERE session_id=? AND sequence<?
        AND event_id IS NOT NULL ORDER BY sequence DESC LIMIT 30`).all(id, before) as StoredTurn[];
    },
    begin(id: string, request: string, digest: string, content: string, allow: boolean) {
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
    startDispatch(request: string) {
      return db.prepare("UPDATE router_messages SET status='checking' WHERE request_id=? AND status IN ('ready','blocked','cancelled')").run(request).changes === 1;
    },
    rejectDispatch(request: string, status: "blocked" | "cancelled", answer: string) {
      db.prepare(`UPDATE router_messages SET status=?,answer=? WHERE request_id=? AND status IN ('ready','checking','blocked','cancelled')`)
        .run(status, answer, request);
      return turn(request)!;
    },
    complete(request: string, event: number | null, run: number | null, answer: string | null) {
      db.prepare(`UPDATE router_messages SET status=?,event_id=?,run_id=?,answer=?
        WHERE request_id=? AND status IN ('ready','checking','unknown','blocked','cancelled')`).run(event === null ? "unknown" : "done", event, run, answer, request);
      return turn(request)!;
    },
  };
}
