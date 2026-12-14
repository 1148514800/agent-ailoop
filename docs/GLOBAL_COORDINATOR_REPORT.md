# 全局统筹模式改造验收报告

本轮在 `fix/live-chat-agent-setup` 上从 `1914309` 开发，保持 **v1.0.0 RC2** 版本等待审核。未修改生产服务、本机用户配置与历史数据；工作区原有的未提交 Antigravity 适配器改动未纳入测试与提交。

## 改造内容

1. **统一默认聊天入口**：打开控制台或点击「新建会话」默认进入全局统筹模式（`{ unified: true }`），无需先选项目即可聊天、提出跨项目开发需求、查询进度或控制已有任务。首条消息自动命名会话。简洁模式侧栏合并重复的「新建任务」入口（高级模式与 `#router?independent=1` 保留）。
2. **统一项目授权与项目描述**：新增 `router_project_policies` 与 `router_unified_sessions`（幂等建表，保持 `router-memory.sqlite` `user_version=9` 兼容）及 `/api/router/conversations/project-policies` 接口。在「设置 → 项目授权」、聊天栏「项目授权」弹窗及侧栏项目菜单「项目授权与描述」中统一管理项目可见性、执行权限与可选项目描述；新增项目弹窗同时支持填写描述与勾选统筹执行授权。授权变化在同一 SQLite 事务内同步至全部活跃统一会话，不需要逐个会话重新授权。
3. **自动匹配项目与助手**：统筹模型接收已授权可见项目的名称、描述、可执行标记与近期对话操作摘要，自主匹配目标项目并在歧义时澄清；程序复用 `selectGlobalPlan` / `resolveExecution` 按全局默认与项目覆盖的 Fast / Strong 档位选择 Agent、模型及思考强度，不将任务规划交由统筹模型。统筹模型调用接入 `routerSettings.observe`，准确更新 AI 连接验证状态。
4. **跨项目连续对话与内联任务控制**：同一默认聊天窗口可连续派发不同项目的任务。已接收的新任务操作在聊天内联渲染既有 `TaskCard`，直接展示实时状态、Worker 领取信息、详细结果及「补充要求」「继续任务」「停止任务」操作。扩展确定性快速查询与模型 `query` 协议（`scope: "all"` / `project_ref`），支持「查询所有项目的任务进度」等自然查询。
5. **保留手动模式**：全局聊天输入框提供可选的「统筹目标项目」与「统筹执行档位 / 选择执行助手」手动指定，手动方案经 `executionRevision` 与 `manual:<sha256>` 贯穿确认与 Hub 派发核验；同时保留侧栏「创建会话」单项目模式与高级模式独立任务入口。

## 安全边界核对

- **默认关闭执行**：未显式配置统一授权的新/旧项目默认仅可见（`visible=true`）、不自动授权执行（`allowExecution=false`）。
- **物理目录指纹绑定**：统一执行授权持久化项目 `scope` 与物理目录 `identity`（真实路径、设备号、inode、创建时间）。目录被替换或改绑后自动失效（`executionValid=false`）并从统一会话移除执行权。
- **撤权即时生效**：撤销统一可见性或执行权限在同一事务内递增全部活跃统一会话的 `policy_revision`，撤回未提交协调操作，拒绝在途模型响应且不复用旧权限代次的混合记忆；已提交/未知回执仍按原键核对，不重复派发。
- **零模型越权**：统筹模型仅可见脱敏后的项目名称/描述与受预算约束的历史；禁止凭据写入项目描述；不可对 `execute=false` 项目派发操作或自定义模型/路径/权限。

## 验收要求对照

| 验收项 | 验证方式与结果 |
| --- | --- |
| 默认聊天窗口输入「你好」直接获得回答 | PASS。单元测试与 Chromium `browser-router-memory` 验证默认无需选项目直接回复。 |
| 输入某项目开发需求自动匹配项目并分配助手 | PASS。按项目描述自动匹配 `game-box` 并通过 `selectGlobalPlan` 选型、确认派发至真实 Hub。 |
| 同一窗口提出另一项目任务无需切换会话或项目 | PASS。同一会话连续派发 `game-box` 与 `default` 两个项目任务，各自路由至对应规则与工作目录。 |
| 查询所有项目的任务进度 | PASS。快速路径「查询所有项目的任务进度」及模型 `query { scope: "all" }` 均返回真实核对的任务统计与明细。 |
| 继续、补充或停止已有任务 | PASS。同一窗口内联任务卡片完成「补充要求」「继续任务」「停止任务」并经真实 Hub 续接原生会话与终止验证。 |
| 统一项目授权与目录/撤权边界 | PASS。单测覆盖统一授权同步新旧会话、凭据拦截、仅改描述不中断操作、撤权即时取消待确认操作、目录替换自动失效、手动项目与档位 `executionRevision` 校验。 |

## 回归测试记录

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| TypeScript 类型检查 | `npm run typecheck` | PASS |
| 生产构建 | `npm run build` | PASS |
| Console 全量单测与集成 | `npm test` | PASS（130 通过，6 项 Windows 条件跳过，0 失败） |
| Chromium 浏览器全量套件 | `npm run test:browser` | PASS（主工作台、简洁模式、AI 连接、Antigravity、全局统筹与会话记忆全通过） |
| Watchdog 浏览器回归 | `npm run test:watchdog-browser` | PASS |
| Worker 异常退出与恢复 | `npm run test:worker-runtime` | PASS |

当前保持 **v1.0.0 RC2**，等待审核。

## 2026-12-14 最终收口验收

从 GitHub 功能分支 `fix/live-chat-agent-setup` 的 `d56be4a` 拉取。保持 v1.0.0 RC2。本节记录增量验证，原有未提交的 Antigravity 适配器修改未纳入。

### 问题与修复

1. 全局卡片引用派生项目会话。旧实现只撤回全局提案，派生会话仍可能处于智能执行。现在由 `server/router-global-store.ts`、`router-memory-store.ts` 和 `router-memory.ts` 统一处理撤权、旧数据核对、任务控制与事件订阅，保留独立项目授权及已提交的 Hub 事实。卡片在无权时隐藏订阅入口。
2. 原表单整批回写权限，改描述也可能重绑目录。`src/router-global.tsx` 与 `router-project-dialog.tsx` 改用显式授权动作和版本比较。旧页面、过期写入和并发第二次提交无法恢复执行权。未新增表或数据库版本。
3. 原关联查找限定当前会话，统筹模型没有使用流式回调。现在按可见项目与原 Hub 核对引用，为新任务单独选案并持久化关联。`server/router-global.ts`、`router-stream.ts`、`router-memory.ts` 和 `src/router-conversations.tsx` 实现预览、取消与同编号恢复。真实网关存在空结束标记和空函数占位，已兼容。非空调用和残缺决策仍拒绝。

### 真实环境记录

在 macOS 上用本机配置的 `deepseek-v4.1-flash`、真实 Console HTTP 接口、临时 Hub 和真实 Worker 完成同一统一会话验收。使用已登记项目的原路径与方案，在隔离副本将 Codex 收紧为只读，按现有助手更新逻辑重新生成测试副本的方案指纹，仅在副本中授予和撤销权限。没有改动正式配置、历史、项目授权或运行服务。以下编号仅属于临时中台。

| 操作 | 观察结果 |
| --- | --- |
| 普通问答 | 彩虹成因直接回答。最终一轮收到 6 次预览和 111 字符终答，无 Run。 |
| T3，agent-autoloop-console | 自动 Fast，Codex，gpt-6.1-terra，low。Run 1 实际读取 package.json，核对 node --test 入口，回传 134 字符正文。 |
| T5，Autoloop测试 | 自动 Strong，Codex，gpt-6.2-astra，high。Run 2 先说明检查计划，读取 hello_world.py，使用 Python 只读分析，报告入口、异常和可测试性，回传 436 字符正文。 |
| 查询及补充 | 查询包含 T3 与 T5。任务接口均返回 done。补充核对构建命令产生 Run 3，原生会话与 Run 1 相同并已完成。 |
| 继续和停止 | T3 继续请求获接收，Run 4 在领取前停止，Hub 返回 cancelled。此次未以真实进程验证运行中强制停止。 |
| 撤权 | 测试副本撤销 default 执行授权后，原派生会话变为 chat，原全局窗口继续 T3 产生 0 项操作。 |

早期测试遇到连接重置及网关占位字段不兼容。核对原请求并修正解析后完成上述链路。外部网络仍可能中断。真实链路通过本机 HTTP 客户端操作，浏览器回归另用受控模型和回执。未调用远程 DSH，未对生产服务进行测试。临时 Hub 和 Worker 数据已清理。

### 自动化与交付边界

- Console 和 Hub 类型检查、Vite 生产构建通过。Console 全量 139 项，133 通过，6 跳过。Hub 全量 849 项，827 通过，22 跳过，包含随机故障与状态机测试。跳过项未计为通过。
- `tests/router-global.test.ts`、`tests/router-stream.test.ts` 共 17 项通过。覆盖并发授权、旧页面拒绝、目录替换、未派发提案、排队控制和订阅撤销、重开数据库、独立会话、跨项目关联、重复请求与未知回执，以及上游流式兼容和失败处理。
- Chromium 使用独立项目与临时数据，覆盖全局窗口、任务卡片、跨项目、取消、断流原编号重试、Hub 重启、审批以及 Watchdog 恢复。远端三平台验收以本次提交对应 GitHub Actions 的 check 运行记录为准。
- 无 schema 迁移。升级时需同步更新网页与 Console。若退回旧代码，旧版本不具备本次授权保护，应暂停统筹执行。保留原始任务和回执，不自动重放。未合并、发布或部署公网。
