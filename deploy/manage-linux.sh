#!/bin/sh
set -eu
umask 077

root=/opt/ailoop
state=/var/lib/ailoop
config=/etc/ailoop
units="ailoop-console.service ailoop-hub.service"

[ "$(id -u)" = 0 ] || { echo "以 root 运行本脚本" >&2; exit 1; }

case "${1:-}" in
  install)
    source_dir=$(cd "${2:?需要经过测试的源码目录}" && pwd)
    version=$(git -C "$source_dir" rev-parse --short HEAD 2>/dev/null || printf 'source')
    release="$root/releases/$version-$(date -u +%Y%m%dT%H%M%SZ)"
    /usr/local/bin/node -e 'if (process.versions.node.split(".")[0] !== "24") process.exit(1)'
    test -s "$source_dir/dist/index.html"
    id ailoop >/dev/null 2>&1 || useradd --system --home-dir "$state" --shell /usr/sbin/nologin ailoop
    install -d -m 0755 "$root" "$root/releases"
    install -d -m 0700 -o ailoop -g ailoop "$state"
    install -d -m 0750 -o root -g ailoop "$config"
    mkdir -m 0755 "$release"
    for entry in dist server shared scripts deploy agent-autoloop package.json package-lock.json; do
      rsync -a --exclude='node_modules/' --exclude='.git/' --exclude='.env*' --exclude='.DS_Store' \
        "$source_dir/$entry" "$release/"
    done
    cd "$release"
    PATH="/usr/local/bin:$PATH" npm ci --omit=dev --ignore-scripts
    chown -R root:root "$release"
    chmod -R a+rX,go-w "$release"
    test -e "$config/remote.env" || install -m 0600 deploy/remote.env.example "$config/remote.env"
    test -e "$config/devices.json" || install -m 0640 -g ailoop deploy/devices.example.json "$config/devices.json"
    test -e "$state/rules.json" || install -m 0600 -o ailoop -g ailoop deploy/rules.example.json "$state/rules.json"
    install -m 0644 deploy/ailoop-hub.service deploy/ailoop-console.service /etc/systemd/system/
    systemctl daemon-reload
    echo "发布目录 $release"
    echo "填完配置并备份后，运行 manage-linux.sh activate $release"
    ;;
  activate|rollback)
    release=$(realpath "${2:?需要发布目录}")
    case "$release" in "$root"/releases/*) ;; *) exit 1 ;; esac
    test -s "$release/dist/index.html"
    test -s "$state/config.json"
    test -s "$config/devices.json"
    test -s "$config/remote.env"
    prior=$(readlink "$root/current" || true)
    ln -s "$release" "$root/.next"
    mv -Tf "$root/.next" "$root/current"
    if ! systemctl restart ailoop-hub.service ailoop-console.service ||
        ! /usr/local/bin/node "$release/scripts/check-remote-server.ts" "$config/remote.env"; then
      if [ -n "$prior" ]; then
        ln -s "$prior" "$root/.next"
        mv -Tf "$root/.next" "$root/current"
        systemctl restart ailoop-hub.service ailoop-console.service
      else
        systemctl disable --now $units
      fi
      exit 1
    fi
    systemctl enable $units
    ;;
  backup)
    target=${2:?需要备份文件路径}
    test ! -e "$target"
    # Stop both writers so the Hub database and Router request ledger share a snapshot.
    active=$(for unit in $units; do if systemctl is-active --quiet "$unit"; then printf '%s ' "$unit"; fi; done)
    trap '[ -z "$active" ] || systemctl start $active' EXIT
    systemctl stop $units
    (set -C; : > "$target")
    tar -czf "$target" -C / var/lib/ailoop etc/ailoop
    echo "备份写入 $target"
    ;;
  stop) systemctl stop $units ;;
  restart) systemctl restart ailoop-hub.service ailoop-console.service ;;
  status) systemctl status $units ;;
  *) echo "用法：manage-linux.sh install|activate|rollback|backup|stop|restart|status" >&2; exit 2 ;;
esac
