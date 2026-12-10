# 主动工作 Console 协议

## 接口与授权

由现有同源控制台会话和写入 CSRF 保护以下接口。它们不增加事件来源的公网监听能力。

| 方法及路径 | 作用 |
| --- | --- |
| `GET /api/router/conversations/proactive` | 列出开关、并发、策略、近期活动和可选全局会话 |
| `POST /api/router/conversations/proactive/settings` | 写入 `enabled` 和 `parallel`，并发范围 1–8 |
| `POST /api/router/conversations/proactive/policy` | 保存策略。更新时须附 `id` 和当前 `revision`。自动模式须显式提交 `authorize: true` |
| `POST /api/router/conversations/proactive/policy/:id` | 带当前 `revision` 启用、暂停或撤销。撤销不可复用 |
| `POST /api/router/conversations/proactive/activity/:id` | 用 `approved` 确认或拒绝原提议 |
| `GET /api/router/conversations/inbox` | 返回分类的 Router 待处理事项。网页合并已验证的 Hub 审批与通知快照 |
| `GET /api/router/conversations/global-tasks?binding=history` | 切换到原目录绑定，返回 `historicalBinding` 标记 |

GitHub 仍通过 `POST /api/router/events/github` 传入既有签名和 delivery header。来自主动策略的 CI 事件身份为仓库、Run 和 Attempt 组成的现有事件 ID。原始描述、提交消息、Webhook 机密或第三方 URL 不写入主动任务提示。分支名仅用于选择和上下文分类，不用于命令。

## 状态与重启

策略授权固定项目目录身份和会话代次。外部策略同时绑定来源代次，执行策略还锁定 Hub 身份和执行方案。程序在派发前校验这些条件，自动 Worker 启动时按任务携带的原目录证明复核真实目录。

活动按事件、任务阶段或定时槽位去重。观察、分类、提议、拒绝和阻塞在 Console SQLite 中保留。任务产生后由原协调器和 Hub 核对回执。状态 `checking` 和 `unknown` 表示核对原操作键，不再 POST。用户主动暂停可阻止新的模型或派发，已经发送的模型请求保守计费。恢复时以新的生效时刻筛选，合并定时任务的离线区间。

## 自动只读边界

首版仅允许本机 macOS `codex-proactive` 助手和用户指定的命名方案，要求原生权限配置可用、`read` 权限和 1–15 分钟时限。助手不能配置替代程序或自定义命令。启动关闭用户配置、项目规则、连接器、浏览器、计算机操作、MCP、插件、钩子、子 Agent 和外部网页搜索。沙盒命令只能读取指定工作区、当前任务上下文文件和工具运行需要的系统路径。对工作区内常见 `.env` 文件和 `.codex` 子目录另设拒绝规则。命令网络和所有文件写入由原生权限规则拒绝。自定义的本地 Worker 插件和已登记的 CLI 可执行文件仍属于本机信任边界。

固定诊断模板生成独立的只读报告。自动轮次的 Agent 回执不建立定时器、事件、订阅或递归任务。等待用户操作的原有 Hub 审批仍按 Hub 流程处理。

## v0.8.1 事件认领

通知策略按策略和事件去重。执行策略按同一 GitHub 事件去重，当前有效策略按生效时间从近到远选择，同一时刻按策略 ID 排序。主动观察、分类、提议和确认保留精确订阅的补匹配资格。只有提交前把操作切换为待核对状态时，执行认领才与状态一起写入 SQLite。同一事务期间，精确订阅或主动派发只有一方能获得交付权。

精确订阅赢得认领时，撤回并发分类和尚未提交的主动提议或操作。已发生的模型调用仍计入预算。若主动提交已开始，订阅页保留冲突及已有 Task 或核对入口。使用现有结果需要用户在原任务上发起后续处理。

主动模型只召回当前项目的活跃任务、相关历史和工作约束。活动记录保留实际发送的来源引用。在异步核对前后检查会话权限代次、来源代次及目录身份。已发到模型服务的内容遵循该服务原有数据处理规则。

提交前的临时网络错误、状态查询失败或规则加载等待保留原键，采用 2 至 60 秒退避。确认后的任务控制保存原阶段和原生会话证明。发现证明变化时需要用户重新确认。已提交或结果未知的操作用原键查询。
