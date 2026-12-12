// Run after vite build. Only loopback fixtures and synthetic records are used.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright";
import { openRouterMemory } from "../server/router-memory-store.ts";
import { taskPage } from "../server/router-global.ts";
import { fixture } from "./fixture.mjs";

const output = resolve(process.argv[2]);
await mkdir(output, { recursive: true });
const home = await mkdtemp(join(tmpdir(), "console-perf-"));
const metrics = {};
const median = (values) => values.sort((a,b) => a-b)[Math.floor(values.length / 2)];
async function sample(n, action) {
  await action();
  const values = [];
  for (let i = 0; i < n; i++) {
    const mark = performance.now();
    await action();
    values.push(performance.now() - mark);
  }
  return median(values);
}

async function database() {
  const dir = join(home, "data");
  await mkdir(dir);
  const store = openRouterMemory(dir);
  const db = new DatabaseSync(join(dir, "router-memory/router-memory.sqlite"));
  try {
    db.exec(`BEGIN;
      INSERT INTO router_sessions(id,title,project_id,scope,identity,created,updated,policy)
        VALUES('s','会话','box','scope','dir',1,1,'smart');
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<1000)
        INSERT INTO router_messages(request_id,dispatch_id,session_id,digest,content,allow_execution,status,lease,hub_identity,event_id,run_id,created)
        SELECT 'r'||n,'d'||n,'s','digest','中文记忆'||n,1,'done',0,'hub',n,n,n FROM ids;
      INSERT INTO router_tasks(id,session_id,origin) SELECT request_id,'s',request_id FROM router_messages;
      INSERT INTO router_task_snapshot SELECT id,'done','{"status":"done","approvals":[],"summary":"已完成"}',1,rowid FROM router_tasks;
      INSERT INTO router_task_actions(request_id,task_id,kind,instruction,status,hub_key,policy_revision,approved,run_id)
        SELECT 'a'||id,id,'follow_up','','accepted','k'||id,0,1,rowid+1000 FROM router_tasks;
      COMMIT;`);
    const original = DatabaseSync.prototype.prepare;
    let query;
    DatabaseSync.prototype.prepare = function(sql) { query = original.call(this, sql); return query; };
    try { assert.equal(store.byRun("s", 1001, 2000).sequence, 1); }
    finally { DatabaseSync.prototype.prepare = original; }
    metrics.plan = db.prepare("EXPLAIN QUERY PLAN " + query.expandedSQL).all().map(row => row.detail);
    metrics.byRunMs = await sample(301, () => store.byRun("s", 1001, 2000));
    const input = { identity: "hub", projects: ["box"], limit: 30, before: 2000 };
    assert.equal(store.global.stats(input).completed, 1000);
    metrics.statsMs = await sample(51, () => store.global.stats(input));
    metrics.pageMs = await sample(31, () => taskPage(store, input, []));
  } finally { db.close(); store.close(); }
}

const prompts = [];
const model = createServer(async (req,res) => {
  let raw = "";
  for await (const part of req) raw += part;
  const { messages } = JSON.parse(raw);
  prompts.push(messages.map(m => m.content));
  const result = messages.at(-1).content.startsWith("检查")
    ? { action:"execute", needs_plan:false, answer:"", requirements:{ type:"general", tools:[], complexity:"simple" } }
    : { action:"reply", needs_plan:false, answer:"可以。先检查项目结构，再核对测试入口。" };
  res.end(JSON.stringify({ choices:[{ message:{ content:JSON.stringify(result) } }] }));
});
let hub, server, browser;
async function stop() {
  if (server?.exitCode === null && server.signalCode === null) {
    const done = once(server, "exit");
    server.kill();
    await done;
  }
}
async function start() {
  await stop();
  server = spawn(process.execPath, ["server/main.ts"], {
    env: { ...process.env, AUTOLOOP_HUB_URL:"", AUTOLOOP_CONSOLE_PORT:"0", AGENT_AUTOLOOP_HOME:home,
      AUTOLOOP_EVENT_ROUTES:"", AUTOLOOP_ROUTER_ENABLED:"true", AUTOLOOP_ROUTER_BASE_URL:"http://127.0.0.1:"+model.address().port+"/v1",
      AUTOLOOP_ROUTER_API_KEY:"mock-only", AUTOLOOP_ROUTER_MODEL:"fixture" },
    stdio:["ignore","pipe","inherit"],
  });
  for await (const data of server.stdout.iterator({destroyOnReturn:false})) {
    const address = String(data).match(/本地控制台 (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (address) return address;
  }
  throw Error("console failed to start");
}
try {
  await database();
  hub = await fixture(home, { taskControls:true });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  let url;
  const startup = [];
  for (let i=0; i<5; i++) {
    await stop();
    const t = performance.now();
    url = await start();
    assert.ok((await fetch(url + "/api/session")).ok);
    startup.push(performance.now()-t);
  }
  metrics.consoleStartupMs = median(startup);
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport:{width:1440,height:900} });
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    localStorage.setItem("autoloop-guide-dismissed","true");
    localStorage.setItem("autoloop-theme","light");
  });
  const requests = {};
  page.on("request", req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith("/api/")) requests[path] = (requests[path] ?? 0)+1;
  });
  async function capture(name, width=1440, height=900) {
    await page.setViewportSize({width,height});
    await wait(450);
    await page.screenshot({ path:join(output,name+".png"), animations:"disabled" });
    (metrics.overflow ??= {})[name] = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  }
  await page.goto(url);
  const panel = page.getByRole("region",{name:"持续会话工作台"});
  const project = panel.getByLabel("会话项目");
  await project.locator("option[value=game-box]").waitFor({state:"attached"});
  await capture("home");
  metrics.initialRequests = {...requests};
  metrics.initialAssets = await page.evaluate(() => performance.getEntriesByType("resource")
    .filter(e=>e.name.includes("/assets/")).reduce((sum,e)=>sum+e.decodedBodySize,0));
  await capture("narrow",820,780);
  await capture("mobile",390,844);
  await page.setViewportSize({width:1280,height:820});
  await project.selectOption("game-box");
  await panel.getByLabel("执行策略").selectOption("smart");
  async function send(content) {
    await panel.getByLabel("会话消息").fill(content);
    const received = page.waitForResponse(r=>r.url().endsWith("/messages"));
    const t = performance.now();
    await panel.getByRole("button",{name:"发送消息"}).click();
    const response = await received;
    assert.ok(response.ok());
    await panel.getByRole("article").getByText(content,{exact:true}).waitFor();
    return performance.now()-t;
  }
  metrics.chatMs = await send("能帮我梳理项目吗？");
  const t = performance.now();
  await send("检查项目结构和测试入口");
  const {job} = await hub.claimRouter();
  await hub.finish(job,{outcome:"done",summary:"项目结构清晰，已找到测试入口。",detail:"## 检查报告\n\n| 入口 | 说明 |\n|---|---|\n| src/ | 工作台界面 |\n| npm test | 自动化测试 |"});
  const card = page.getByRole("region",{name:"Agent 任务"});
  await card.getByText("已完成",{exact:true}).waitFor();
  metrics.taskMs = performance.now()-t;
  const conversationUrl = page.url();
  await capture("task",1280,820);
  await card.getByRole("button",{name:"展开详细结果"}).click();
  await card.getByText("检查报告",{exact:true}).waitFor();
  await capture("result-mobile",390,844);
  await page.goto(url+"/#router?global=tasks");
  await capture("tasks");
  const count = () => Object.values(requests).reduce((a,b)=>a+b,0);
  const initial = count();
  if (process.platform !== "win32") {
    const samples = [];
    for (let i=0; i<11; i++) {
      await wait(1000);
      samples.push(execFileSync("ps",["-p",String(server.pid),"-o","%cpu=,rss="],{encoding:"utf8"}).trim().split(/\s+/).map(Number));
    }
    metrics.consoleCpu = median(samples.map(s=>s[0]));
    metrics.consoleRssKiB = median(samples.map(s=>s[1]));
  } else await wait(11000);
  metrics.idleRequests = count()-initial;
  await page.goto(url+"/#settings");
  await capture("settings");
  metrics.stateMs = await sample(41,async()=>{const r=await page.request.get(url+"/api/state");assert.ok(r.ok());await r.body();});
  metrics.modelCalls = prompts.length;
  metrics.promptChars = prompts.flat().join("").length;
  if (process.env.BENCH_TOKENIZER) {
    const { getEncoding } = await import(process.env.BENCH_TOKENIZER);
    const encoding = getEncoding("o200k_base");
    metrics.promptTokens = prompts.flat().reduce((n,s)=>n+encoding.encode(s).length,0);
  }
  if (process.argv.includes("--views")) {
    for (const [name, hash] of [["approvals","approvals"], ["inbox","router?global=inbox"], ["proactive","router?global=proactive"]]) {
      await page.goto(url+"/#"+hash);
      await capture(name,1280,820);
      await capture(name+"-mobile",390,844);
    }
    await page.goto(url+"/#router");
    await page.getByRole("button",{name:"切换深色主题"}).click();
    await capture("dark");
    await page.goto(url+"/#settings");
    await capture("settings-mobile",390,844);
    await page.goto(url+"/#router?global=tasks");
    await capture("tasks-mobile",390,844);
    await page.setViewportSize({width:1280,height:820});
    assert.equal(prompts.length,2);
  }
  if (process.argv.includes("--verify")) {
    assert.equal(metrics.initialRequests["/api/router/projects"],1);
    assert.ok(Object.values(metrics.overflow).every(px=>px===0), JSON.stringify(metrics.overflow));
    const route = "/api/router/conversations/global-tasks";
    const hide = hidden => page.evaluate(value => {
      Object.defineProperty(document, "hidden", { configurable:true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    await hide(true);
    const n = requests[route];
    await wait(6500);
    assert.equal(requests[route], n);
    const resumed = page.waitForResponse(r=>new URL(r.url()).pathname===route);
    await hide(false);
    assert.ok((await resumed).ok());
    assert.equal(requests[route], n+1);
    const stale = await browser.newPage();
    await stale.addInitScript(() => localStorage.setItem("autoloop-guide-dismissed", "true"));
    stale.setDefaultTimeout(7000);
    let blocked = false;
    await stale.route("**/assets/react-markdown-*.js", route => { blocked = true; return route.abort(); });
    await stale.goto(conversationUrl);
    await stale.getByRole("button", { name:"展开详细结果" }).click();
    await stale.locator(".task-markdown p").filter({ hasText:"## 检查报告" }).waitFor();
    assert.ok(blocked);
    await stale.close();
    assert.equal(prompts.length,2);
  }
  await browser.close();
  await stop();
  const { execute } = await import("../agent-autoloop/host/runtime.ts");
  const at = Date.now();
  const mark = performance.now();
  for (let i=0; i<1000; i++) {
    const payload = ["local", { id:"batch-"+i, type:"perf.noop", subject:"item-"+i, summary:"benchmark" }];
    const first = execute("ingest", payload, at+i);
    assert.equal(execute("ingest", payload, at+i).event, first.event);
    assert.ok(first.event);
  }
  metrics.eventsMs = performance.now()-mark;
  const multi = performance.now();
  await Promise.all(["router.task.fast","router.project.game-box.fast"].map(type=>hub.emit(type,type,"benchmark")));
  const jobs = [];
  for (let i=0; i<2; i++) {
    const job = execute("claimNext", ["router-worker", "multi-"+i], at+2000);
    assert.ok(job);
    jobs.push(job);
  }
  assert.notEqual(jobs[0].rule.cwd, jobs[1].rule.cwd);
  await Promise.all(jobs.map(job=>hub.finish(job,{outcome:"done",summary:"benchmark"})));
  metrics.twoProjectsMs = performance.now()-multi;
  await writeFile(join(output,"metrics.json"),JSON.stringify(metrics,null,2)+"\n");
  console.log(metrics);
} finally {
  await browser?.close();
  await stop();
  model.close();
  await hub?.close();
  await rm(home,{recursive:true,force:true});
}
