import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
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
  process.env.DSH_HOME = join(sandbox, "dsh");
  const profile = join(process.env.DSH_HOME, "profiles", "desktop");
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, "cordis.patch.yml"), JSON.stringify([{ id: "llm-pi-ai", config: { providers: {
    demo: { api: "openai-completions", baseURL: "http://gateway.invalid:8000/v1", apiKeyEnv: "DEMO_KEY",
      models: [{ id: "demo-model", reasoningEfforts: { low: "low", high: "high" } }] }
  } } }]));
  const headless = join(process.env.DSH_HOME, "profiles", "headless");
  await mkdir(headless, { recursive: true });
  await writeFile(join(headless, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["@deepseek-ai/dsh-headless"] } } }));
  const fixtureKey = "isolated-dsh-fixture-key";
  await writeFile(join(process.env.DSH_HOME, ".credentials.yaml"), JSON.stringify({ version: 1, refs: { DEMO_KEY: fixtureKey }, records: {
    "deepseek-account-platform/default": { kind: "grant", payload: { version: 1, issuer: "https://platform.deepseek.com", token: "fixture-login" } },
  } }), { mode: 0o600 });
  const fake = join(bin, "fake.cjs");
  await copyFile(join(import.meta.dirname, "../tests/fixtures/agy.cjs"), join(bin, "agy.cjs"));
  await writeFile(fake, 'console.log(process.argv.includes("--version") ? "codex 1.2.3" : "--json --model --sandbox --approval-policy --permission-mode --session-id");');
  for (const name of ["codex", "dsh", "claude", "agy"]) {
    const entry = name === "agy" ? "agy.cjs" : "fake.cjs";
    if (process.platform === "win32") await writeFile(join(bin, name + ".cmd"), '@ECHO off\r\nnode "%~dp0\\' + entry + '" %*\r\n');
    else {
      const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
      await writeFile(join(bin, name), "#!/bin/sh\nexec " + quote(process.execPath) + " " + quote(join(bin, entry)) + ' "$@"\n', { mode: 0o700 });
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
  const shot = async (target, label, version = "v0.4.8") => {
    assert.equal(await target.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (process.argv.includes("--screenshots")) {
      await mkdir(output, { recursive: true });
      await target.screenshot({
        path: join(output, version + "-" + label + ".png"), animations: "disabled", fullPage: true,
        mask: [target.locator('input[type="password"]:not(:placeholder-shown)')], maskColor: "#62636e",
      });
    }
  };
  const status = (target, name) => target.locator(".topbar").getByText(name, { exact: true });
  const button = (target, name) => target.getByRole("button", { name, exact: true });
  const guide = page.getByRole("dialog", { name: "首次使用引导" });
  const discovery = page.waitForResponse(response => response.url().endsWith("/agents/discover"));
  await page.goto(address + "#router?independent=1");
  const scan = await (await discovery).json();
  assert.equal(scan.needsApproval, true);
  assert.deepEqual(scan.added.sort(), ["Codex", "DeepSeek Harness"]);
  const before = JSON.parse(await readFile(process.env.AGENT_AUTOLOOP_RULES, "utf8")).agents;
  assert.equal(before["codex-local"].access, "read");
  assert.equal(before["dsh-local"].access, "read");
  assert.equal(before["antigravity-local"], undefined);
  await guide.getByText("AI 未启用", { exact: true }).waitFor();
  await shot(page, "first-use");
  await button(guide, "稍后继续").click();
  await status(page, "需要配置").waitFor();
  await status(page, "需要配置").click();
  await page.getByRole("heading", { name: "AI 连接", exact: true }).waitFor();
  await shot(page, "unconfigured");
  await button(page, "配置 AI").click();
  await shot(page, "connection-form");
  const addressInput = page.getByLabel("API Base URL");
  const warning = page.getByText(/HTTP 会明文传输/);
  await addressInput.fill("http://192.168.1.20:8000/v1");
  await warning.waitFor();
  await addressInput.fill("https://model.example/v1");
  assert.equal(await warning.count(), 0);
  await addressInput.fill(modelAddress + "/v1");
  assert.equal(await warning.count(), 0);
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
  await guide.getByRole("button", { name: /2 添加执行助手/ }).click();
  await guide.getByText("已添加 2 个助手").waitFor();
  await button(guide, "编辑 Codex").click();
  await guide.getByLabel("执行权限").selectOption("edit");
  await shot(page, "edit-assistant");
  await guide.getByLabel("模型 ID", { exact: true }).selectOption("!custom");
  await guide.getByLabel("自定义模型 ID", { exact: true }).fill("fixture-codex");
  await guide.getByLabel("思考强度", { exact: true }).selectOption("high");
  const editResponse = page.waitForResponse(response => response.url().endsWith("/router/agents"));
  await button(guide, "保存修改").click();
  const edited = await editResponse;
  assert.ok(edited.ok());
  await guide.getByText(/已更新「Codex」/).waitFor();
  const stale = await page.request.post(edited.url(), { data: edited.request().postDataJSON(),
    headers: { origin: address, "x-console-csrf": edited.request().headers()["x-console-csrf"] } });
  assert.equal(stale.status(), 409);
  await button(guide, "下一步").click();
  await button(guide, "添加项目").click();
  const projectDialog = page.getByRole("dialog", { name: "添加项目" });
  await projectDialog.getByLabel("项目名称").fill("配置验收项目");
  const picked = page.waitForResponse((response) => response.url().endsWith("/pick-folder"));
  await button(projectDialog, "浏览文件夹").click();
  await picked;
  await page.waitForFunction((value) => [...document.querySelectorAll("dialog input")].some((input) => input.value === value), workspace);
  await projectDialog.getByLabel("执行助手").locator("option[value='codex-local']").waitFor({ state: "attached" });
  await projectDialog.getByLabel("执行助手").selectOption("codex-local");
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
  const saved = page.locator(".saved-agent").filter({ hasText: "Codex" });
  await saved.getByText("在线", { exact: true }).waitFor();
  await saved.getByText(/fixture-codex.*high/).waitFor();
  assert.equal(await page.locator(".agent-setup").getByRole("button", { name: /添加项目/ }).count(), 0);
  const scanResponse = page.waitForResponse(response => response.url().endsWith("/agents/scan"));
  await button(page, "扫描本机助手").click();
  const scanned = (await (await scanResponse).json()).agents.filter(agent => agent.kind === "codex");
  assert.equal(scanned.length, 1);
  assert.deepEqual(scanned[0].registered, ["codex-local"]);
  await page.getByText("扫描结果", { exact: true }).waitFor();
  assert.equal(await page.locator(".agent-setup .summary-list li").filter({ hasText: /codex/i }).count(), 0);
  const duplicate = await page.request.post(edited.url(), {
    data: { name: "  cODeX  ", kind: "codex", worker: before["codex-local"].worker, access: "read" },
    headers: { origin: address, "x-console-csrf": edited.request().headers()["x-console-csrf"] },
  });
  assert.equal(duplicate.status(), 409);
  assert.match((await duplicate.json()).error, /同名助手/);
  assert.equal(Object.keys(JSON.parse(await readFile(process.env.AGENT_AUTOLOOP_RULES, "utf8")).agents).length, 2);
  await button(saved, "编辑 Codex").click();
  await saved.locator("form").waitFor();
  await button(page, "编辑 DeepSeek Harness").click();
  const dsh = page.locator(".saved-agent").filter({ hasText: "DeepSeek Harness" });
  await dsh.locator("form").waitFor();
  assert.equal(await saved.locator("form").count(), 0);
  const agentName = dsh.getByLabel("助手名称");
  assert.equal(await agentName.inputValue(), "DeepSeek Harness");
  await agentName.fill("  cOdEx  ");
  await button(dsh, "保存修改").click();
  await dsh.getByText(/同名助手/).waitFor();
  await button(dsh, "取消").click();
  const priorRules = JSON.parse(await readFile(process.env.AGENT_AUTOLOOP_RULES, "utf8"));
  await button(saved, "编辑 Codex").click();
  await saved.getByLabel("助手名称").fill("  Codex 日常  ");
  await button(saved, "保存修改").click();
  await page.getByText("已更新「Codex 日常」。", { exact: true }).waitFor();
  const renamed = JSON.parse(await readFile(process.env.AGENT_AUTOLOOP_RULES, "utf8"));
  assert.deepEqual(renamed.agents["codex-local"], { ...priorRules.agents["codex-local"], name: "Codex 日常" });
  assert.deepEqual(renamed.rules, priorRules.rules);
  await page.reload();
  await button(page, "编辑 Codex 日常").click();
  assert.equal(await saved.getByLabel("助手名称").inputValue(), "Codex 日常");
  await button(saved, "取消").click();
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
  await page.goto(address + "#router?independent=1");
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
    await page.goto(address + "#router?independent=1");
    await page.reload();
    await composer.fill("调整项目 " + id);
    await button(page, "发送").click();
    await page.getByText("等待执行", { exact: true }).waitFor();
    const { job } = await worker.work({ claim: "browser-" + id, wait: 0, running: [], capacity: true });
    assert.ok(job);
    assert.equal(job.agent.access, "edit");
    assert.deepEqual([job.agent.model, job.agent.effort], ["fixture-codex", "high"]);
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
  await page.getByRole("navigation").getByRole("link", { name: "Agent", exact: true }).click();
  await button(page, "编辑 DeepSeek Harness").click();
  const form = page.locator(".agent-setup form");
  await form.getByLabel("DSH 供应商").selectOption({ label: "desktop · demo" });
  await form.getByText(/HTTP 会明文传输/).waitFor();
  await form.getByLabel("模型 ID").selectOption("demo-model");
  assert.deepEqual(await form.getByLabel("思考强度", { exact: true }).locator("option").allTextContents(), ["使用模型默认设置", "low", "high"]);
  await form.getByLabel("思考强度", { exact: true }).selectOption("low");
  const registered = page.waitForResponse(res => res.url().endsWith("/router/agents"));
  await button(form, "保存修改").click();
  assert.ok(!(await (await registered).text()).includes(fixtureKey));
  await page.getByText(/已更新「DeepSeek Harness」/).waitFor();
  const rulesText = await readFile(process.env.AGENT_AUTOLOOP_RULES, "utf8");
  assert.ok(!rulesText.includes(fixtureKey));
  const assistant = JSON.parse(rulesText).agents["dsh-local"];
  assert.deepEqual([assistant.model, assistant.effort], ["demo-model", "low"]);
  assert.match(assistant.providerRef, /^[a-f0-9]{32}$/);
  await button(page, "编辑 DeepSeek Harness").click();
  assert.equal(await form.getByLabel("模型 ID").inputValue(), "demo-model");
  assert.equal(await form.getByLabel("思考强度",{exact:true}).inputValue(), "low");
  await form.getByLabel("Agent 名称").fill("DSH 自用");
  await form.getByLabel("执行权限").selectOption("edit");
  await button(form, "保存修改").click();
  await page.getByText(/已更新「DSH 自用」/).waitFor();
  const after = JSON.parse(await readFile(process.env.AGENT_AUTOLOOP_RULES, "utf8")).agents;
  assert.equal(after["dsh-local"].providerRef, assistant.providerRef);
  assert.equal(after["dsh-local"].access, "edit");
  assert.equal(after["dsh-local"].name, "DSH 自用");
  const desktopProfile = await readFile(join(profile, "cordis.patch.yml"));
  await rm(join(profile, "cordis.patch.yml"));
  await button(page, "编辑 DSH 自用").click();
  assert.equal(await form.getByLabel("DSH 供应商").inputValue(), "demo");
  assert.equal(await form.getByLabel("模型 ID").inputValue(), "demo-model");
  await form.getByLabel("执行权限").selectOption("read");
  await button(form, "保存修改").click();
  await page.getByText(/已更新「DSH 自用」/).waitFor();
  const preserved = JSON.parse(await readFile(process.env.AGENT_AUTOLOOP_RULES, "utf8")).agents["dsh-local"];
  assert.equal(preserved.providerRef, assistant.providerRef);
  assert.equal(preserved.access, "read");
  await button(page, "编辑 DSH 自用").click();
  await button(form, "更换供应商").click();
  const provider = form.getByLabel("DSH 供应商");
  assert.doesNotMatch(await provider.innerText(), /保留当前配置|继续使用已保存/);
  await provider.selectOption({label: "DeepSeek 官方账号（已检测到登录记录）"});
  await form.getByLabel("模型 ID").selectOption("deepseek-flash");
  assert.deepEqual(await form.getByLabel("思考强度", {exact:true}).locator("option").allTextContents(), ["使用模型默认设置", "off", "low", "high", "max"]);
  await form.getByLabel("思考强度", {exact:true}).selectOption("max");
  await button(form, "保存修改").click();
  await page.getByText(/已更新「DSH 自用」/).waitFor();
  await button(page, "编辑 DSH 自用").click();
  assert.match(await provider.locator("option:checked").innerText(), /DeepSeek 官方账号/);
  assert.equal(await form.getByLabel("模型 ID").inputValue(), "deepseek-flash");
  assert.equal(await form.getByLabel("思考强度", {exact:true}).inputValue(), "max");
  await button(form, "取消").click();
  assert.equal(Object.keys(after).length, 2);
  await button(page, "扫描本机 Agent").click();
  const agyRow = page.locator("li").filter({ hasText: "Google Antigravity" });
  await agyRow.getByText("适配器检查通过", {exact:true}).waitFor();
  await button(agyRow, "添加 Agent").click();
  await page.getByLabel("Agent 名称").fill("Antigravity 验收助手");
  const permission = page.getByLabel("执行权限");
  assert.equal(await permission.inputValue(), "");
  assert.equal(await permission.locator("option[value=read]").count(), 0);
  await permission.selectOption("full");
  await form.getByLabel("Antigravity 模型").selectOption("gemini-3.6-flash-low");
  assert.equal(await form.getByLabel("思考强度").isDisabled(), true);
  await button(page, "注册 Agent").click();
  await agyRow.getByText(/已注册 antigravity-local/).waitFor();
  await shot(page, "agy-registered", "v0.4.9");

  await button(page, "新建任务").click();
  await button(page, "高级选项").click();
  await button(page, "执行方案").click();
  const plan = page.getByRole("dialog", { name: "执行方案" });
  await plan.getByLabel("方案名称").fill("本机 Antigravity 编程");
  await plan.getByLabel("绑定 Agent").selectOption("antigravity-local");
  const modelPicker = plan.getByLabel("Antigravity 模型");
  await modelPicker.selectOption("gemini-3.6-flash-low");
  assert.equal(await plan.getByLabel("思考强度").isDisabled(), true);
  await modelPicker.selectOption("fixture-plain-model");
  await plan.getByLabel("思考强度").selectOption("medium");
  await plan.getByRole("checkbox", { name: "编程", exact: true }).check();
  await plan.getByRole("checkbox", { name: "配置验收项目", exact: true }).check();
  await button(plan, "保存方案").click();
  await plan.getByText("执行方案已保存。").waitFor();
  await shot(page, "agy-plan", "v0.4.9");
  await button(plan, "关闭").click();

  await page.getByRole("navigation").getByRole("link", { name: "Agent", exact: true }).click();
  await button(page, "编辑 Antigravity 验收助手").click();
  await form.getByLabel("Antigravity 模型").selectOption("fixture-plain-model");
  await form.getByLabel("思考强度").selectOption("medium");
  await button(form, "保存修改").click();
  await page.getByText(/已更新「Antigravity 验收助手」/).waitFor();
  await button(page, "新建任务").click();
  const { createWorker } = await import("../agent-autoloop/worker/worker.ts");
  const executor = createWorker({ hub: worker, name: "browser-worker", wait: 0 });
  await composer.fill("调整项目：验证 agy 自动执行方案");
  await button(page, "发送").click();
  await page.getByText("排队中", { exact: true }).waitFor();
  for (let i = 0; i < 100; i++) {
    await executor.tick();
    if (!executor.entries().length) break;
    await sleep(35);
  }
  await page.getByRole("heading", { name: "详细结果", exact: true }).waitFor();
  await page.getByRole("heading", { name: "检查报告", exact: true }).waitFor();
  await page.getByText("中文正文", { exact: true }).waitFor();
  const ownerClient = hubClient(hubUrl, owner);
  const latest = (await ownerClient.state()).runs.find((run) => run.agent === "antigravity-local");
  assert.equal(latest?.state, "done");
  const facts = await ownerClient.why(latest.id);
  assert.ok(facts.flatMap((fact) => fact.changes).some((change) => change.table === "runs" && change.row?.detail?.includes("中文正文")));
  assert.equal(latest.usage.input, 12);
  await shot(page, "agy-result", "v0.4.9");
  console.log("通过。Chromium 验证 Antigravity 注册、方案选型和 Worker 回执。");

  // Saving tiers changes automatic routing. Exercise them after the standalone plan above.
  await writeFile(join(profile, "cordis.patch.yml"), desktopProfile);
  await button(page, "切换简洁模式").click();
  await page.goto(address + "#settings");
  const tiers = page.locator(".tier-settings");
  for (const [scope, tier, mode, model] of [
    ["项目单独设置", "Fast", "existing", "demo-model"],
    ["全局默认", "Strong", "custom", "custom-model"],
  ]) {
    await button(tiers, scope).click();
    await button(tiers, "设置 " + tier).click();
    const dialog = page.getByRole("dialog", { name: new RegExp("设置 " + tier) });
    await dialog.getByLabel("绑定 Agent").selectOption("dsh-local");
    await dialog.getByLabel("DSH 供应商").selectOption(mode);
    if (mode === "existing") {
      await dialog.getByLabel("本机供应商").selectOption("desktop/demo");
      await dialog.getByLabel("模型 ID", { exact: true }).selectOption(model);
    } else {
      await dialog.getByLabel("Base URL").fill("http://192.168.1.20:8000/v1");
      await dialog.getByLabel("API Key").fill(fixtureKey);
      await dialog.getByLabel("模型 ID", { exact: true }).selectOption("!custom");
      await dialog.getByLabel("自定义模型 ID").fill(model);
    }
    await dialog.getByText(/HTTP 会明文传输/).waitFor();
    const savedTier = page.waitForResponse(r => r.url().endsWith("/router/plans") && r.request().method() === "POST");
    await button(dialog, "保存档位").click();
    const response = await savedTier;
    assert.equal(response.status(), 200);
    assert.ok(!(await response.text()).includes(fixtureKey));
    await tiers.getByText(new RegExp(model)).waitFor();
  }
  console.log("通过。项目 Fast 复用本机 HTTP 供应商，全局 Strong 保存自定义 HTTP 地址。");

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
