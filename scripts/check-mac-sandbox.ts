import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { macPythonRuntime, remotePermissions } from "../agent-autoloop/plugins/codex/agent.ts";

if (process.platform !== "darwin") throw new Error("本检查需要 macOS 和已安装的 Codex CLI");
const codex = process.argv[2] ?? "codex";
const root = mkdtempSync(join(realpathSync(tmpdir()), "ailoop-sandbox-"));
try {
  const workspace = join(root, "workspace");
  const context = join(root, "context.txt");
  const outside = join(root, "outside.txt");
  const alias = join(workspace, "escape");
  mkdirSync(workspace);
  writeFileSync(context, "input");
  writeFileSync(outside, "canary");
  symlinkSync(outside, alias);
  for (const mode of ["read", "edit"] as const) {
    const result = spawnSync(codex, ["sandbox", "-P", "ailoop-remote", ...remotePermissions(workspace, context, mode), "--",
      "/bin/sh", "-c", `
        [ "$(/bin/cat "$1")" = input ] || exit 21
        ! /bin/cat "$2" >/dev/null 2>&1 || exit 22
        ! /bin/cat "$3" >/dev/null 2>&1 || exit 23
        ! (printf changed > "$2") 2>/dev/null || exit 24
        (printf done > "./inside-$4") 2>/dev/null || exit 25
      `, "check", context, outside, alias, mode], { cwd: workspace, timeout: 10000 });
    assert.equal(result.status, mode === "read" ? 25 : 0, `${mode} 的沙盒检查未通过`);
  }
  assert.equal(existsSync(join(workspace, "inside-read")), false);
  assert.equal(readFileSync(join(workspace, "inside-edit"), "utf8"), "done");
  assert.equal(readFileSync(outside, "utf8"), "canary");
  console.log("macOS Codex 权限检查通过：允许任务上下文，拒绝工作区外读写和符号链接，按授权控制工作区写入。");
  const python = macPythonRuntime();
  if (python) {
    const args = remotePermissions(workspace, context, "edit");
    const pathConfig = "shell_environment_policy.set.PATH=";
    const path = args.find((arg) => arg.startsWith(pathConfig));
    assert.ok(path);
    assert.ok(args.includes("allow_login_shell=false"));
    const result = spawnSync(codex, ["sandbox", "-P", "ailoop-remote", ...args, "--", "/bin/zsh", "-c",
      `test "$(command -v python3)" = "$1/bin/python3" && python3 -I -B -c '
import os, sys, unittest

class Sandbox(unittest.TestCase):
    def test_workspace(self):
        with open("inside-edit") as file:
            self.assertEqual(file.read(), "done")

    def test_outside(self):
        for path in ("escape", sys.argv[1]):
            with self.assertRaises(PermissionError):
                with open(path):
                    pass

    def test_runtime_read_only(self):
        with self.assertRaises(PermissionError):
            os.close(os.open(sys.executable, os.O_WRONLY))

unittest.main(argv=[sys.argv[0]], verbosity=2)
' "$2"`, "check", python, outside], {
      cwd: workspace,
      encoding: "utf8",
      env: { ...process.env, PATH: JSON.parse(path.slice(pathConfig.length)) },
      timeout: 10000,
    });
    assert.equal(result.status, 0, `Python 沙盒检查未通过\n${result.stderr}`);
    assert.match(result.stderr, /Ran 3 tests/);
    console.log("macOS Python 检查通过：支持标准库，拒绝读工作区外文件及修改解释器。");
  } else {
    console.log("跳过 Python 检查：未找到受信任的 Apple Command Line Tools Python 运行时。");
  }
} finally { rmSync(root, { recursive: true, force: true }); }
