import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ProactiveActivity, ProactiveInput, ProactivePolicy, ProactiveSignal } from "../shared/router-proactive.ts";
import type { GithubCIEvent } from "../shared/router-events.ts";
import type { MemorySource } from "../shared/router-global.ts";
import type { Grant, OperationData } from "./router-global-store.ts";

type Tx = <T>(work: () => T) => T;
type Pin = Grant & { configuration?: string; name?: string; access?: string; source: string; hub: string; planProof: string; sessionRevision: number };
export type Policy = ProactivePolicy & { pin: Pin; since: number };
type Activity = Omit<ProactiveActivity, "signal" | "sources"> & { revision: number; generation: number; payload: string; event_id: string | null };
type PolicyRow = Omit<Policy, keyof ProactiveInput | "pin"> & { config: string; binding: string };
type Settings = { enabled: number; parallel: number; generation: number; since: number };
const minute = 60_000;

export const proactiveSchema = `
  ALTER TABLE router_global_operations ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE router_proactive_settings (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER NOT NULL, parallel INTEGER NOT NULL,
    generation INTEGER NOT NULL, since INTEGER NOT NULL
  ) STRICT;
  INSERT INTO router_proactive_settings VALUES(1,0,2,0,0);
  CREATE TABLE router_proactive_policy (
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, status TEXT NOT NULL, config TEXT NOT NULL,
    binding TEXT NOT NULL, since INTEGER NOT NULL, next INTEGER
  ) STRICT;
  CREATE TABLE router_proactive_activity (
    id TEXT PRIMARY KEY, policy TEXT NOT NULL REFERENCES router_proactive_policy(id), revision INTEGER NOT NULL,
    generation INTEGER NOT NULL, trigger TEXT NOT NULL UNIQUE, signal TEXT NOT NULL, created INTEGER NOT NULL,
    status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', objective TEXT NOT NULL DEFAULT '',
    payload TEXT NOT NULL, day TEXT NOT NULL, model INTEGER NOT NULL DEFAULT 0, automatic INTEGER NOT NULL DEFAULT 0,
    issued INTEGER NOT NULL DEFAULT 0, turn TEXT REFERENCES router_messages(request_id)
  ) STRICT;
  CREATE INDEX router_proactive_recent ON router_proactive_activity(created DESC);
  CREATE INDEX router_proactive_budget ON router_proactive_activity(policy,day,model,automatic);
  CREATE INDEX router_proactive_state ON router_proactive_activity(status,created);
  PRAGMA user_version=8;
`;

export const proactiveReliabilitySchema = `
  ALTER TABLE router_events ADD COLUMN proactive_claim TEXT REFERENCES router_proactive_activity(id);
  ALTER TABLE router_subscriptions ADD COLUMN conflict_event TEXT REFERENCES router_events(id);
  ALTER TABLE router_proactive_activity ADD COLUMN event_id TEXT REFERENCES router_events(id);
  ALTER TABLE router_proactive_activity ADD COLUMN sources TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE router_proactive_activity ADD COLUMN model_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE router_task_actions ADD COLUMN preflight TEXT;
  ALTER TABLE router_task_actions ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX router_proactive_event ON router_proactive_activity(event_id);
  CREATE INDEX router_proactive_pending_policy ON router_proactive_activity(status,policy,created);
  UPDATE router_proactive_activity
    SET event_id=(SELECT id FROM router_events WHERE id=substr(trigger,8))
    WHERE signal='ci_failure' AND trigger LIKE 'github:%';
  UPDATE router_proactive_activity AS a SET trigger='notice:'||policy||':'||event_id
    WHERE event_id IS NOT NULL AND EXISTS (SELECT 1 FROM router_proactive_policy p
      WHERE p.id=a.policy AND p.revision=a.revision AND json_extract(p.config,'$.mode')='notify');
  UPDATE router_proactive_activity SET model_at=created WHERE model>0;
  UPDATE router_events AS e
    SET proactive_claim=(SELECT a.id FROM router_proactive_activity a JOIN router_messages m ON m.request_id=a.id
      WHERE a.event_id=e.id AND (m.status IN ('checking','unknown','done') OR
        (m.status='blocked' AND a.status='coordinated')))
    WHERE e.reason='已交由主动工作策略处理。';
  UPDATE router_events SET allow_history=1 WHERE reason='已交由主动工作策略处理。' AND proactive_claim IS NULL
    AND path='filter' AND status='ignored' AND task IS NULL AND action IS NULL AND model_called=0;
  PRAGMA user_version=9;
`;

export function clockDay(now: number, timezone: string) {
  const parts = new Intl.DateTimeFormat("en", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  return ["year", "month", "day"].map((type) => parts.find((part) => part.type === type)!.value).join("-");
}

export function proactiveStore(db: DatabaseSync, tx: Tx) {
  const settings = () => db.prepare("SELECT enabled,parallel,generation,since FROM router_proactive_settings").get() as Settings;
  const decode = ({ config, binding, ...row }: PolicyRow): Policy => ({ ...row, ...JSON.parse(config), pin: JSON.parse(binding) });
  const policy = (id: string) => {
    const row = db.prepare("SELECT * FROM router_proactive_policy WHERE id=?").get(id) as PolicyRow | undefined;
    return row && decode(row);
  };
  const policies = () => (db.prepare("SELECT * FROM router_proactive_policy ORDER BY status='revoked',since DESC,id LIMIT 100").all() as PolicyRow[]).map(decode);
  const activity = (id: string) => db.prepare("SELECT * FROM router_proactive_activity WHERE id=?").get(id) as Activity | undefined;
  const live = (item: Activity, now: number) => {
    const master = settings();
    const selected = policy(item.policy);
    return master.enabled && item.generation === master.generation && selected?.status === "active" &&
      selected.revision === item.revision && selected.expires > now ? selected : undefined;
  };
  const change = (id: string, from: string, status: string, reason: string, objective = "") =>
    db.prepare("UPDATE router_proactive_activity SET status=?,reason=?,objective=CASE WHEN ?='' THEN objective ELSE ? END WHERE id=? AND status=?")
      .run(status, reason, objective, objective, id, from).changes > 0;
  const withdraw = (id?: string) => {
    const filter = "(? IS NULL OR a.policy=?)";
    const args = [id ?? null, id ?? null];
    db.prepare(`UPDATE router_global_operations SET status='cancelled',reason='主动授权已暂停或变更。' WHERE status='approved' AND id IN
      (SELECT a.id FROM router_proactive_activity a LEFT JOIN router_messages m ON m.request_id=a.id
       WHERE ${filter} AND (m.request_id IS NULL OR m.status='ready'))`).run(...args);
    db.prepare(`UPDATE router_messages SET status='cancelled',answer='主动授权已暂停或变更。' WHERE status='ready' AND request_id IN
      (SELECT a.id FROM router_proactive_activity a WHERE ${filter})`).run(...args);
    db.prepare(`UPDATE router_proactive_activity AS a SET status='cancelled',reason='主动授权已暂停或变更。'
      WHERE ${filter} AND status IN ('new','deciding','proposed')`).run(...args);
  };
  const reserve = (selected: Policy, signal: ProactiveSignal, trigger: string, payload: unknown, now: number, eventId: string | null = null) => {
    const master = settings();
    return db.prepare(`INSERT OR IGNORE INTO router_proactive_activity(id,policy,revision,generation,trigger,signal,created,status,payload,day,event_id)
      VALUES(?,?,?,?,?,?,?,'new',?,?,?)`).run(randomUUID(), selected.id, selected.revision, master.generation, trigger, signal,
        now, JSON.stringify(payload), clockDay(now, selected.timezone), eventId).changes > 0;
  };
  function consumed(selected: Policy, now: number) {
    const today = clockDay(now, selected.timezone);
    const rows = db.prepare(`SELECT model_at,issued,model,automatic,day FROM router_proactive_activity
      WHERE policy=? AND (model>0 OR automatic>0) AND (day=? OR model_at>=? OR issued>=?)`)
      .all(selected.id, today, now - 172_800_000, now - 172_800_000);
    return rows.reduce<{ model: number; tasks: number }>((total, row) => ({
      model: total.model + Number(!!row.model && (row.day === today || clockDay(Number(row.model_at), selected.timezone) === today)),
      tasks: total.tasks + Number(!!row.automatic && (row.day === today || clockDay(Number(row.issued), selected.timezone) === today)),
    }), { model: 0, tasks: 0 });
  }
  function claim(id: string, now = Date.now()) {
    const item = activity(id);
    if (!item) return true;
    const selected = live(item, now);
    if (!selected || item.status !== "coordinated" || !db.prepare(`SELECT 1 FROM router_sessions
      WHERE id=? AND archived IS NULL AND policy='smart' AND policy_revision=?`).get(selected.session, selected.pin.sessionRevision)) return false;
    if (!item.event_id) return true;
    return db.prepare(`UPDATE router_events SET proactive_claim=? WHERE id=? AND proactive_claim IS NULL
      AND project=? AND source_revision=? AND allow_history=1 AND path='filter' AND status='ignored'
      AND received>=? AND json_extract(event,'$.occurred')>=?`).run(id, item.event_id, selected.project, selected.pin.source,
      now - 86_400_000, now - 86_400_000).changes === 1;
  }
  return {
    policy, policies, settings, activity, claim,
    authorized(id: string) { const item = activity(id); return !item || !!live(item, Date.now()); },
    master(enabled: boolean, parallel: number, now = Date.now(), authorize?: () => boolean) {
      return tx(() => {
        if (authorize && !authorize()) return false;
        const old = settings();
        if (!!old.enabled === enabled) {
          db.prepare("UPDATE router_proactive_settings SET parallel=?").run(parallel);
          return true;
        }
        db.prepare("UPDATE router_proactive_settings SET enabled=?,parallel=?,generation=generation+1,since=?").run(+enabled, parallel, now);
        if (!enabled) withdraw();
        else db.prepare(`UPDATE router_proactive_policy SET next=?+60000*json_extract(config,'$.interval') WHERE next IS NOT NULL`).run(now);
        return true;
      });
    },
    save(config: ProactiveInput, pin: Pin, id?: string, revision?: number, now = Date.now()) {
      return tx(() => {
        const next = config.signal === "timer" ? now + minute * config.interval : null;
        if (id) {
          const changed = db.prepare(`UPDATE router_proactive_policy SET config=?,binding=?,revision=revision+1,since=?,next=?
            WHERE id=? AND revision=? AND status<>'revoked'`).run(JSON.stringify(config), JSON.stringify(pin), now, next, id, revision ?? -1);
          if (!changed.changes) return;
          withdraw(id);
        } else {
          if (Number(db.prepare("SELECT count(*) AS n FROM router_proactive_policy WHERE status<>'revoked'").get()?.n) >= 40) return;
          id = randomUUID();
          db.prepare("INSERT INTO router_proactive_policy VALUES(?,1,'active',?,?,?,?)")
            .run(id, JSON.stringify(config), JSON.stringify(pin), now, next);
        }
        return policy(id);
      });
    },
    setStatus(id: string, revision: number, status: ProactivePolicy["status"], now = Date.now()) {
      return tx(() => {
        const current = policy(id);
        if (!current || current.revision !== revision || current.status === "revoked") return false;
        const next = current.signal === "timer" ? now + current.interval * minute : null;
        db.prepare("UPDATE router_proactive_policy SET status=?,revision=revision+1,since=?,next=? WHERE id=?")
          .run(status, now, next, id);
        withdraw(id);
        return true;
      });
    },
    collect(selected: Policy, now: number, hub: string | null) {
      tx(() => {
        const master = settings();
        if (!master.enabled || selected.status !== "active" || selected.expires <= now || policy(selected.id)?.revision !== selected.revision) return;
        const since = Math.max(selected.since, master.since);
        if (selected.signal === "timer") {
          if (selected.next === null || selected.next > now) return;
          const elapsed = (now - selected.next) / (selected.interval * minute);
          const slot = selected.next + Math.floor(elapsed) * selected.interval * minute;
          reserve(selected, "timer", "timer:" + selected.id + ":" + slot, { slot }, now);
          db.prepare("UPDATE router_proactive_policy SET next=? WHERE id=?").run(slot + selected.interval * minute, selected.id);
          return;
        }
        if (selected.signal === "ci_failure") {
          const pending = Number(db.prepare("SELECT count(*) AS n FROM router_proactive_activity WHERE policy=? AND status='new'").get(selected.id)!.n);
          const slots = Math.min(16, 32 - pending);
          if (slots <= 0) return;
          const observation = selected.mode === "notify";
          const prefix = observation ? "notice:" + selected.id + ":" : "github:";
          const rows = db.prepare(`SELECT id,event FROM router_events e WHERE repo=? AND project=? AND source_revision=?
            AND ((allow_history=1 AND path='filter' AND status='ignored' AND proactive_claim IS NULL)
              OR (?=1 AND path='fast' AND status IN ('waiting','confirm')))
            AND NOT EXISTS (SELECT 1 FROM router_proactive_activity a WHERE a.trigger=?||e.id)
            AND received>? AND received>=?
            AND json_extract(event,'$.occurred')>=?
            AND json_extract(event,'$.conclusion') IN ('failure','timed_out','startup_failure','action_required')
            AND (? IS NULL OR json_extract(event,'$.workflow')=?)
            AND (?='' OR json_extract(event,'$.branch')=?)
            ORDER BY received,id LIMIT ?`).all(selected.repo, selected.project, selected.pin.source, +observation, prefix, since, now - 86_400_000,
              Math.max(since, now - 86_400_000), selected.workflow, selected.workflow, selected.branch, selected.branch, slots);
          for (const row of rows) {
            const event = JSON.parse(String(row.event)) as GithubCIEvent;
            reserve(selected, "ci_failure", prefix + row.id, event, now, event.id);
          }
          return;
        }
        if (!hub) return;
        const age = selected.signal === "approval" || selected.signal === "unknown" ? 15 * minute : 0;
        const rows = db.prepare(`SELECT t.id,p.status,m.sequence,json_extract(p.data,'$.stage') AS stage
          FROM router_task_snapshot p JOIN router_tasks t ON t.id=p.task
          JOIN router_messages m ON m.request_id=t.origin JOIN router_sessions s ON s.id=t.session_id
          WHERE p.status=? AND p.updated>? AND p.updated<=? AND m.hub_identity=?
          AND s.project_id=? AND s.scope=? AND s.identity=?
          AND NOT EXISTS (SELECT 1 FROM router_task_refresh q WHERE q.task=t.id)
          AND NOT EXISTS (SELECT 1 FROM router_proactive_activity a WHERE a.id=t.origin)
          AND NOT EXISTS (SELECT 1 FROM router_proactive_activity a WHERE a.trigger=
            'task:'||?||':'||t.id||':'||p.status||':'||coalesce(json_extract(p.data,'$.stage'),0))
          ORDER BY p.updated,t.id LIMIT 16`).all(selected.signal, since, now - age, hub, selected.project,
            selected.pin.scope, selected.pin.identity, selected.id);
        for (const row of rows) reserve(selected, selected.signal,
          ["task", selected.id, row.id, row.status, row.stage ?? 0].join(":"), { ref: "T" + row.sequence }, now);
      });
    },
    pending() {
      return (db.prepare(`SELECT a.*,row_number() OVER (PARTITION BY policy ORDER BY created,rowid) AS position
        FROM router_proactive_activity a WHERE status='new' ORDER BY position,created,id LIMIT 16`).all() as unknown as Activity[]);
    },
    change,
    supervisionBudget(selected: Policy, now = Date.now()) {
      const counted = consumed(selected, now);
      const reserved = db.prepare(`SELECT
        coalesce(sum(CASE WHEN a.model=1 AND a.status IN ('deciding','unknown') THEN 1 ELSE 0 END),0) AS unknownModels,
        coalesce(sum(CASE WHEN a.automatic=1 AND (m.status IS NULL OR m.status IN ('ready','checking','unknown'))
          AND op.status='approved' THEN 1 ELSE 0 END),0) AS unknownTasks
        FROM router_proactive_activity a LEFT JOIN router_messages m ON m.request_id=a.id
        LEFT JOIN router_global_operations op ON op.id=a.id WHERE a.policy=? AND a.created>=?`).get(selected.id, now - 172800000)!;
      return { ...counted, unknownModels: Number(reserved.unknownModels), unknownTasks: Number(reserved.unknownTasks) };
    },
    remaining(id: string, now = Date.now()) {
      const selected = policy(id);
      return selected ? Math.max(0, selected.models - consumed(selected, now).model) : 0;
    },
    startModel(id: string, now = Date.now(), sources: MemorySource[] = []) {
      return tx(() => {
        const item = activity(id);
        const selected = item && live(item, now);
        if (!selected || item.status !== "new") return false;
        if (consumed(selected, now).model >= selected.models) {
          change(id, "new", "blocked", "今日主动模型判断已达上限。");
          return false;
        }
        db.prepare("UPDATE router_proactive_activity SET model=1,day=?,model_at=?,sources=?,status='deciding' WHERE id=?")
          .run(clockDay(now, selected.timezone), now, JSON.stringify(sources), id);
        return true;
      });
    },
    recover() {
      db.prepare(`UPDATE router_proactive_activity SET status='unknown',reason='分类结果待核对，模型调用预算已保留。' WHERE status='deciding'`).run();
    },
    stage(id: string, data: OperationData, from: "new" | "proposed", now = Date.now()) {
      return tx(() => {
        const item = activity(id);
        const selected = item && live(item, now);
        if (!selected || item.status !== from) return false;
        const automatic = from === "new";
        const busy = Number(db.prepare(`SELECT count(*) AS n FROM router_proactive_activity a
          JOIN router_global_operations op ON op.id=a.id LEFT JOIN router_messages m ON m.request_id=op.id
          LEFT JOIN router_tasks t ON t.origin=m.request_id LEFT JOIN router_task_snapshot p ON p.task=t.id
          LEFT JOIN router_task_refresh q ON q.task=t.id
          WHERE op.status='approved' AND (m.status IS NULL OR m.status IN ('ready','checking','unknown')
            OR (m.status='done' AND (q.task IS NOT NULL OR p.status IS NULL OR p.status NOT IN ('done','failed','cancelled','nothing','paused','unmatched','review'))))`).get()?.n);
        const cooling = db.prepare(`SELECT 1 FROM router_proactive_activity WHERE policy=? AND automatic=1 AND issued>? LIMIT 1`)
          .get(selected.id, now - selected.cooldown * minute);
        const limit = automatic && consumed(selected, now).tasks >= selected.tasks ? "今日自动任务已达上限。"
          : automatic && cooling ? "同一策略仍在自动派发冷却时间内。"
          : busy >= settings().parallel ? "主动工作已达全局并发上限。" : "";
        if (limit) {
          if (automatic) change(id, from, "blocked", limit);
          return false;
        }
        const turn = randomUUID();
        db.prepare(`INSERT INTO router_messages(request_id,dispatch_id,session_id,digest,content,allow_execution,answer,status,lease,created)
          VALUES(?,?,?,?,?,0,'主动工作提议已获授权。','done',0,?)`)
          .run(turn, randomUUID(), selected.session, id, data.objective, now);
        db.prepare(`INSERT INTO router_global_operations(id,session,turn,revision,position,status,data)
          VALUES(?,?,?,?,0,'approved',?)`).run(id, selected.session, turn, selected.pin.sessionRevision, JSON.stringify(data));
        db.prepare(`UPDATE router_proactive_activity SET status='coordinated',turn=?,automatic=?,objective=?,issued=?,
          day=CASE WHEN model=1 THEN day ELSE ? END,
          reason=CASE WHEN reason='' THEN '匹配明确授权的自动只读策略。' ELSE reason END WHERE id=?`)
          .run(turn, +automatic, data.objective, now, clockDay(now, selected.timezone), id);
        return true;
      });
    },
    recent() {
      return db.prepare(`SELECT a.id,a.policy,a.signal,a.created,a.model,a.automatic,a.turn,a.objective,
        coalesce(op.origin_session, null) AS conversation, t.id AS task,m.run_id AS run,
        CASE WHEN a.status='superseded' THEN a.status WHEN op.status IS NULL THEN a.status WHEN op.status<>'approved' THEN op.status
          WHEN m.status='done' THEN CASE WHEN q.task IS NULL THEN coalesce(p.status,'accepted') ELSE 'accepted' END WHEN m.status IN ('checking','unknown') THEN 'unknown'
          WHEN m.status IN ('cancelled','blocked') THEN m.status ELSE 'queued' END AS status,
        coalesce(nullif(m.answer,''),nullif(op.reason,''),a.reason) AS reason,
        original.session_id AS "exactSession", e.task AS "exactTask", a.sources,
        CASE WHEN op.status='approved' AND (m.status IS NULL OR m.status='ready') AND op.check_after>0 THEN 1 ELSE 0 END AS recovering
        FROM router_proactive_activity a LEFT JOIN router_global_operations op ON op.id=a.id
        LEFT JOIN router_events e ON e.id=a.event_id LEFT JOIN router_tasks original ON original.id=e.task
        LEFT JOIN router_messages m ON m.request_id=a.id LEFT JOIN router_tasks t ON t.origin=m.request_id
        LEFT JOIN router_task_snapshot p ON p.task=t.id LEFT JOIN router_task_refresh q ON q.task=t.id ORDER BY a.created DESC,a.rowid DESC LIMIT 80`).all().map(({ sources, ...row }) =>
          ({ ...row, sources: JSON.parse(String(sources)) })) as unknown as ProactiveActivity[];
    },
  };
}
