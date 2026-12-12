# 本机服务管理

从已安装并构建的工作树运行以下命令。

```sh
npm run service -- start
npm run service -- status
npm run service -- restart watchdog
npm run service -- logs manager --level=WARN
npm run service -- doctor
npm run service -- stop
```

服务管理器是独立后台进程。启动命令退出后，已纳管组件继续运行。Console 和 Watchdog 各自运行。默认本机配置继续使用上游 Hub 与 Worker 的组合进程，`restart hub` 管理该组合。仅登记 Worker 的配置可以通过 `start worker` 和 `restart worker` 单独运行 Worker，Hub 由原部署提供。已启动的外部组件经健康与配置身份核对后显示为外部进程，其生命周期由原启动方式管理。双击启动器检测到当前数据目录的管理器时转交管理命令，首次安装仍沿用原引导。

默认回环端口为 Console 4175、Watchdog 4176、Service Manager 4177。管理接口使用当前数据目录中受保护的签名密钥。管理器对当前子进程句柄进行停止，旧 PID 记录或端口响应只用于诊断。Hub 通过健康与授权状态检查，配置在指定的回环地址。外部 Hub 不能满足身份检查时，Console 不进入正常启动流程，Watchdog 可独立启动。

停止前显示运行、未知回执、待提交主动工作和纳管组件。Hub 或 Worker 存在执行中、结果未知或不可核对的任务时保留运行。显式强制停止使用 `npm run service -- stop hub --force --confirm`，届时运行中 Agent 可能仍在等待回执，按原 Worker 账本核对。Windows 对 Node 子进程的停止受该平台信号语义限制。

Console 和 Watchdog 启用有界异常恢复。恢复记录存放在数据目录的 `service-manager/recovery.json`。15 分钟内连续 4 次退出触发熔断，退避从 2 秒倍增并限制在 60 秒。主动停止移除恢复计划。Hub 和 Worker 异常退出后先核对原执行事实和账本，再人工启动。服务管理器承担组件重启，系统登录任务只在登录时启动管理器。

`npm run service -- autostart enable` 显式注册当前用户的登录项。macOS 使用 LaunchAgent，Windows 使用 InteractiveToken 任务计划。用 `autostart disable` 停用并移除项目登记。登录项保存绝对 Node 和工作树路径，迁移工作树前需要重新注册。Linux 可继续使用现有手动、用户服务或对应 Hub 安装方式。

关闭浏览器或启动终端不结束后台组件。睡眠期间 CPU 与网络由系统挂起，唤醒后按实际网络状态重连。注销和关机可能结束用户进程，未确认的 Run 按原 Hub 和 Worker 账本核对。

日志按 Hub、Worker、Console、Watchdog 和管理器区分。每个管理日志保留当前与上一片段，按时间及级别筛选。该日志记录生命周期及输出发生的时间，避免保存未经验证的任务正文。原组件日志仍在原位置。用 `npm run service -- diagnostics <新文件>` 导出环境、服务状态、版本及待核对数量。

## RC2 维护与恢复

```sh
npm run service -- maintenance drain
npm run service -- status
npm run service -- maintenance resume
```

停止 Hub 或 Worker 时，管理器先向 Hub 申请排空。Hub 在写事务内关闭任务领取和提交，原有回执、查询和停止继续工作。等待中的 Run 保留，执行中、结果未知或本机账本尚未清理时需要继续核对。Hub 不支持维护协议时，管理器无法证明静止。登录自启动会保留维护状态。手动启动已纳管且通过身份核对的本机 Hub 可恢复正常停止前的冻结状态。

管理器记录实例、工作树、最后观测的 PID 和恢复预算。重启后，原有存活进程显示为外部进程或待核对。需要先用原启动方式核对和停止原进程，再由管理器启动。PID 复用时继续保守等待。网页将接口就绪和监督健康分开显示，并单列 Hub 观测到的在线 Worker。

升级失败后，可在原工作树核对现状，再运行 `npm run service -- maintenance review-upgrade`。该命令验证已保存的证明后清除升级待核对状态，随后可单独运行 `maintenance resume`。
