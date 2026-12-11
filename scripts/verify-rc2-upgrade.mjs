// Verify a real managed upgrade and a failed target using separate worktrees and only temporary data.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const temp = await mkdtemp(join(tmpdir(), "ailoop-rc2-upgrade-"));
const home = join(temp, "data");
const servers = await Promise.all(Array.from({ length: 4 }, async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}));
const [hubPort, manager, consolePort, watchdog] = servers.map(server => server.address().port);
await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
const env = { ...process.env, AGENT_AUTOLOOP_HOME: home, AGENT_AUTOLOOP_RULES: join(home, "rules.json"),
  AUTOLOOP_SERVICE_PORT: String(manager), AUTOLOOP_CONSOLE_PORT: String(consolePort),
  AUTOLOOP_WATCHDOG_PORT: String(watchdog), AUTOLOOP_HUB_URL: "", AUTOLOOP_ROUTER_ENABLED: "false",
  AUTOLOOP_EVENT_ROUTES: "", AUTOLOOP_BACKUP_PASSPHRASE: "isolated RC2 verification phrase" };
async function call(checkout, ...args) {
  const child = spawn(process.execPath, args, { cwd: checkout, env, stdio: ["ignore","pipe","pipe"] });
  let out = "", err = "";
  child.stdout.on("data", data => { out += data; });
  child.stderr.on("data", data => { err += data; });
  const [code] = await once(child, "close");
  return { code, out, err };
}
const cli = (checkout, ...args) => call(checkout, "services/main.ts", ...args);
async function pass(checkout, ...args) {
  const result = await cli(checkout, ...args);
  assert.equal(result.code, 0, result.err + result.out);
  return JSON.parse(result.out.slice(result.out.lastIndexOf("\n{") + 1));
}
let active = root;
try {
  const init = await call(root, "scripts/hub.ts", "init", "--no-service", "--command", "node --version", "--port", String(hubPort));
  assert.equal(init.code, 0, init.err);
  for (const file of ["config.json", "rules.json"]) {
    const path = join(home, file);
    const value = JSON.parse(await readFile(path, "utf8"));
    value.channels = {};
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  }
  const config = JSON.parse(await readFile(join(home,"config.json"),"utf8"));
  await pass(root, "start");
  const before = await pass(root, "status");
  async function checkout(name) {
    const target = join(temp, name);
    await mkdir(target);
    for (const path of ["package.json", "dist", "services", "server", "scripts", "shared", "watchdog", "agent-autoloop"]) {
      await cp(join(root,path), join(target,path), { recursive:true, filter: path => !path.includes("/agent-autoloop/node_modules") });
    }
    await symlink(join(root,"node_modules"),join(target,"node_modules"),"junction");
    return target;
  }
  const target = await checkout("target");
  await pass(root,"upgrade",target,join(temp,"complete"));
  active = target;
  const next = await pass(active,"status");
  assert.equal(next.maintenance,"normal");
  assert.ok(next.hub.sequence >= before.hub.sequence);
  const broken = await checkout("failed-target");
  await writeFile(join(broken,"server","main.ts"), 'process.exit(1);');
  const failed = await cli(active,"upgrade",broken,join(temp,"rejected"));
  assert.notEqual(failed.code,0);
  assert.match(failed.err,/人工核对/);
  const live = await pass(active,"status");
  assert.equal(live.maintenance,"frozen");
  assert.equal(live.upgrade,"needs_review");
  assert.ok(live.components.some(item => item.name === "console" && item.health === "ready"));
  console.log("PASS real managed upgrade and partial target failure; old Console recovered with execution still frozen");
} finally {
  await cli(active,"shutdown").catch(() => {});
  await rm(temp,{recursive:true,force:true,maxRetries:5});
}
