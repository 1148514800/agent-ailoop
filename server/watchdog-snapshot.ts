import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ConsoleSupervision } from "../shared/watchdog.ts";
import type { proactiveStore } from "./router-proactive-store.ts";

const cap = 256;
export function watchdogSnapshot(db: DatabaseSync, proactive: ReturnType<typeof proactiveStore>) {
  function queue(name: string, sql: string) {
    const row = db.prepare(`SELECT count(*) AS size,coalesce(min(marker),'') AS marker FROM (${sql} LIMIT 257)`).get()!;
    return { name, size: Number(row.size), marker: String(row.marker) };
  }
  const queues = [
    queue("task-control", "SELECT request_id||':'||status||':'||retry_count AS marker FROM router_task_actions WHERE status IN ('queued','posting','unknown')"),
    queue("coordination", "SELECT id||':'||retry_count||':'||coalesce(origin_session,'') AS marker FROM router_global_operations WHERE status='approved'"),
    queue("proactive", "SELECT id||':'||status AS marker FROM router_proactive_activity WHERE status IN ('new','deciding')"),
    queue("facts", "SELECT task||':'||version||':'||coalesce(proposal_before,'') AS marker FROM router_task_refresh"),
  ];
  const operations = db.prepare(`SELECT a.request_id AS id,a.hub_key AS key,a.status AS state,a.retry_count AS retries,
      s.project_id AS project,t.id AS task,coalesce(a.run_id,m.run_id) AS run,s.id AS session
    FROM router_task_actions a JOIN router_tasks t ON t.id=a.task_id JOIN router_sessions s ON s.id=t.session_id
    JOIN router_messages m ON m.request_id=t.origin WHERE a.status IN ('queued','posting','unknown') LIMIT 257`).all() as unknown as ConsoleSupervision["operations"];
  operations.push(...db.prepare(`SELECT op.id,coalesce(m.dispatch_id,op.id) AS key,
      coalesce(m.status,CASE WHEN op.retry_count>0 THEN 'queued' ELSE 'ready' END) AS state,op.retry_count AS retries,
      json_extract(op.data,'$.project') AS project,t.id AS task,m.run_id AS run,op.origin_session AS session
    FROM router_global_operations op LEFT JOIN router_messages m ON m.request_id=op.id LEFT JOIN router_tasks t ON t.origin=m.request_id
    WHERE op.status='approved' AND (m.status IS NULL OR m.status IN ('ready','checking','unknown'))
      AND NOT EXISTS (SELECT 1 FROM router_task_actions WHERE request_id=op.id) LIMIT 257`).all() as unknown as ConsoleSupervision["operations"]);
  operations.push(...db.prepare(`SELECT a.id,a.id AS key,'model-unknown' AS state,0 AS retries,json_extract(p.config,'$.project') AS project,
      NULL AS task,NULL AS run,NULL AS session FROM router_proactive_activity a JOIN router_proactive_policy p ON p.id=a.policy
    WHERE a.status='unknown' AND a.model=1 AND a.turn IS NULL LIMIT 257`).all() as unknown as ConsoleSupervision["operations"]);
  const policies = proactive.policies().map((policy) => {
    const usage = proactive.supervisionBudget(policy);
    return { id: policy.id, project: policy.project, modelLimit: policy.models, taskLimit: policy.tasks, ...usage };
  });
  const activeRows = db.prepare(`SELECT a.id,json_extract(p.config,'$.project') AS project,m.run_id AS run,
      coalesce(m.status,'ready') AS state,a.revision,p.revision AS current,p.status AS policy,
      json_extract(p.config,'$.expires') AS expires,a.issued,a.created,a.automatic,
      json_extract(p.binding,'$.access') AS access,a.policy AS policyId,a.generation,a.event_id,a.signal,
      (SELECT count(*) FROM router_proactive_activity older WHERE older.policy=a.policy AND older.automatic=1
        AND older.issued BETWEEN a.issued-60000*json_extract(p.config,'$.cooldown')+1 AND a.issued
        AND (older.issued<a.issued OR (older.issued=a.issued AND older.rowid<a.rowid))) AS cooling,
      (SELECT count(*) FROM router_proactive_activity observed WHERE observed.event_id=a.event_id AND observed.model>0) AS modelCalls,
      e.proactive_claim AS claim,e.task AS exact,t.id AS task,q.task AS refreshing,ts.status AS projected
    FROM router_global_operations op JOIN router_proactive_activity a ON a.id=op.id
    JOIN router_proactive_policy p ON p.id=a.policy LEFT JOIN router_messages m ON m.request_id=a.id
    LEFT JOIN router_tasks t ON t.origin=m.request_id LEFT JOIN router_task_snapshot ts ON ts.task=t.id
    LEFT JOIN router_task_refresh q ON q.task=t.id LEFT JOIN router_events e ON e.id=a.event_id
    WHERE op.status='approved' AND (m.status IS NULL OR m.status IN ('ready','checking','unknown')
    OR (m.status='done' AND (q.task IS NOT NULL OR ts.status IS NULL OR ts.status NOT IN ('done','failed','cancelled','nothing','paused','unmatched','review'))))
    LIMIT 257`).all();
  const master = proactive.settings();
  const active = activeRows.slice(0, cap).map((row) => {
    const violations: string[] = [];
    const pending = row.state === "ready";
    if (row.signal !== "ci_failure") violations.push("proactive-recursion");
    if (Number(row.modelCalls) > 1) violations.push("repeated-classification");
    if (pending && (row.policy !== "active" || row.revision !== row.current || row.generation !== master.generation || Number(row.expires) <= Date.now())) violations.push("invalid-authorization");
    if (row.automatic && row.revision === row.current && row.access !== "read") violations.push("unsafe-access");
    if (row.automatic && row.revision === row.current && Number(row.cooling) > 0) violations.push("cooldown");
    if (row.event_id && !pending && (row.claim !== row.id || row.exact !== null)) violations.push("event-claim");
    return { id: String(row.id), project: String(row.project), run: row.run as number | null, state: String(row.state), violations, version: createHash("sha256").update(JSON.stringify([row, violations])).digest("hex") };
  });
  const conflicts = db.prepare(`SELECT e.id AS event,e.proactive_claim AS id,e.project,m.run_id AS run,m.status AS state
    FROM router_messages m JOIN router_proactive_activity a ON a.id=m.request_id
    JOIN router_events e ON e.id=a.event_id AND e.proactive_claim=a.id
    WHERE m.status IN ('checking','unknown','blocked')
      AND EXISTS(SELECT 1 FROM router_subscriptions b WHERE b.conflict_event=e.id) LIMIT 257`).all() as unknown as ConsoleSupervision["conflicts"];
  return { queues, operations: operations.slice(0, cap), policies, active, conflicts: conflicts.slice(0, cap), master,
    complete: queues.every(({ size }) => size <= cap) && operations.length <= cap && activeRows.length <= cap && conflicts.length <= cap };
}
