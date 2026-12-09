import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const load = (name) => import(pathToFileURL(join(import.meta.dirname, '..', name)));
const kind = process.argv[2];
const home = await mkdtemp(join(tmpdir(), "ailoop-ci-native-"));
const dir = join(home,"test-project");
await mkdir(dir);
const readme = join(dir,"README.md");
await writeFile(readme,"CI_NATIVE_PROOF_070\n");
process.env.AGENT_AUTOLOOP_HOME = home;
process.env.AGENT_AUTOLOOP_RULES = join(home,"rules.json");
const agent = kind === "codex" ? { program: join(homedir(),".local/bin/codex"), access:"read"} :
  kind === "antigravity" && process.argv.includes("--allow-full-test") ?
    { program:join(homedir(),".local/bin/agy"), access:"full", model:"gemini-4-hydrogen-low" } : null;
assert.ok(agent, "Use codex or antigravity --allow-full-test with your own CLI authorization");
await writeFile(process.env.AGENT_AUTOLOOP_RULES, JSON.stringify({
  sources:{local:{name:"Temporary source"}}, agents:{native:{name:kind,use:kind,worker:"native-fixture",...agent}},
  rules:[{name:"ai-router",to:"native",when:{source:"local",types:["router.task.*"]},cwd:dir,
    prompt:"这是本地只读验收。先读取 README.md，报告文件标记。初始轮的最后消息必须包含 agent-autoloop 围栏 JSON 回执，键 subscribe，单项 type=workflow_run.completed、repo=fixture/project、sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa、workflow_id=456、expires_in_hours=1。若事件是 GitHub CI 补充材料，只报告结论和 README 标记。不得修改工程。",parallel:1}]
}));
const runtime=await load('agent-autoloop/host/runtime.ts');
const {serve}=await load('agent-autoloop/host/http.ts');
const hub=serve(0);
await once(hub,'listening');
const url='http://127.0.0.1:'+hub.address().port;
const owner=runtime.addKey('owner','fixture-owner'), key=runtime.addKey('worker','native-fixture');
await writeFile(join(home,'config.json'),JSON.stringify({url,owner,source:{name:'local',key:runtime.addKey('source','local')},worker:{name:'native-fixture',key}}),{mode:0o600});
const {createWorker}=await load('agent-autoloop/worker/worker.ts');
const {hubClient}=await load('agent-autoloop/protocol/client.ts');
const worker=createWorker({hub:hubClient(url,key),name:'native-fixture',wait:0});
const {loadHub}=await load('server/hub.ts');
const {createRouter}=await load('server/router-dispatch.ts');
const {createRouterMemory}=await load('server/router-memory.ts');
const {parseEventRoutes}=await load('server/router-events.ts');
const {createConsole}=await load('server/proxy.ts');
const {projectScopeOf}=await load('server/router-rule-config.ts');
const secret=randomUUID()+randomUUID();
const config=async()=>({endpoint:new URL('http://127.0.0.1:1'),key:'isolated-model',model:'fixture'});
const router=createRouter({config,modelKey:async()=>null,loadHub});
let models=0;
const memory=createRouterMemory({home,router,config,loadHub,modelKeys:async()=>[],
  eventRoutes:parseEventRoutes(JSON.stringify({'fixture/project':{project:'default',secret,auto:true}})),
  model:async()=>{models++;return {action:'execute',needs_plan:false,answer:'',requirements:{type:'general',complexity:'simple',tools:[]}};}});
memory.start();
const server=createConsole({loadHub,routerMemory:memory});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
const origin=await fetch(base+'/api/session');
const cookie=origin.headers.get('set-cookie').split(';')[0];
const csrf=(await origin.json()).csrf;
async function call(path,body){
 const response=await fetch(base+'/api/router/conversations'+path,{headers:{cookie,origin:base,'x-console-csrf':csrf,'content-type':'application/json'},
   ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
 const value=await response.json();
 if(!response.ok) throw Error(value.error);
 return value;
}
async function waitRun(read) {
 for(let time=0;time<96;time++){
   const row=read();
   if(row?.state==='done') return row;
   if(row?.state==='cancelled') throw Error(row.summary||'cancelled');
   await worker.tick(); await sleep(650);
 }
 throw Error('timed out');
}
try {
 const conversation = await call('',{projectId:'default',projectScope:projectScopeOf('default',dir),policy:'smart'});
 const root='/'+conversation.id;
 const requestId=randomUUID(), sha='a'.repeat(40);
 const task=await call(root+'/messages',{requestId,content:'只读读取 README.md 并返回验收标记。首轮请用 agent-autoloop JSON 回执的 subscribe 提出等待 fixture/project 提交 ' + sha + ' 的 workflow_id 456 完成，有效期 1 小时。只输出回执，不访问外部服务或修改文件。续办时读取 CI 结论和 README 标记，不再提出订阅。'});
 assert.ok(task.runId, task.answer);
 const path=root+'/tasks/'+requestId;
 const body=JSON.stringify({action:'completed',repository:{full_name:'fixture/project'},workflow_run:{id:123,workflow_id:456,run_attempt:1,status:'completed',conclusion:'success',head_sha:sha,head_repository:{full_name:'fixture/project'},updated_at:new Date().toISOString()}});
 const response=await fetch(base+'/api/router/events/github',{method:'POST',body,headers:{'content-type':'application/json','x-github-event':'workflow_run','x-github-delivery':randomUUID(),'x-hub-signature-256':'sha256='+createHmac('sha256',secret).update(body).digest('hex')}});
 assert.equal(response.status,202);
 const first=await waitRun(()=>runtime.getView().get('runs',task.runId));
 assert.ok(first.session);
 console.log(JSON.stringify({firstRun:first.id, receipt:!!first.subscriptions, report:(first.detail??"").slice(0,300), summary:first.summary}));
 assert.match(first.subscriptions ?? "", /"workflow_id":456/);
 const second=await waitRun(()=>runtime.getView().select('runs',{rule:'ai-router'},1,true).find(row=>row.id!==first.id));
 assert.equal(first.session,second.session);
 assert.equal(second.continuation,'resume');
 assert.match(second.detail??second.summary,/CI_NATIVE_PROOF_070/i);
 assert.equal(models,1);
 assert.equal(await readFile(readme,'utf8'),'CI_NATIVE_PROOF_070\n');
 const events=await call(path+'/subscriptions');
 assert.equal(events.events[0].runId,second.id);
 assert.equal(events.events[0].modelCalled,false);
 assert.equal(events.proposals[0].status, 'accepted');
 assert.equal(events.subscriptions[0].status, 'consumed');
 const globalSession = await call('',{globalProjects:['default']});
 const globalPath='/'+globalSession.id;
 await call(globalPath+'/scope',{projects:['default'],execution:['default']});
 const planned=await call(globalPath+'/messages',{requestId:randomUUID(),content:'继续 T'+task.sequence+'：请只读读取 README 并报告验收标记。不要修改文件或继续订阅。'});
 assert.equal(planned.operations?.length,1,planned.answer);
 const coord=globalPath+'/coordinate/'+planned.requestId;
 const approval=await call(coord,{selected:[planned.operations[0].id]});
 assert.equal(approval.operations[0].status,'accepted',JSON.stringify(approval.operations));
 const third=await waitRun(()=>runtime.getView().select('runs',{rule:'ai-router'},1,true).find(row=>row.id!==second.id));
 assert.equal(first.session,third.session);
 assert.equal(third.continuation,'resume');
 assert.match(third.detail??third.summary,/CI_NATIVE_PROOF_070/i);
 assert.equal((await call(coord,{})).operations[0].status,'accepted');
 assert.equal(runtime.getView().select('runs',{rule:'ai-router'},10).length,3);
 assert.equal((await call(path)).control.stage,third.id);
 assert.equal(await readFile(readme,'utf8'),'CI_NATIVE_PROOF_070\n');
 console.log('PASS:',kind,'signed CI and authorized global resume → same native session → original task report, no duplicate Run');
} catch (error) {
 console.error('未通过：',kind,error.message);
 process.exitCode=1;
} finally {
 server.closeAllConnections();server.close();await memory.close();
 hub.closeAllConnections();hub.close();runtime.db.close();
 await rm(home,{recursive:true,force:true});
}
