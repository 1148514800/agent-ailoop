import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { directory, home, id, makePrivate, ports, root, runner } from "./config.ts";

const label = "org.agent-ailoop.manager." + id;
const escape = (value: string) => value.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&apos;");
const plist = join(homedir(), "Library", "LaunchAgents", label + ".plist");
const systemTask = "Agent-Ailoop-" + id;
const environment: Record<string,string> = {
  AGENT_AUTOLOOP_HOME: home,
  AUTOLOOP_SERVICE_PORT: String(ports.manager),
  AUTOLOOP_CONSOLE_PORT: String(ports.console),
  AUTOLOOP_WATCHDOG_PORT: String(ports.watchdog),
  PATH: [process.env.PATH, join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(":"),
};
for (const key of ["AGENT_AUTOLOOP_RULES", "AUTOLOOP_HUB_URL"]) {
  const value = process.env[key];
  if (value) environment[key] = value;
}
const spawn = (command: string, args: string[]) =>
  execFileSync(command, args, { encoding: "utf8", timeout: 12000, stdio: ["ignore","pipe","ignore"] });

export function autoStartInstalled() {
  if (process.platform === "darwin") {
    if (!existsSync(plist)) return false;
    return readFileSync(plist, "utf8").includes("<string>" + escape(runner) + "</string>");
  }
  if (process.platform === "win32") {
    try { return spawn("schtasks.exe", ["/Query", "/TN", systemTask, "/XML"]).includes(escape(join(directory, "login.cjs"))); }
    catch { return false; }
  }
  return false;
}
export function autoStart(enable: boolean) {
  if (process.platform === "darwin") {
    const domain = "gui/" + process.getuid?.();
    if (enable) {
      if (existsSync(plist)) {
        if (autoStartInstalled()) return;
        throw Error("同名 LaunchAgent 已存在，归属无法核对。");
      }
      mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
      makePrivate(directory);
      const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${[process.execPath, runner, "run", "--login"].map((part) => "<string>" + escape(part) + "</string>").join("")}</array>
<key>WorkingDirectory</key><string>${escape(root)}</string>
<key>RunAtLoad</key><true/>
<key>EnvironmentVariables</key><dict>${Object.entries(environment).map(([key,value]) => "<key>" + key + "</key><string>" + escape(value) + "</string>").join("")}</dict>
</dict></plist>`;
      writeFileSync(plist, text, { flag: "wx", mode: 0o600 });
      try {
        spawn("launchctl", ["bootstrap", domain, plist]);
      } catch {
        rmSync(plist);
        throw Error("无法注册当前登录用户的 LaunchAgent。");
      }
    } else if (autoStartInstalled()) {
      spawn("launchctl", ["bootout", domain + "/" + label]);
      rmSync(plist);
    }
    return;
  }
  if (process.platform === "win32") {
    if (!enable) {
      if (autoStartInstalled()) {
        spawn("schtasks.exe", ["/Delete","/TN",systemTask,"/F"]);
        rmSync(join(directory, "login.cjs"), { force: true });
        rmSync(join(directory, "login.xml"), { force: true });
      }
      return;
    }
    if (autoStartInstalled()) return;
    makePrivate(directory);
    const script = join(directory, "login.cjs");
    const vars = { ...environment }; delete vars.PATH;
    writeFileSync(script, 'process.chdir(' + JSON.stringify(root) + ');\nObject.assign(process.env,' + JSON.stringify(vars) +
      ');\nprocess.argv.splice(1,process.argv.length,' + JSON.stringify(runner) + ',"run","--login");\nvoid import(require("node:url").pathToFileURL(process.argv[1]).href);\n',
      { mode: 0o600 });
    const username = (process.env.USERDOMAIN ? process.env.USERDOMAIN + "\\" : "") + userInfo().username;
    const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${escape(username)}</UserId></LogonTrigger></Triggers>
<Principals><Principal id="User"><UserId>${escape(username)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>
<Actions Context="User"><Exec><Command>${escape(process.execPath)}</Command><Arguments>&quot;${escape(script)}&quot;</Arguments><WorkingDirectory>${escape(root)}</WorkingDirectory></Exec></Actions>
</Task>`;
    const file = join(directory, "login.xml");
    writeFileSync(file, "\ufeff" + xml, { encoding: "utf16le", mode: 0o600 });
    try { spawn("schtasks.exe", ["/Create","/TN",systemTask,"/XML",file]); }
    catch { rmSync(script, { force:true }); rmSync(file, { force:true }); throw Error("无法注册 Windows 用户登录任务。"); }
    return;
  }
  throw Error("当前平台请沿用系统已有的用户服务方式。");
}
