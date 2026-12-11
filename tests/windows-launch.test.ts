// Exercise real detached Windows processes and the bundled Hub with synthetic npm and Agent CLIs.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { copyFile, cp, link, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { POWERSHELL } from "../agent-autoloop/host/command.ts";
import { hubClient } from "../agent-autoloop/protocol/client.ts";
import type { State } from "../shared/types.ts";

const root = join(import.meta.dirname, "..");
const windows = process.platform === "win32";
const testOptions = { skip: !windows, timeout: 150_000 };

async function listen(reply: RequestListener = (_req, res) => { res.end("external"); }) {
  const server = createServer(reply);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: (server.address() as AddressInfo).port, close: async () => {
    const done = once(server, "close");
    server.close();
    server.closeAllConnections();
    await done;
  } };
}

async function freePort() {
  const socket = await listen();
  await socket.close();
  return socket.port;
}

async function fixture(t: TestContext) {
  const fsRoot = await mkdtemp(join(tmpdir(), "autoloop-"));
  const workspace = join(fsRoot, "中文 checkout");
  const home = join(fsRoot, "数据 directory");
  const appdata = join(fsRoot, "Roaming");
  const local = join(fsRoot, "Local");
  const bin = join(appdata, "npm");
  const commandLog = join(fsRoot, "npm.log");
  const hubPort = await freePort();
  const webPort = await freePort();
  const url = (port: number) => "http://127.0.0.1:" + port;
  const logfileRoot = join(local, "Agent Autoloop", "Logs");
  for (const dir of [workspace, home, bin, local]) await mkdir(dir, { recursive: true });
  // The launcher puts the selected Node directory first to prefer its bundled npm.
  // Keep the fixture's node.exe and npm shim together so CI never installs real dependencies.
  const node = join(bin, "node.exe");
  await link(process.execPath, node).catch(() => copyFile(process.execPath, node));
  for (const item of ["scripts", "server", "shared", "watchdog", "services", "src", "public", "package.json", "package-lock.json", "index.html",
    "tsconfig.json", "启动控制台.bat", "agent-autoloop/bin", "agent-autoloop/cli", "agent-autoloop/host", "agent-autoloop/kernel",
    "agent-autoloop/worker", "agent-autoloop/protocol", "agent-autoloop/plugins"]) {
    await cp(join(root, item), join(workspace, item), { recursive: true });
  }
  await writeFile(join(bin, "npm.cmd"), '@ECHO off\r\nnode "%~dp0\\npm-fixture.cjs" %*\r\n');
  await writeFile(join(bin, "npm-fixture.cjs"), `
    const { mkdirSync, writeFileSync, appendFileSync, cpSync } = require("node:fs");
    const a = process.argv[2];
    if (a === "--version") { console.log("11.0.0"); process.exit(0); }
    if (a === "prefix") { console.log(__dirname); process.exit(0); }
    appendFileSync(${JSON.stringify(commandLog)}, a + "\\n");
    if (process.env.TEST_NPM_FAIL === a) { console.error("npm error code TEST_FAILURE"); process.exit(4); }
    if (a === "ci") {
      mkdirSync("node_modules/vite/bin", { recursive: true });
      writeFileSync("node_modules/vite/bin/vite.js", "");
      writeFileSync("node_modules/.package-lock.json", "{}");
      cpSync(${JSON.stringify(join(root, "node_modules", "yaml"))}, "node_modules/yaml", { recursive: true });
    } else if (a === "run") {
      mkdirSync("dist/assets", { recursive: true });
      writeFileSync("dist/index.html", '<title>Autoloop</title><script src="/assets/mock.js"></script>');
      writeFileSync("dist/assets/mock.js", "console.log('made it');");
    } else process.exit(1);
  `);
  await writeFile(join(bin, "test-agent.cmd"), '@ECHO off\r\nnode "%~dp0\\agent-fixture.cjs" %*\r\n');
  await writeFile(join(bin, "agent-fixture.cjs"), `
    const expected = "检查中文目录";
    if (!process.argv[2]?.includes(expected)) throw new Error("missing Unicode prompt: " + process.argv[2]);
    // The Hub summary uses the first line of a multiline response.
    process.stdout.write("模拟执行 " + process.cwd() + " " + expected);
  `);
  const path = [bin, join(process.env.SystemRoot!, "System32")].join(delimiter);
  const env = { ...process.env, LOCALAPPDATA: local, APPDATA: appdata, PATH: path, npm_config_prefix: "",
    AUTOLOOP_ROUTER_ENABLED: "false", AGENT_AUTOLOOP_HOME: home, AGENT_AUTOLOOP_RULES: join(home, "rules.json"),
    AUTOLOOP_CONSOLE_PORT: String(webPort), AUTOLOOP_HUB_URL: "", AUTOLOOP_OPEN_BROWSER: "0" };
  async function run(action: "start" | "stop", input = "", extra = {}) {
    const logPath = join(fsRoot, "launcher-" + randomUUID() + ".log");
    const log = await open(logPath, "wx");
    try {
      // Detached services must not keep the test waiting for an inherited stdout pipe to close.
      const child = spawn(POWERSHELL, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(workspace, "scripts", "windows-launch.ps1"), action], {
        cwd: fsRoot, env: { ...env, ...extra }, windowsHide: true, stdio: ["pipe", log.fd, log.fd],
      });
      const exited = once(child, "exit", { signal: AbortSignal.timeout(55_000) });
      child.stdin?.on("error", () => {}); // A failed launcher can exit before consuming the input.
      child.stdin?.end(input);
      try {
        const [code, signal] = await exited;
        const out = await readFile(logPath, "utf8");
        assert.equal(signal, null, out);
        return { out, code: Number(code) };
      } catch (error) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        throw new Error("Windows launcher " + action + " did not complete: " + await readFile(logPath, "utf8"), { cause: error });
      }
    } finally { await log.close(); }
  }
  const start = (input = "", extra = {}) => run("start", input, extra);
  const batchStart = () => new Promise<string>((resolve, reject) => {
    const cmd = join(process.env.SystemRoot!, "System32", "cmd.exe");
    const script = join(workspace, "启动控制台.bat");
    execFile(cmd, ["/d", "/s", "/c", '""' + script + '" < nul"'], {
      cwd: fsRoot, env, windowsHide: true, windowsVerbatimArguments: true, timeout: 30_000,
    }, (error, stdout, stderr) => error ? reject(new Error(stdout + stderr, { cause: error })) : resolve(stdout));
  });
  const stop = () => run("stop");
  async function record(role: string) {
    const folder = (await readdir(logfileRoot)).find((name) => name.startsWith(role + "-"));
    assert.ok(folder);
    const file = join(logfileRoot, folder, "process.json");
    return { file, value: JSON.parse(await readFile(file, "utf8")) };
  }
  t.after(async () => {
    const stopped = await stop();
    assert.equal(stopped.code, 0, stopped.out);
    await rm(fsRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  return { start, stop, batchStart, record, home, workspace, webPort, hubPort, url, env, bin, commandLog,
    config: join(home, "config.json"), rules: join(home, "rules.json"),
    firstInput: "4\r\ntest-agent {prompt}\r\n" + hubPort + "\r\n" };
}

test("Windows first and concurrent double start, worker Unicode, clean stop and durable restart", testOptions, async (t) => {
  const f = await fixture(t);
  const launched = await Promise.all([f.start(f.firstInput), f.start(f.firstInput)]);
  for (const result of launched) assert.equal(result.code, 0, result.out);
  assert.equal(launched.filter((result) => result.out.includes("首次配置中台")).length, 1);
  assert.match(await f.batchStart(), /127\.0\.0\.1/);
  assert.equal(await readFile(f.commandLog, "utf8"), "ci\nrun\n");
  const configText = await readFile(f.config, "utf8");
  const initial = JSON.parse(configText);
  const rulesText = await readFile(f.rules, "utf8");
  const ws = join(f.workspace, "实际 执行目录");
  await mkdir(ws);
  const rules = JSON.parse(rulesText);
  rules.rules.push({ name: "unicode-test", when: { source: "local", types: ["test.unicode"] },
    to: "agent", prompt: "检查中文目录", cwd: ws });
  const owner = hubClient(f.url(f.hubPort), initial.owner);
  const state = (): Promise<State> => owner.state();
  const source = hubClient(f.url(f.hubPort), initial.source.key);
  const revision = (await state()).rulesRevision;
  await writeFile(f.rules, JSON.stringify(rules));
  const event = { id: "windows-launch", type: "test.unicode", subject: "windows-launch", summary: "中文" };
  for (let n = 0; n < 60; n++) {
    if ((await state()).rulesRevision !== revision) break;
    await wait(200);
  }
  await source.event(event);
  let completed = false;
  for (let n = 0; n < 60; n++) {
    const run = (await state()).runs.find((run) => run.rule === "unicode-test" && run.state === "done");
    if (run) {
      assert.match(run.summary ?? "", /模拟执行.*实际 执行目录.*检查中文目录/s);
      completed = true;
      break;
    }
    await wait(200);
  }
  assert.ok(completed, "the synthetic CLI ran in the requested workspace");
  const oldConsole = (await f.record("console")).value;
  process.kill(oldConsole.pid);
  for (let i = 0; i < 50; i++) {
    try { process.kill(oldConsole.pid, 0); }
    catch { break; }
    await wait(100);
  }
  const recovered = await f.start();
  assert.equal(recovered.code, 0, recovered.out);
  assert.notEqual((await f.record("console")).value.nonce, oldConsole.nonce);
  assert.equal(await readFile(f.commandLog, "utf8"), "ci\nrun\n");
  const stopped = await f.stop();
  assert.equal(stopped.code, 0, stopped.out);
  assert.match(stopped.out, /Web 控制台已关闭/);
  assert.match(stopped.out, /中台已关闭/);
  assert.equal((await f.stop()).code, 0);
  await assert.rejects(fetch(f.url(f.webPort) + "/api/session"));
  await assert.rejects(fetch(f.url(f.hubPort) + "/healthz"));
  const restart = await f.start();
  assert.equal(restart.code, 0, restart.out);
  assert.equal(await readFile(f.config, "utf8"), configText);
  assert.ok((await state()).runs.some((run) => run.rule === "unicode-test" && run.state === "done"));
});

test("Windows failures report missing or older Node, npm, build and occupied ports", testOptions, async (t) => {
  const f = await fixture(t);
  const unrelated = await listen();
  try {
    const nodeOnly = join(f.home, "Node without npm");
    const isolatedNode = join(nodeOnly, "node.exe");
    await mkdir(nodeOnly);
    await link(process.execPath, isolatedNode).catch(() => copyFile(process.execPath, isolatedNode));
    const oldNode = process.env.AUTOLOOP_TEST_OLD_NODE_DIR;
    if (oldNode) {
      const old = await f.start("", { PATH: oldNode });
      assert.equal(old.code, 1, old.out);
      assert.match(old.out, /Install Node.js 24 or later/);
    }
    for (const [options, reason] of [
      [{ PATH: "", npm_config_prefix: "" }, /Node\.js was not found/],
      [{ PATH: join(f.workspace, "not-on-path"), APPDATA: join(f.home, "empty") }, /Node\.js was not found/],
      [{ PATH: nodeOnly, APPDATA: join(f.home, "empty") }, /未找到 npm/],
      [{ AUTOLOOP_CONSOLE_PORT: String(unrelated.port) }, /端口.*占用/],
      [{ TEST_NPM_FAIL: "ci" }, /安装控制台依赖失败/],
      [{ TEST_NPM_FAIL: "run" }, /构建控制台失败/],
    ] as const) {
      const result = await f.start("TEST_NPM_FAIL" in options && options.TEST_NPM_FAIL === "ci" ? f.firstInput : "", options);
      assert.equal(result.code, 1, result.out);
      assert.match(result.out, reason);
    }
    assert.equal((await fetch(f.url(unrelated.port))).ok, true);
    const config = JSON.parse(await readFile(f.config, "utf8"));
    config.hub.listen = "127.0.0.1:" + unrelated.port;
    config.url = f.url(unrelated.port);
    await writeFile(f.config, JSON.stringify(config));
    const conflict = await f.start();
    assert.equal(conflict.code, 1, conflict.out);
    assert.match(conflict.out, /中台端口.*其他服务/);
  } finally { await unrelated.close(); }
});

test("Windows stop refuses corrupt records and does not terminate reused PID or external Hub", testOptions, async (t) => {
  const f = await fixture(t);
  const hub = join(f.workspace, "agent-autoloop", "bin", "agent-autoloop.ts");
  const init = spawn(process.execPath, [hub, "init", "--no-service", "--command", "test-agent {prompt}", "--port", String(f.hubPort)],
    { cwd: f.workspace, env: f.env, windowsHide: true, stdio: "ignore" });
  assert.deepEqual(await once(init, "exit"), [0, null]);
  const external = spawn(process.execPath, [hub, "up"], { cwd: f.workspace, env: f.env, windowsHide: true, stdio: "ignore" });
  external.on("error", () => {});
  const exit = once(external, "exit");
  const health = f.url(f.hubPort) + "/healthz";
  const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });
  unrelated.on("error", () => {});
  try {
    for (let i = 0; i < 50; i++) {
      if (await fetch(health).then((res) => res.ok, () => false)) break;
      await wait(200);
    }
    assert.equal((await fetch(health)).ok, true);
    const started = await f.start();
    assert.equal(started.code, 0, started.out);
    assert.match(started.out, /复用已运行的中台/);
    const { file, value } = await f.record("console");
    await writeFile(file, "{broken");
    let result = await f.stop();
    assert.equal(result.code, 1);
    assert.match(result.out, /进程记录损坏/);
    assert.equal((await fetch(f.url(f.webPort) + "/api/session", { method: "HEAD" })).status, 204);
    try {
      await writeFile(file, JSON.stringify({ ...value, pid: unrelated.pid }));
      result = await f.stop();
      assert.equal(result.code, 0, result.out);
      assert.match(result.out, /身份已变更/);
      process.kill(unrelated.pid!, 0);
      assert.equal((await fetch(health)).ok, true);
      assert.equal((await fetch(f.url(f.webPort) + "/api/session", { method: "HEAD" })).status, 204);
    } finally {
      await writeFile(file, JSON.stringify(value));
      await f.stop();
    }
  } finally {
    if (unrelated.exitCode === null) {
      const gone = once(unrelated, "exit");
      unrelated.kill();
      await gone;
    }
    if (external.exitCode === null) external.kill();
    await exit;
  }
});

test("managed Node child waits for its record and exits through the normal handler only", { timeout: 11_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "autoloop-child "));
  const nonce = "12345678-abcd-abcd-abcd-123456789012";
  const preload = pathToFileURL(join(root, "scripts", "windows-service-child.ts")).href + "#autoloop-" + nonce;
  const child = spawn(process.execPath, ["--import", preload, "-e",
    'process.on("SIGTERM", () => process.exit(17)); console.log("ready %s", process.env.FIXTURE_API_KEY); setInterval(() => {}, 1000)'],
    { env: { ...process.env, AUTOLOOP_WINDOWS_CONTROL_DIR: dir, FIXTURE_API_KEY: "fixture-key-must-not-appear" }, stdio: ["ignore", "pipe", "inherit"] });
  try {
    let ready = false;
    const output = once(child.stdout, "data").then(([chunk]) => { ready = true; return String(chunk); });
    await wait(350);
    assert.equal(ready, false);
    await writeFile(join(dir, nonce + ".start"), "");
    assert.match(await output, /^ready \[已隐藏\]/);
    const stopped = once(child, "exit");
    await writeFile(join(dir, nonce + ".stop"), "");
    assert.deepEqual(await stopped, [17, null]);
  } finally {
    if (child.exitCode === null) {
      const gone = once(child, "exit");
      child.kill("SIGKILL");
      await gone;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("Windows scanner distinguishes CLI files, available flags and verified runs", testOptions, async () => {
  const folder = await mkdtemp(join(tmpdir(), "CLI 工具 "));
  const appdata = join(folder, "Roaming");
  const bin = join(appdata, "npm");
  await mkdir(bin, { recursive: true });
  const claude = join(folder, "claude.exe");
  try {
    await link(process.execPath, claude).catch(() => copyFile(process.execPath, claude));
    await writeFile(join(bin, "codex.cmd"), '@ECHO off\r\nnode "%~dp0\\mock-codex.cjs" %*\r\n');
    await writeFile(join(bin, "mock-codex.cjs"),
      'console.log(process.argv[2] === "--version" ? "codex 1.2.3" : "--json --model --sandbox");');
    await writeFile(join(bin, "dsh.ps1"),
      'if ($args[0] -eq "--version") { "dsh 0.2.2" } else { "--json --approval-policy --permission-mode --session-id" }');
    const scanner = pathToFileURL(join(root, "server", "local-agents.ts")).href;
    const program = "const { scanAgents } = await import(" + JSON.stringify(scanner) + ");" +
      'console.log(JSON.stringify(await scanAgents({agents:{}}, "fixture", AbortSignal.timeout(12000), new Set())));';
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", program], {
      env: { ...process.env, APPDATA: appdata, npm_config_prefix: "", USERPROFILE: folder, PATH: folder, PSExecutionPolicyPreference: "Bypass" },
      windowsHide: true, timeout: 20_000,
    });
    const { agents } = JSON.parse(stdout);
    for (const [kind, filename] of [["codex", "codex.cmd"], ["dsh", "dsh.ps1"]]) {
      const agent = agents.find((item: { kind: string }) => item.kind === kind);
      assert.equal(agent.program, join(bin, filename));
      assert.equal(agent.adapter, true);
      assert.equal(agent.executionVerified, false);
      assert.ok(agent.capabilities.length > 0);
    }
    const found = agents.find((item: { kind: string }) => item.kind === "claude");
    assert.equal(found.program, claude);
    assert.equal(found.adapter, false);
    assert.ok(found.reason);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
