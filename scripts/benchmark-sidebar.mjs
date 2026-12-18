// Synthetic sessions only. Run with Node 24+ from the repository root.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { openRouterMemory } from "../server/router-memory-store.ts";
import { fmtDate } from "../src/data.ts";

function sample(name, action) {
  action();
  const times = Array.from({ length: 11 }, () => {
    const start = performance.now();
    action();
    return performance.now() - start;
  });
  console.log(name, times.sort((a,b) => a-b)[5].toFixed(3), "ms");
}

const home = mkdtempSync(join(tmpdir(), "autoloop-sidebar-"));
const store = openRouterMemory(home);
try {
  const db = new DatabaseSync(join(home, "router-memory/router-memory.sqlite"));
  try {
    db.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<50000)
      INSERT INTO router_sessions(id,title,created,updated,archived)
      SELECT 's'||n,'会话'||n,n,n,CASE WHEN n%10=0 THEN n END FROM ids;`);
  } finally { db.close(); }
  for (const cursor of [50001, 10001]) {
    sample("list/50000 before " + cursor, () => {
      const page = store.list(cursor, "z", "", false);
      assert.equal(page.length, 41);
      assert.equal(page[0].id, "s" + (cursor - 2));
    });
  }
  sample("fmtDate/1000", () => {
    for (let i = 0; i < 1000; i++) fmtDate(i * 60000, "Asia/Shanghai");
  });
} finally {
  store.close();
  rmSync(home, { recursive: true, force: true });
}
