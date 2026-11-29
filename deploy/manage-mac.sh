#!/bin/sh
set -eu
umask 077

[ "$(uname -s)" = Darwin ] || { echo "此脚本仅用于 macOS" >&2; exit 1; }
root=$(cd "$(dirname "$0")/.." && pwd)
node=$(command -v node)
state=${AUTOLOOP_REMOTE_WORKER_HOME:-"$HOME/.agent-autoloop-remote"}
export AUTOLOOP_REMOTE_WORKER_HOME="$state"
entry="$root/scripts/remote-worker.ts"
label=site.naijia.ailoop-worker
if [ "$state" != "$HOME/.agent-autoloop-remote" ]; then
  suffix=$(printf '%s' "$state" | shasum -a 256 | cut -c 1-12)
  label="$label.$suffix"
fi
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"

case "${1:-}" in
  join)
    printf 'Worker 密钥（输入不可见）: ' >&2
    trap 'stty echo </dev/tty' EXIT HUP INT TERM
    stty -echo </dev/tty
    IFS= read -r worker_key </dev/tty
    stty echo </dev/tty
    trap - EXIT HUP INT TERM
    printf '\n' >&2
    printf '%s\n' "$worker_key" | "$node" "$entry" join "${2:?Hub URL}" "${3:?设备 ID}"
    unset worker_key
    ;;
  install)
    test -r "$state/config.json"
    test -r "$state/allowlist.json"
    mkdir -p "$HOME/Library/LaunchAgents" "$state/logs"
    "$node" --input-type=module - "$plist" "$label" "$node" "$entry" "$state" <<'JS'
import { writeFileSync } from "node:fs";
const [file, label, node, entry, home] = process.argv.slice(2);
const xml = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const string = (value) => "<string>" + xml(value) + "</string>";
writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${string(label)}
<key>ProgramArguments</key><array>${[node, entry, "run"].map(string).join("")}</array>
<key>EnvironmentVariables</key><dict><key>AUTOLOOP_REMOTE_WORKER_HOME</key>${string(home)}
<key>PATH</key>${string(node.slice(0, node.lastIndexOf("/")) + ":/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")}</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key>${string(home + "/logs/worker.log")}
<key>StandardErrorPath</key>${string(home + "/logs/worker-error.log")}
</dict></plist>
`, { mode: 0o600, flag: "wx" });
JS
    plutil -lint "$plist"
    launchctl bootstrap "$domain" "$plist"
    ;;
  start)
    if ! launchctl print "$domain/$label" >/dev/null 2>&1; then
      launchctl bootstrap "$domain" "$plist"
    fi
    "$node" "$entry" resume
    ;;
  stop) "$node" "$entry" stop ;;
  unload)
    if [ ! -f "$state/STOP" ]; then
      echo "先执行 stop 并确认当前轮次结束后再卸载" >&2
      exit 1
    fi
    "$node" --input-type=module - "$state" <<'JS'
import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
const runs = join(process.argv[2], "worker/runs");
if (existsSync(runs) && readdirSync(runs).some((dir) => existsSync(join(runs, dir, "entry.json")))) {
  console.error("仍有未完成的轮次或回执，先等待状态确认");
  process.exit(1);
}
JS
    launchctl bootout "$domain/$label"
    unlink "$plist"
    ;;
  status) "$node" "$entry" status ;;
  *) echo "用法：manage-mac.sh join|install|start|stop|status|unload" >&2; exit 2 ;;
esac
