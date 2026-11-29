// A native path must pass the same checks as a path typed into the project form.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createProjectFolderPicker, openWindowsFolder } from "../server/project-folder-picker.ts";

test("accepts native Chinese and spaced folders, rejects sensitive paths and preserves cancellation", async () => {
  const folder = await mkdtemp(join(process.platform === "win32" ? homedir() : tmpdir(), "工程 with spaces "));
  try {
    const signal = new AbortController().signal;
    assert.equal(await createProjectFolderPicker(async () => folder)(signal), await realpath(folder));
    assert.equal(await createProjectFolderPicker(async () => null)(signal), null);
    await assert.rejects(createProjectFolderPicker(async () => homedir())(signal), { status: 400 });
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("one dialog at a time, with abort releasing it for the next request", async () => {
  const controller = new AbortController();
  const pick = createProjectFolderPicker((signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const pending = pick(controller.signal);
  await assert.rejects(pick(controller.signal), { status: 409 });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(pick(controller.signal), { status: 408 });
});

test("Windows folder dialog reports cancellation, desktop failures and timeouts", { skip: process.platform !== "win32" }, async () => {
  const result = (script: string, signal = new AbortController().signal, timeout = 10_000) =>
    openWindowsFolder(signal, script, timeout);
  assert.equal(await result("exit 0"), null);
  assert.equal(await result("[Console]::WriteLine('D:\\测试 项目')"), "D:\\测试 项目");
  await assert.rejects(result("exit 3"), { status: 503, message: /手动输入绝对路径/ });
  await assert.rejects(result("Start-Sleep -Seconds 30", undefined, 500), { status: 503, message: /超时/ });
  const controller = new AbortController();
  const pending = result("Start-Sleep -Seconds 30", controller.signal);
  controller.abort();
  await assert.rejects(pending, { status: 408 });
});

test("Windows accepts an existing project on a different drive", { skip: process.platform !== "win32" }, async () => {
  const drive = "ZYXWVUTSRQPONMLKJIHGFED".split("").map((letter) => letter + ":").find((item) => !existsSync(item + "\\"));
  assert.ok(drive, "a free drive letter is required");
  const subst = join(process.env.SystemRoot!, "System32", "subst.exe");
  const run = promisify(execFile);
  const path = await mkdtemp(join(homedir(), "备用 drive "));
  try {
    await run(subst, [drive, homedir()], { windowsHide: true });
    try {
      const name = path.slice(homedir().length + 1);
      const selected = drive + "\\" + name;
      const picked = await createProjectFolderPicker(async () => selected)(new AbortController().signal);
      assert.equal(picked, await realpath(selected));
    } finally { await run(subst, [drive, "/D"], { windowsHide: true }); }
  } finally { await rm(path, { recursive: true, force: true }); }
});
