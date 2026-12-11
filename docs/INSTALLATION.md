# 安装与首次使用

安装 Node.js 24 或更新版本、Git 和至少一个支持的 Agent CLI。先在对应 CLI 完成用户登录。

```sh
npm ci
npm run build
npm run hub -- init --no-service
npm run service -- doctor
npm run service -- start
```

已有数据目录跳过 Hub 初始化。可在首次初始化前设置 `AGENT_AUTOLOOP_HOME` 选择目录，并在日常启动和取消自启动时沿用同一目录。路径包含空格时用引号。macOS 和 Windows 也可双击仓库根目录的启动文件完成原有引导。已有运行实例先从原启动方式确认工作状态，再将其正常停止，随后启动服务管理器。

打开 `http://127.0.0.1:4175`，按引导配置 AI Router、扫描已安装 Agent、添加隔离项目并提交一个验证任务。环境自检报告二进制与适配器能力，实际模型连接及登录状态由用户主动验证。随后在设置的「后台运行」决定是否运行 Watchdog、启用恢复或登记登录启动。

安装和日常启动使用本机回环监听。登录自启动与主动工作使用独立授权。安装不会授予 Watchdog 暂停权限。若需要有限安全干预，按 Watchdog 文档配置并再次确认。

产品里程碑为 v1.0.0 RC。原有 npm 包版本 `1.0.0` 是内部包元数据，正式发布依据验收报告中的门禁。

[后台运行和平台说明](SERVICE_MANAGEMENT.md)

RC2 升级和恢复流程见 [备份、升级与回退](BACKUP_AND_UPGRADE.md)。
