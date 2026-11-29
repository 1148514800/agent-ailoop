import { execFile } from "node:child_process";
import { sep } from "node:path";
import { POWERSHELL } from "../agent-autoloop/host/command.ts";
import { stat } from "node:fs/promises";
import { projectDirectory } from "./router-project-management.ts";
import { RouterError } from "./router.ts";

const macScript = `
use framework "AppKit"
use scripting additions
set nativeApp to current application's NSApplication's sharedApplication()
nativeApp's setActivationPolicy:(current application's NSApplicationActivationPolicyAccessory)
nativeApp's activateIgnoringOtherApps:true
try
  set selectedFolder to choose folder with prompt "选择 Agent Autoloop 项目文件夹"
  return POSIX path of selectedFolder
on error failureMessage number failureNumber
  if failureNumber is -128 then return ""
  error failureMessage number failureNumber
end try
`;

const unavailable = "当前环境不支持原生文件夹选择。请手动输入绝对路径。";

async function openMacFolder(signal: AbortSignal): Promise<string | null> {
  const desktop = await stat("/dev/console").catch(() => null);
  if (!desktop || desktop.uid !== process.getuid?.()) throw new RouterError(503, unavailable);
  return openDialog("/usr/bin/osascript", ["-e", macScript], signal, 120_000,
    "无法打开 macOS 文件夹选择窗口。请手动输入绝对路径。");
}

const windowsScript = `
if (-not [Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { exit 3 }
Add-Type -AssemblyName System.Windows.Forms
$owner = [Windows.Forms.Form]::new()
$owner.TopMost = $true
$dialog = [Windows.Forms.FolderBrowserDialog]::new()
$dialog.Description = '选择 Agent Autoloop 项目文件夹'
$dialog.ShowNewFolderButton = $false
try {
  if ($dialog.ShowDialog($owner) -eq [Windows.Forms.DialogResult]::OK) {
    [Console]::WriteLine($dialog.SelectedPath)
  }
} finally {
  $dialog.Dispose()
  $owner.Dispose()
}
`;

export function openWindowsFolder(signal: AbortSignal, script = windowsScript, timeout = 120_000) {
  const encoded = Buffer.from(
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " + script,
    "utf16le",
  ).toString("base64");
  return openDialog(POWERSHELL, ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded],
    signal, timeout, "无法打开 Windows 文件夹选择窗口。请在本机桌面登录，或手动输入绝对路径。");
}

function openDialog(program: string, args: string[], signal: AbortSignal, timeout: number, failure: string): Promise<string | null> {
  if (signal.aborted) return Promise.reject(new RouterError(408, "文件夹选择请求已结束。"));
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, {
      encoding: "utf8", timeout, maxBuffer: 32_768, killSignal: "SIGKILL", windowsHide: true,
    }, (error, stdout) => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) reject(new RouterError(408, "文件夹选择请求已结束。"));
      else if (error) reject(new RouterError(503, error.killed
        ? "文件夹选择已超时。请重新打开窗口，或手动输入绝对路径。"
        : failure));
      else resolve(stdout.replace(/\r?\n$/, "") || null);
    });
    const stop = () => { child.kill("SIGKILL"); };
    signal.addEventListener("abort", stop, { once: true });
  });
}

async function openNativeFolder(signal: AbortSignal) {
  if (process.platform === "darwin") return openMacFolder(signal);
  if (process.platform === "win32") return openWindowsFolder(signal);
  throw new RouterError(501, unavailable);
}

export function createProjectFolderPicker(open = openNativeFolder) {
  let selecting = false;
  return async (signal: AbortSignal): Promise<string | null> => {
    if (selecting) throw new RouterError(409, "文件夹选择窗口已打开。请先完成或取消选择。");
    if (signal.aborted) throw new RouterError(408, "文件夹选择请求已结束。");
    selecting = true;
    try {
      const selected = await open(signal);
      if (signal.aborted) throw new RouterError(408, "文件夹选择请求已结束。");
      if (selected === null) return null;
      const directory = await projectDirectory(selected);
      // The registration form trims its input. A trailing separator preserves whitespace in the last component.
      return directory.trimEnd() === directory ? directory : directory + sep;
    } finally { selecting = false; }
  };
}

export const pickProjectFolder = createProjectFolderPicker();
