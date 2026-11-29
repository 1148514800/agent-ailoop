import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, extname, join } from "node:path";
import { chromium } from "playwright";

const sandbox = await mkdtemp(join(tmpdir(), "autoloop-browser-ai-"));
const workspace = join(sandbox, "配置测试项目");
const home = join(sandbox, "hub");
const bin = join(sandbox, "bin");
const configRoot = join(sandbox, "console");
const output = process.env.AUTOLOOP_TEST_SCREENSHOTS || join(import.meta.dirname, "../docs/screenshots");
const secret = "isolated-browser-model-key";
let browser, consoleApp, hub, model, runtime;

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

try {
  for (const directory of [workspace, home, bin, configRoot]) await mkdir(directory);
  process.env.AGENT_AUTOLOOP_HOME = home;
  process.env.AGENT_AUTOLOOP_RULES = join(home, "rules.json");
  process.env.AUTOLOOP_HUB_URL = "";
  process.env.PATH = bin + delimiter + process.env.PATH;
  for (const variable of ["ENABLED", "BASE_URL", "API_KEY", "MODEL"]) delete process.env["AUTOLOOP_ROUTER_" + variable];

  // Route CLI detection to a disposable stand-in even if the host has signed-in tools.
  const fake = join(bin, "fake.cjs");
  await writeFile(fake, 'console.log(process.argv.includes("--version") ? "codex 1.2.3" : "--json --model --sandbox");');
  for (const name of ["codex", "dsh", "claude"]) {
    if (process.platform === "win32") await writeFile(join(bin, name + ".cmd"), '@ECHO off\r\nnode "%~dp0\\fake.cjs" %*\r\n');
    else {
      const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
      await writeFile(join(bin, name), "#!/bin/sh\nexec " + quote(process.execPath) + " " + quote(fake) + ' "$@"\n', { mode: 0o700 });
    }
  }
  if (process.platform !== "win32") {
    const shell = join(bin, "fixture-shell");
    await writeFile(shell, '#!/bin/sh\nexec /bin/sh -c "$2"\n', { mode: 0o700 });
    process.env.SHELL = shell;
  }

  await writeFile(process.env.AGENT_AUTOLOOP_RULES, JSON.stringify({
    timezone: "Asia/Shanghai", sources: { local: { name: "本地" } }, agents: {}, channels: {}, rules: [],
  }));
  runtime = await import("../agent-autoloop/host/runtime.ts");
  const { serve } = await import("../agent-autoloop/host/http.ts");
  const { hubClient } = await import("../agent-autoloop/protocol/client.ts");
  const { createConsole } = await import("../server/proxy.ts");
  const { createRouter } = await import("../server/router-dispatch.ts");
  const { createRouterSettings } = await import("../server/router-settings.ts");
  const { localRouterConfig, localRouterKey } = await import("../server/router.ts");
  const { loadHub } = await import("../server/hub.ts");
  const owner = runtime.addKey("owner", "owner");
  const workerKey = runtime.addKey("worker", "browser-worker");
  const source = runtime.addKey("source", "local");
  hub = serve(0, "127.0.0.1");
  await once(hub, "listening");
  const hubUrl = "http://127.0.0.1:" + hub.address().port;
  const worker = hubClient(hubUrl, workerKey);
  await writeFile(join(home, "config.json"), JSON.stringify({
    url: hubUrl, owner, worker: { name: "browser-worker", key: workerKey }, source: { name: "local", key: source },
  }), { mode: 0o600 });

  const calls = [];
  let denyModel = false;
  model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.headers.authorization !== "Bearer " + secret || body.model === "denied-model" || denyModel) {
      res.writeHead(403).end("fixture provider error");
      return;
    }
    const message = body.messages.at(-1).content;
    calls.push({ model: body.model, message });
    const content = message.includes("调整项目") ?
      { action: "execute", needs_plan: false, answer: "", requirements: { type: "coding", tools: [], complexity: "simple" } } :
      { action: "reply", needs_plan: false, answer: message.includes("1 加 1") ? "2" : "你好！已用新模型回复。" };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
  });
  const modelAddress = await listen(model);
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
  const router = createRouter({ config: () => localRouterConfig(configRoot), modelKey: () => localRouterKey(configRoot), loadHub });
  consoleApp = createConsole({ loadHub, router, routerSettings: createRouterSettings(configRoot),
    pickFolder: async () => workspace,
    async frontend(req, res) {
      const name = req.url === "/" ? "index.html" : req.url.slice(1);
      if (!/^(?:index\.html|mark\.svg|assets\/[\w-]+\.(?:js|css))$/.test(name)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { "content-type": types[extname(name)] }).end(await readFile(join(import.meta.dirname, "../dist", name)));
    },
  });
  const address = await listen(consoleApp);
  browser = await chromium.launch(process.env.AUTOLOOP_BROWSER_CHANNEL ? { channel: process.env.AUTOLOOP_BROWSER_CHANNEL } : {});
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(15_000);
  const shot = async (target, label) => {
    assert.equal(await target.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (process.argv.includes("--screenshots")) {
      await mkdir(output, { recursive: true });
      await target.screenshot({
        path: join(output, "v0.4.8-" + label + ".png"), animations: "disabled", fullPage: true,
        mask: [target.locator('input[type="password"]:not(:placeholder-shown)')], maskColor: "#62636e",
      });
    }
  };
  const status = (target, name) => target.locator(".topbar").getByText(name, { exact: true });
  const button = (target, name) => target.getByRole("button", { name, exact: true });
  const guide = page.getByRole("dialog", { name: "首次使用引导" });
  await page.goto(address);
  await guide.getByText("AI 未启用", { exact: true }).waitFor();
  await shot(page, "first-use");
  await button(guide, "稍后继续").click();
  await status(page, "需要配置").waitFor();
  await status(page, "需要配置").click();
  await page.getByRole("heading", { name: "AI 连接", exact: true }).waitFor();
  await shot(page, "unconfigured");
  await button(page, "配置 AI").click();
  await shot(page, "connection-form");
  await page.getByLabel("API Base URL").fill(modelAddress + "/v1");
  await page.getByLabel("模型 ID").fill("denied-model");
  await page.getByLabel("API Key").fill(secret);
  await button(page, "测试连接").click();
  await page.getByText("API Key 无效，或没有使用该模型的权限。").waitFor();
  assert.equal((await hubClient(hubUrl, owner).state()).runs.length, 0);
  await shot(page, "connection-failed");
  await button(page, "取消").click();

  await button(page, "打开首次使用引导").click();
  await guide.getByLabel("API Base URL").fill(modelAddress + "/v1");
  await guide.getByLabel("模型 ID").fill("fixture-model");
  await guide.getByLabel("API Key").fill(secret);
  await button(guide, "测试并保存").click();
  await button(guide, "扫描本机助手").click();
  const codex = guide.locator("li").filter({ has: page.getByText("Codex", { exact: true }) });
  await button(codex, "添加助手").click();
  await guide.getByLabel("助手名称").fill("验收助手");
  await button(guide, "保存助手").click();
  await button(guide, "添加项目").click();
  const projectDialog = page.getByRole("dialog", { name: "添加项目" });
  await projectDialog.getByLabel("项目名称").fill("配置验收项目");
  const picked = page.waitForResponse((response) => response.url().endsWith("/pick-folder"));
  await button(projectDialog, "浏览文件夹").click();
  await picked;
  await page.waitForFunction((value) => [...document.querySelectorAll("dialog input")].some((input) => input.value === value), workspace);
  await projectDialog.getByLabel("执行助手").locator("option[value='codex-local']").waitFor({ state: "attached" });
  await button(projectDialog, "保存项目").click();
  await button(guide, "开始使用").click();
  await status(page, "已配置，待验证").waitFor(); // The registered assistant has not polled.
  await worker.work({ claim: "browser-heartbeat", wait: 0, running: [], capacity: true });
  await button(page, "刷新状态").click();
  await status(page, "可以使用").waitFor();

  assert.equal((await hubClient(hubUrl, owner).state()).runs.length, 0);
  const snapshot = await page.evaluate(async () => {
    const res = await fetch("/api/router/config");
    return res.json();
  });
  assert.equal(snapshot.connection, "verified");
  assert.equal(snapshot.hasApiKey, true);
  assert.ok(!JSON.stringify(snapshot).includes(secret));
  assert.equal(await page.evaluate(() => JSON.stringify({ localStorage, sessionStorage })).then((text) => text.includes(secret)), false);

  await status(page, "可以使用").click();
  await page.getByText("连接已验证", { exact: true }).waitFor();
  await shot(page, "configured-dark");
  await button(page, "切换浅色主题").click();
  await shot(page, "configured");
  await button(page, "更换模型").click();
  denyModel = true;
  await button(page, "测试连接").click();
  await status(page, "AI 连接失败").waitFor();
  denyModel = false;
  await button(page, "测试连接").click();
  await status(page, "可以使用").waitFor();
  assert.equal(await page.getByLabel("API Key").inputValue(), "");
  await page.getByLabel("模型 ID").fill("updated-model");
  await shot(page, "change-model");
  await button(page, "测试并保存").click();
  await page.getByText("连接测试通过，配置已生效。").waitFor();
  assert.equal(await page.getByLabel("API Key").count(), 0);
  await button(page, "新建任务").click();
  const composer = page.getByLabel("消息");
  await composer.fill("你好");
  await button(page, "发送").click();
  await page.getByText("你好！已用新模型回复。").waitFor();
  assert.equal(calls.at(-1).model, "updated-model");

  for (const [id, receipt, title] of [
    ["summary", { summary: "摘要示例" }, "任务摘要"],
    ["details", { summary: "摘要示例", detail: "## 检查报告\n\n| 项目 | 结果 |\n| --- | --- |\n| 验证 | 通过 |" }, "详细结果"],
    ["empty", {}, "暂无可用结果。"],
  ]) {
    await button(page, "新建任务").click();
    await composer.fill("调整项目 " + id);
    await button(page, "发送").click();
    await page.getByText("等待执行", { exact: true }).waitFor();
    const { job } = await worker.work({ claim: "browser-" + id, wait: 0, running: [], capacity: true });
    assert.ok(job);
    await worker.result(job.run, job.token, { outcome: "done", ...receipt });
    if (id === "empty") await page.getByText(title, { exact: true }).waitFor();
    else await page.getByRole("heading", { name: title, exact: true }).waitFor();
    if (id === "details") await page.getByRole("cell", { name: "通过", exact: true }).waitFor();
  }

  await button(page, "切换高级模式").click();
  await page.getByRole("navigation").getByRole("link", { name: "运行设置" }).click();
  await page.getByRole("heading", { name: "AI 连接", exact: true }).waitFor();
  await button(page, "更换模型").waitFor();

  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await phone.goto(address + "#settings");
  await button(phone, "更换模型").click();
  await phone.getByLabel("模型 ID").waitFor();
  await shot(phone, "mobile");
  console.log("通过。Chromium 验证首次引导、配置热更新、连接状态、任务结果和移动布局。");
} finally {
  await browser?.close();
  for (const server of [consoleApp, model, hub]) {
    if (!server?.listening) continue;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  runtime?.db.close();
  await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
