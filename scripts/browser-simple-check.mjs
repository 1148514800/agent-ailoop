import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

export async function checkSimpleMode({ browser, address, hub, screenshots, sandbox }) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const capture = async (name, target = page) => {
    assert.equal(await target.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (screenshots) await target.screenshot({ path: join(screenshots, "v0.4.7-" + name + ".png"), fullPage: true, animations: "disabled" });
  };
  const button = (name) => page.getByRole("button", { name, exact: true });
  const nav = (name) => page.getByRole("navigation").getByRole("link", { name });
  const workbench = page.locator(".router-panel");
  const input = workbench.getByLabel("消息");
  const mode = workbench.getByLabel("执行模式");
  const project = workbench.getByLabel("目标项目");
  const simple = () => page.getByRole("complementary").getByRole("button", { name: "切换高级模式" });
  const advanced = () => page.getByRole("complementary").getByRole("button", { name: "切换简洁模式" });
  const requestTo = (suffix) => (request) => request.url().endsWith(suffix) && request.method() === "POST";
  const home = async () => {
    await page.goto(address + "#router?independent=1");
    await page.reload();
    await page.getByRole("heading", { name: "今天想完成什么？" }).waitFor();
  };

  try {
    await page.goto(address + "#router?independent=1");
    await page.locator(".topbar").getByText(/^(已配置，待验证|可以使用)$/).waitFor();
    await project.locator('option[value="default"]').waitFor({ state: "attached" });
    assert.equal(await page.getByRole("dialog", { name: "首次使用引导" }).count(), 0);
    assert.equal(await nav("运行总览").count(), 0);
    assert.equal(await button("新建任务").count(), 0);
    assert.equal(await button("新建会话").count(), 1);
    assert.equal(await mode.count(), 0);
    await capture("simple-home-dark");

    await button("切换浅色主题").click();
    await capture("simple-home-light");
    await simple().click();
    await capture("advanced-home");
    await mode.selectOption("direct");
    await input.fill("检查简洁模式草稿和工程");
    await project.selectOption("default");
    await advanced().click();
    assert.equal(await input.inputValue(), "检查简洁模式草稿和工程");
    assert.equal(await project.inputValue(), "default");
    assert.equal(await mode.count(), 0);

    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let posts = 0;
    await page.route("**/api/router/message", async (route) => {
      posts++;
      await held;
      await route.continue();
    }, { times: 1 });
    const posted = page.waitForRequest(requestTo("/api/router/message"));
    await button("发送").click();
    await workbench.getByText("正在理解任务…").waitFor();
    await simple().click();
    await advanced().click();
    const body = (await posted).postDataJSON();
    assert.equal(body.executionProfile, "auto");
    assert.equal(body.needsPlan, undefined);
    assert.equal(body.requirements, undefined);
    release();
    await workbench.getByText("等待执行", { exact: true }).waitFor();
    const job = (await hub.claimRouter()).job;
    assert.ok(job);
    await workbench.getByText("正在处理", { exact: true }).waitFor();
    await capture("simple-running");
    await hub.finish(job, { outcome: "done", summary: "需要确认后继续。", ask: [
      { title: "确认测试范围", text: "请选择要核对的内容。", options: ["继续检查", "到此为止"] },
    ] });
    await workbench.getByText("等待你确认", { exact: true }).waitFor();
    assert.equal(await workbench.getByText("任务已完成", { exact: true }).count(), 0);
    const snapshot = await hub.state();
    assert.equal(await nav(/待确认/).locator(".nav-count").textContent(), String(snapshot.cards.length));
    await workbench.getByRole("link", { name: /确认测试范围/ }).click();
    await page.getByRole("heading", { name: "待确认", exact: true }).waitFor();
    await capture("simple-confirmation");
    await page.getByRole("radio", { name: "继续检查" }).check();
    await button("提交回复").click();
    await page.getByText("答复已提交。", { exact: true }).waitFor();
    await page.goto(address + "#router/" + job.run);
    const second = (await hub.claimRouter()).job;
    assert.ok(second && second.run !== job.run);
    await workbench.getByText("正在继续处理", { exact: true }).waitFor();
    await hub.finish(second, {
      outcome: "done", summary: "项目检查已完成。",
      detail: "## 检查报告\n\n| 检查项 | 状态 |\n| --- | --- |\n| 项目结构 | 已核对 |\n\n完整结果末行。",
    });
    await workbench.getByText("任务已完成", { exact: true }).waitFor();
    await workbench.getByRole("cell", { name: "已核对" }).waitFor();
    await workbench.getByText("完整结果末行。").waitFor();
    assert.equal(await workbench.getByText(/Run #/).count(), 0);
    assert.equal(posts, 1);
    await capture("simple-completed");
    await workbench.getByText("查看执行详情", { exact: true }).click();
    await workbench.getByRole("link", { name: "查看第 " + second.run + " 轮详情" }).click();
    await page.getByRole("heading", { name: "执行时间线" }).waitFor();
    await button("关闭详情").click();

    await home();
    await simple().click();
    await mode.selectOption("direct");
    await page.route("**/api/router/task", (route) => route.fulfill({ status: 502, json: { error: "等待原请求确认" } }), { times: 1 });
    const uncertain = page.waitForRequest(requestTo("/api/router/task"));
    await input.fill("保留原有手动请求");
    await button("发送").click();
    const original = (await uncertain).postDataJSON();
    await button("按原请求重试").waitFor();
    await advanced().click();
    await page.route("**/api/router/task", (route) => route.fulfill({ json: { action: "reply", needs_plan: false, answer: "已按原设置核对。" } }), { times: 1 });
    const retried = page.waitForRequest(requestTo("/api/router/task"));
    await button("按原请求重试").click();
    assert.deepEqual((await retried).postDataJSON(), original);
    await workbench.getByText("已按原设置核对。").waitFor();
    await home();
    await input.fill("你好");
    await button("发送").click();
    await workbench.getByText("你好，有什么可以帮你？", { exact: true }).waitFor();
    assert.equal(await workbench.getByText("查看执行详情").count(), 0);

    const folder = join(sandbox, "simple-project");
    await mkdir(folder);
    await page.getByRole("complementary").getByRole("button", { name: "添加项目", exact: true }).click();
    const projectDialog = page.getByRole("dialog", { name: "添加项目" });
    await projectDialog.getByLabel("项目名称").fill("简洁验收工程");
    await projectDialog.getByLabel("项目目录").fill(folder);
    await projectDialog.getByLabel("执行助手").locator("option").last().waitFor({ state: "attached" });
    await projectDialog.getByLabel("执行助手").selectOption("router");
    await button("保存项目").click();
    await projectDialog.waitFor({ state: "hidden" });
    await project.getByRole("option", { name: "简洁验收工程" }).waitFor({ state: "attached" });
    assert.equal(await project.locator("option:checked").textContent(), "简洁验收工程");
    await button("管理项目 简洁验收工程").click();
    await page.getByRole("menuitem", { name: "移除项目", exact: true }).click();
    await button("确认移除").click();
    await project.getByRole("option", { name: "简洁验收工程" }).waitFor({ state: "detached" });

    await nav("设置").click();
    await page.getByRole("heading", { name: "AI 连接" }).waitFor();
    await capture("simple-settings");
    await button("打开首次使用引导").click();
    await page.getByRole("button", { name: "开始使用", exact: true }).waitFor();
    await button("稍后继续").click();
    await page.reload();
    await page.getByRole("heading", { name: "设置", exact: true }).waitFor();
    await button("常规").click();
    await page.getByRole("link", { name: "快速使用与常见问题" }).click();
    await page.getByText("如何查看详细执行过程？").waitFor();
    assert.equal(await page.getByRole("heading", { name: "高级概念" }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }

  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const phone = await mobile.newPage();
    await phone.route("**/api/router/projects", (route) => route.fulfill({ json: { projects: [], classifierModel: null } }));
    await phone.route("**/api/router/config", (route) => route.fulfill({ json: {
      enabled: false, valid: false, baseUrl: "", model: "", hasApiKey: false, connection: "unverified",
      source: { kind: "none", overrides: [] },
    }, headers: { etag: '"fixture"' } }));
    await phone.goto(address + "#router?independent=1");
    const guide = phone.getByRole("dialog", { name: "首次使用引导" });
    await guide.getByText("AI 未启用", { exact: true }).waitFor();
    assert.equal(await guide.getByRole("button", { name: "下一步" }).isDisabled(), true);
    await capture("first-use", phone);
    await guide.getByRole("button", { name: "稍后继续" }).click();
    await phone.reload();
    await phone.locator(".topbar").getByText("需要配置", { exact: true }).waitFor();
    await phone.getByText("自动执行", { exact: true }).waitFor();
    await phone.getByText("请先在", { exact: false }).waitFor();
    assert.equal(await guide.count(), 0);
    await capture("simple-mobile", phone);
  } finally { await mobile.close(); }
}
