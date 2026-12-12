# Agent-Ailoop 本地重构验收

2026-12-12 · 比较本机最新 RC2 `dfdf996` 与 `refactor/console-efficiency` 的代码提交 `954059b`。保留 RC2 身份和发布门禁。本轮只在隔离工作树和临时数据目录中运行。

**结论**　历史查询、首屏加载、后台重复读取和模型输入有明确改善。业务代码净减 11 行。单次执行、CPU 和内存的差异不足以证明整体提速。全量静态资源略增。没有把本地通过的场景外推到真实模型、跨平台后台服务或正式发布。

## 基线和取舍

| 区域 | 核对结果与本轮处理 |
|---|---|
| Console Server、Router 和 API | 请求分支重复，四种模型调用对截断的处理有差异。合并同权限路由和传输，保留每种决策的独立校验。 |
| 会话、记忆、任务协调 | 任务由原消息关联，Run 由 Hub 核对。旧查询从状态索引查全部已接受操作再筛选。列表为每项另查会话、提交冲突和停止意图，统计也装配列表。改为分支索引、分页后计算和独立统计。 |
| 事件、全局协调、主动工作 | 保留精确匹配、历史认领、授权代次、原操作键、预算及增量事实。合并精确命令解析，复用检索词，取消为计数而构造任务详情的路径。 |
| Watchdog、服务管理 | 一个管理器状态请求独立取了四组 Hub 健康和状态，还重复读取监督状态。改为请求内共享。保留独立进程、管理器归属检查、维护与升级冻结。 |
| Hub、Worker、Harness | 事实序列、认领、沙盒、原生会话和恢复均有独立约束。这些模块未改动。平台启动器、CLI 探测、飞书通道和适配器存在动态引用，保留原入口。 |
| React | 原首屏包含报告渲染器，项目目录重复请求，多个页面各自启动定时器。会话、全局任务、设置的密度和状态层级不同。统一读取生命周期、分离报告资源、整理入口和状态。 |
| 安装、脚本、依赖 | 检查根目录、子项目、双击启动、平台专用脚本、构建与测试入口。六个直接运行依赖都有用途，包括延迟加载的 Markdown 和表格。未发现可安全整包移除的依赖。 |
| 测试与数据 | 保留既有用例和旧库升级路径。新增针对会话游标、权限、序列化、模型输出、管理器请求数和 Chromium 后台读取的检查。 |

## 实际改动

- `bcfe205` 建立 [本地基准](../scripts/benchmark-console.mjs)，构造历史任务、独立 Hub、模拟模型、浏览器交互和并行项目，锁定 Run 归属及操作限制。
- `6bc97eb` 在 `server/router-{memory,global}-store.ts`、`router-global.ts` 等消除每行最多三条额外应用查询。SQLite 内仍有按键的关联查询。复用 `server/sqlite.ts` 的同步写事务，替换飞书记录与记忆库中重复的提交、回滚逻辑。按顺序执行旧库升级，去掉多个版本间重复拼接的迁移代码。
- `5b0b93e` 在 `router.ts`、事件、全局协调、主动工作中共用禁止重定向的请求与限长响应解析。拒绝工具调用和截断输出，保留各自的超时、Token 限制、结构校验及权限检查。精简系统提示词，逐条计算经过 JSON 转义后的上下文长度，单次组装复用脱敏规则。
- `da16356`、`bb78574`、`41158e9` 和 `954059b` 统一视图轮询、样式和导航。删除重复定时器与失去调用方的样式。会话分组改用映射，分页合并使用集合，搜索输入防抖 180 ms。报告按需载入并复用渲染结果，升级后旧标签页缺少分块时保留过滤后的纯文本。
- `3f38323` 在 `services/manager.ts` 共享一次状态响应的读取。读失败时保留未知状态，下一次状态请求和控制操作仍重新探测。
- `86e956f` 在 `server/proxy.ts` 用方法和路径白名单替换 15 处同类路由分支。配置、会话、审批、事件签名、SSE 和管理接口保留各自的鉴权、正文及超时规则。

## 规模和计量范围

按 Git 跟踪文件统计 TS、TSX、JS、MJS、CSS、HTML 和各平台启动脚本。去掉空白和以 `//`、`/*`、`* `、`# ` 起始的整行注释。此为可重复的近似有效行，未按语法树分割行内注释。Hub 随项目维护的运行源码计入业务。测试、模拟、验收、基准和 Hub 开发脚本单列。文档、示例、CI、配置、锁文件、node_modules、生成文件、测试截图与 dist 不计入业务源码。

| 区域 | 文件数前 → 后 | 有效行前 → 后 |
|---|---:|---:|
| server | 42 → 43 | 7,741 → 7,735 |
| src | 27 → 27 | 4,409 → 4,401 |
| services | 8 → 8 | 1,122 → 1,125 |
| watchdog 与 shared | 15 → 15 | 1,156 → 1,156 |
| 根启动入口与运行脚本 | 15 → 15 | 849 → 849 |
| Hub、CLI、协议、Worker、插件与安装 | 83 → 83 | 10,411 → 10,411 |
| **业务合计** | **190 → 191** | **25,688 → 25,677** |
| 另计测试和辅助脚本 | 150 → 151 | 27,170 → 27,509 |

净减少有限。安全检查、平台路径与独立恢复流程占用的代码保留了下来。增加的业务文件只承载两处共用的 SQLite 事务。根项目直接运行依赖 6 个，Hub 为 0。两个包直接开发依赖分别为 6 个与 3 个，按包名去重为 7 个。清单与锁文件均未改动。

## 性能实测

同一台 Apple Silicon Mac，macOS 27.2.1，Node 26.13.0、Vite 7.3.8、相同依赖与生产构建。各三轮取中位数，变化按未取整值计算。[原始分轮数据和查询计划](REFACTOR_METRICS.json)可复核。一次测量的时间单位为毫秒。

| 指标 | 重构前 | 重构后 | 变化 |
|---|---:|---:|---:|
| 业务有效行 | 25,688 | 25,677 | −0.04% |
| 业务文件 | 190 | 191 | +1 |
| 第三方直接运行依赖 | 6 | 6 | 0 |
| dist 全部文件，字节 | 622,844 | 627,807 | +0.80% |
| 首屏 JS + CSS 解码字节 | 622,017 | 457,825 | −26.40% |
| 后台组件就绪，已有 Hub | 1,073.40 | 1,049.04 | −2.27% |
| 单独 Console 启动 | 97.73 | 93.64 | −4.18% |
| 空闲 Console CPU | 0.0% | 0.0% | 0.0 个百分点 |
| 空闲 Console RSS，KiB | 139,792 | 138,432 | −0.97% |
| 历史续办 Run 定位 | 0.14850 | 0.03838 | −74.16% |
| 全局统计 | 1.684 | 1.108 | −34.22% |
| 任务页含统计，30 条 | 4.145 | 2.621 | −36.78% |
| GET /api/state | 6.212 | 6.441 | +3.69% |
| 首屏 API 请求，含 SSE | 8 | 7 | −1 |
| 全局任务页空闲约 11 秒 API 请求 | 3 | 2 | −1 |
| Manager 单次状态读取发给 Hub 的请求 | 8 | 2 | −6 |
| 普通聊天 | 99.38 | 99.26 | −0.12% |
| 单任务提交到卡片已完成 | 857.29 | 857.43 | +0.02% |
| 两项目各一次并行派发和回执 | 13.19 | 16.29 | +23.52% |
| 1,000 个事件和 1,000 次重复投递 | 322.86 | 343.37 | +6.35% |
| 聊天和任务合计模型调用 | 2 | 2 | 0 |
| 消息正文 UTF-16 单元 | 3,628 | 2,968 | −18.19% |
| 模型输入正文 Token | 1,817 | 1,453 | −20.03% |
| Console 通过 / 跳过 / 失败 | 118 / 6 / 0 | 121 / 6 / 0 | +3 通过 |
| Hub 通过 / 跳过 / 失败 | 816 / 22 / 0 | 816 / 22 / 0 | 一致 |

### 如何解读和复测

1. 在准备好依赖和 Playwright Chromium 的隔离源码目录运行 `npm run build`，然后运行 `node scripts/benchmark-console.mjs <新输出目录>`。基线用 `git archive dfdf996` 展开的独立目录，复制同一份基准脚本并使用相同依赖。每轮换新输出目录。可选 `BENCH_TOKENIZER` 指向外置 js-tiktoken 1.0.21 模块的绝对路径。使用 o200k_base 分条编码消息正文，不含协议包裹，不代表供应商计费。可追加 `--views` 导出全套截图，新版再加 `--verify` 验证首屏、溢出、轮询与分块失败。不要在存有真实配置的目录跑基准。
2. 数据库夹具包含 1,000 条 Task、快照和已接受的续办。预热后每轮分别采样 301 次 Run 定位、51 次统计、31 次分页。实际对调用的 SQL 运行 `EXPLAIN QUERY PLAN`。原来是 `router_messages_session (session_id=? AND sequence<?)` 和 `router_task_actions_pending (status=?)`。现在是 `MERGE (UNION ALL)`，直接路径命中 `router_messages_by_run`，续办路径命中覆盖索引 `router_accepted_run (run_id=?)` 后回查原消息。两个分支都校验会话和游标。全局统计仍会遍历符合筛选范围的数据，未建立第二套计数状态。
3. Console 单独启动每轮 5 次，计时至 /api/session 成功。另取 service-soak 的启动段，前后交替各 5 次，从管理器启动 Watchdog 前到 Console 会话可用、监督状态已读取且 Hub 报告测试 Worker 在线。每次都用新目录、随机回环端口和已运行的夹具 Hub。计时结束后关闭隔离实例。系统登录、安装依赖、Hub 冷启动、桌面双击至浏览器绘完的总时间未测量。
4. 空闲值取打开全局任务页后 11 次间隔约一秒的 ps 采样中位数，仅计 Console 进程。0.0% 表示低于显示精度。状态接口每轮经 Playwright 请求 41 次，包含读取正文。Manager 请求数用本地计数 Hub 对比，原版新断言实测 8 次，新版 2 次，第二次读取仍会访问 Hub。浏览器首屏项目请求从两次降至一次。全局任务兜底周期从 3 秒调至 6 秒，仍随修订刷新。页面隐藏只暂停视图轮询，SSE 和基础健康核对仍工作。
5. 普通聊天从点击到消息可见，单任务包含真实 Console、Hub 的领取与回执、前端展示。模型是回环模拟服务，Worker 回执由夹具提交。双项目断言同时持有两个不同目录的 Job，事件逐条校验去重。未测真实推理或 CLI 运行时长。除聊天和任务各调用一次，刷新和视图切换没有额外模型请求。精确任务命令不调用模型另有测试。
6. **负向结果复查**　完整场景的部分采样和其他本地测试重叠。双项目和事件两项在关闭浏览器及 Console 后直接调用未修改的 Hub。移除前序浏览器和 Console 工作负载，单独保留相同事件、重复校验和双项目操作，交替各跑 7 次。中位数分别为双项目 4.690 → 4.693 ms、事件 290.921 → 291.094 ms。未稳定复现完整场景中的差距，仍保留原测量。状态接口三轮范围分别为 5.75–7.46 和 5.83–7.23 ms。当前不能据此认定这些路径加速，或断言回退完全消失。分块加载省去首页未用的渲染器，增加了全包开销和首次看报告时的额外请求。

## 界面与使用

沿用系统中文字体、14 px 基础字号、1.5 倍行高，正文报告用 1.7 倍行高。主卡片圆角 14 px，小控件 9 px，通用间距 20 px。明暗主题共用背景、表面、分隔、强调和状态变量。图标配合文字或可访问名称，状态同时用颜色和标签表达。侧栏保留新建会话、单次任务、项目、历史、全局任务、主动工作、监督、待处理事项和设置。

新会话在输入区选择项目和执行策略。已有会话把正文留给对话和任务卡，输入区不覆盖结果。卡片保留目标、项目、助手、最近进展、可点击的 Run 编号和必要控制。报告、订阅和诊断按需展开。全局页支持筛选和返回原会话。设置按 AI 连接、执行助手与项目、远程控制、常规、事件来源和后台运行分组。窄屏让控件换行，长表格及代码在各自的区域滚动。

### Chromium 截图

截图仅有模拟数据和测试项目。临时项目名、时间、轮询时点不同，可能显示不同核对阶段。桌面 1440×900，笔记本 1280×820，窄窗 820×780，手机视口 390×844。新版 16 个画面的文档横向溢出均为 0 px。移动端为桌面 Chromium 视口模拟，未在实体手机上测试。

| 页面 | 重构前 | 重构后 |
|---|---|---|
| 新会话 | [原图](screenshots/refactor/before/home.png) | [新图](screenshots/refactor/after/home.png) |
| 持续会话与任务卡 | [原图](screenshots/refactor/before/task.png) | [新图](screenshots/refactor/after/task.png) |
| 全局任务 | [原图](screenshots/refactor/before/tasks.png) | [新图](screenshots/refactor/after/tasks.png) |
| 待确认 | [原图](screenshots/refactor/before/approvals.png) | [新图](screenshots/refactor/after/approvals.png) |
| 待处理事项 | [原图](screenshots/refactor/before/inbox.png) | [新图](screenshots/refactor/after/inbox.png) |
| 主动工作 | [原图](screenshots/refactor/before/proactive.png) | [新图](screenshots/refactor/after/proactive.png) |
| 设置 | [原图](screenshots/refactor/before/settings.png) | [新图](screenshots/refactor/after/settings.png) |
| 深色会话 | [原图](screenshots/refactor/before/dark.png) | [新图](screenshots/refactor/after/dark.png) |
| 窄窗 | [原图](screenshots/refactor/before/narrow.png) | [新图](screenshots/refactor/after/narrow.png) |
| 手机会话 | [原图](screenshots/refactor/before/mobile.png) | [新图](screenshots/refactor/after/mobile.png) |
| 手机报告和表格 | [原图](screenshots/refactor/before/result-mobile.png) | [新图](screenshots/refactor/after/result-mobile.png) |
| 手机全局任务 | [原图](screenshots/refactor/before/tasks-mobile.png) | [新图](screenshots/refactor/after/tasks-mobile.png) |
| 手机审批 | [原图](screenshots/refactor/before/approvals-mobile.png) | [新图](screenshots/refactor/after/approvals-mobile.png) |
| 手机待处理事项 | [原图](screenshots/refactor/before/inbox-mobile.png) | [新图](screenshots/refactor/after/inbox-mobile.png) |
| 手机主动工作 | [原图](screenshots/refactor/before/proactive-mobile.png) | [新图](screenshots/refactor/after/proactive-mobile.png) |
| 手机深色设置 | [原图](screenshots/refactor/before/settings-mobile.png) | [新图](screenshots/refactor/after/settings-mobile.png) |

| 首页改版前 | 首页改版后 |
|---|---|
| ![原首页](screenshots/refactor/before/home.png) | ![新首页](screenshots/refactor/after/home.png) |
| ![原任务卡](screenshots/refactor/before/task.png) | ![新任务卡](screenshots/refactor/after/task.png) |

## 验收与兼容

| 运行项 | 实际结果 |
|---|---|
| Console 类型检查、生产构建与单元集成 | `npm run typecheck`、`npm run build`、`npm test` 通过。最终 127 项中 121 通过、6 项 Windows 专用测试跳过。覆盖模型配置、助手、方案、项目、权限、飞书、审批、中文召回、补充续办与停止、事件、预算、维护、加密备份及异常恢复。 |
| 新增专项 | 通过。Run 回查隔离会话、游标和操作状态，转义文本不突破上下文预算，分类器拒绝截断或带工具的输出。扩展管理器测试验证每个请求重新核对。Chromium 验证隐藏后 6.5 秒内无全局任务轮询，重新显示后读取一次，拦截 Markdown 分块后仍能读到报告。隐藏状态由测试注入 visibilitychange。 |
| Hub 全量 | 在 agent-autoloop 中执行类型检查、格式检查和全套测试。838 项中 816 通过、22 跳过、0 失败。包含种子 24301 的 200,000 步确定性故障模拟与状态机测试。 |
| 深度模拟 | `npm run test:nightly` 两项通过并完成 benchmark。实际强杀 1,000 次后已提交日志和投影保留，捕获 33 个注入变异。 |
| 浏览器 | `npm run test:browser -- --screenshots` 与 `npm run test:watchdog-browser` 基线和最终版均通过。覆盖向导、连接切换、模拟 Antigravity、任务卡、报告、审批、重试取消、会话隔离、协调、离线核对、真实 Console 重启及监督进程强杀。 |
| 后台和升级 | `node scripts/verify-rc2-upgrade.mjs` 通过，目标启动失败后旧 Console 恢复且门禁仍冻结。`npm run test:worker-runtime` 通过，真实 Worker 强杀、账本恢复、一分钟超时和未重复执行均核对。管理器不接管遗留外部进程。 |
| 稳定性与 SSE | `npm run test:service-soak -- 180` 基线 180.274 秒，重构后 180.794 秒。各完成 14 个任务，14 个重复事件无重复执行，队列和未知数最终均为 0。基线 10 次断流恢复 10 次，重构后 11 次恢复 11 次。各有 12 次组件重启、7 轮维护。另有分片 UTF-8、同序号去重、重连锚点和 Hub 身份变化测试。短测不能证明长期无泄漏。 |
| 旧库与回退 | v1、v7、v8 迁移测试通过。用真实 RC2 存储代码写入隔离 v9 夹具，对比旧版 → 新版 → 旧版的会话、Task、初始和续办 Run 关联、主动策略和设置，读取值相同。未使用生产数据。 |

**兼容处理**　保留 schema 9 和协议。首次打开旧库会执行 `CREATE INDEX IF NOT EXISTS router_accepted_run ON router_task_actions(run_id,task_id) WHERE status='accepted'`。旧代码可以忽略该索引，无需删除数据。迁移与事务继续拒绝不支持的版本。升级测试期间发现迁移表初稿把同版的两步分开，导致重复列，已合并回 v6 并重跑。首次界面测试还发现任务标题与原文出现重复定位，已用任务编号标识。两项均为本轮中间回归。旧版重复读取已用请求计数复现。

未来切换安装前应按[备份和升级流程](BACKUP_AND_UPGRADE.md)冻结领取、核实任务状态、保存加密备份并验证。遇到失败保留冻结和原记录，在隔离目录恢复并核对 Hub 身份和事实连续性。勿用旧副本覆盖仍有新回执的运行目录。

## 未完成项与维护建议

- 本轮只做本地重构。[RC2 发布门禁](V1.0.0_RC2_REPORT.md)保持原状态。未推送、发布、部署、替换桌面正式安装或重启正式服务。未改远程 DSH、模型密钥或真实事件路由。
- Windows、Linux、远端三平台 CI、实体手机、真实模型和 Codex、Antigravity、DSH、Claude Code 调用、外部飞书与 GitHub 投递、完整旧生产数据升级仍未验收。真实 Worker 进程测试使用隔离命令。模拟成功不能证明模型路由质量或真实原生会话可续办。
- 1 小时、24 小时负载与跨平台孤儿进程矩阵仍待执行。建议保留当前基准继续跟踪日志增长、RSS 趋势、首个报告加载时间、接口尾延迟与超过千条记录时的统计开销。缺少修订通知时全局任务页的后台刷新可能比原先晚约 3 秒，操作提交仍重新核对。
- 维持小批量修改和可复现实验。优先在同一空闲主机上交替做长样本回归，随后在明确授权的环境中核对真实模型的路由准确率、权限和 CLI 续办。未满足正式发布条件。
