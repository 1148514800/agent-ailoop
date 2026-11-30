import { useEffect, useRef, useState } from "react";
import type { FeishuChatStatus } from "../shared/types.ts";
import { AiConnection } from "./ai-connection.tsx";
import type { AiConnectionState } from "./ai-connection.tsx";
import { api } from "./data.ts";
import type { Live } from "./live.ts";
import { LocalAgents } from "./local-agents.tsx";
import type { RouterWorkspace } from "./router-workspace.tsx";
import type { Act } from "./runs.tsx";
import { Button, Heading, Panel, TextLink } from "./ui.tsx";

type Setup = {
  work: RouterWorkspace;
  connection: AiConnectionState;
  live: Live;
  act: Act;
  addProject(): void;
};

const feishuLabels = { disabled: "未启用", setup: "待配置", connecting: "正在连接", listening: "正在监听", reconnecting: "正在重连" };

export function SimpleSettings({ work, connection, live, act, addProject, theme, changeTheme, advanced, guide }: Setup & {
  theme: "dark" | "light"; changeTheme(theme: "dark" | "light"): void; advanced(): void; guide(): void;
}) {
  const [feishu, setFeishu] = useState<FeishuChatStatus | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const refresh = () => void api<FeishuChatStatus>("/feishu/status", { signal: controller.signal })
      .then(setFeishu).catch(() => { if (!controller.signal.aborted) setFeishu(null); });
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, []);
  const assistant = live.state?.agents.find((agent) => agent.id === work.project?.execution?.agent);
  const feishuApproval = live.state?.channels.find((channel) => channel.id === "feishu");
  return <>
    <Heading title="设置" />
    <div className="settings-grid simple-settings">
      <Panel title="常规">
        <div className="setup-copy">
          <div className="segmented" aria-label="主题">
            <button type="button" aria-pressed={theme === "light"} onClick={() => changeTheme("light")}>浅色</button>
            <button type="button" aria-pressed={theme === "dark"} onClick={() => changeTheme("dark")}>深色</button>
          </div>
          <Button onClick={advanced}>切换高级模式</Button>
        </div>
      </Panel>
      <Panel title="AI 连接"><AiConnection connection={connection} saved={work.reloadProjects} /></Panel>
      <Panel title="执行助手">
        <div className="setup-copy">
          <p>{live.state?.agents.map((agent) => agent.name).join("、") || "暂无已配置的助手。"}</p>
          <p>{work.project?.execution && !work.project.error
            ? "当前项目的助手 " + work.project.execution.name + " · " + (live.online && !live.error && assistant?.online ? "在线" : "待验证")
            : work.project?.error || work.projectError || "请添加项目并选择执行助手。"}</p>
          <Button onClick={addProject}>添加项目</Button>
        </div>
      </Panel>
      <Panel title="远程控制">
        <div className="setup-copy">
          <p>飞书私聊 {feishu ? feishuLabels[feishu.entry] : "状态待检查"}。</p>
          <p>飞书确认通知 {feishuApproval ? (feishuApproval.online ? "在线" : "离线") : live.state ? "未配置" : "状态待检查"}。</p>
          {feishu?.error && <p role="alert">{feishu.error}</p>}
          {feishu?.entry === "listening" && <p>{feishu.receive === "verified" ? "已收到授权私聊。" : "私聊接收待验证。"}</p>}
          <details><summary>配置飞书</summary><p>在本机安装并授权 lark-cli，按仓库内 <code>docs/feishu-chat.md</code> 配置允许使用的账户和项目。配置好后重启控制台。</p></details>
        </div>
      </Panel>
      <LocalAgents act={act} simple />
      <Panel title="帮助"><div className="setup-copy">
        <TextLink to="#help">快速使用与常见问题</TextLink>
        <Button onClick={guide}>打开首次使用引导</Button>
      </div></Panel>
    </div>
  </>;
}

export function SetupGuide({ work, connection, live, act, addProject, close, complete }: Setup & { close(): void; complete(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selectedStep, setSelectedStep] = useState<number>();
  const projectReady = work.projects.some((project) => project.scope && project.execution && !project.error);
  const assistantReady = projectReady || !!live.state?.agents.length;
  const ready = [!!connection.snapshot?.settings.valid && connection.snapshot.settings.connection !== "failed", assistantReady, projectReady];
  const first = ready.indexOf(false);
  const step = selectedStep ?? (first === -1 ? 2 : first);
  const titles = ["连接 AI", "添加执行助手", "添加项目"];
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} className="dialog setup-guide" aria-labelledby="setup-title" onCancel={(event) => { event.preventDefault(); close(); }}>
    <div className="dialog-head"><h2 id="setup-title">首次使用引导</h2></div>
    <ol className="setup-steps">{titles.map((title, index) => <li key={title}>
      <Button aria-current={step === index ? "step" : undefined} onClick={() => setSelectedStep(index)}>
        {index + 1} {title}{ready[index] ? " ✓" : ""}
      </Button>
    </li>)}</ol>
    <div className="setup-copy">
      {step === 0 && <AiConnection connection={connection} guided saved={() => { work.reloadProjects(); setSelectedStep(undefined); }} />}
      {step === 1 && <>
        <p>执行助手负责读取文件、修改代码、运行程序和完成实际任务。</p>
        <p>扫描能检查本机安装情况。Codex、DeepSeek Harness、Claude Code 和 Antigravity 的登录与授权在各自的 CLI 中完成。</p>
        <LocalAgents simple act={act} />
        <p>添加项目时选择助手即可使用默认执行设置。需要按任务选择模型时，可在高级模式编辑执行方案。</p>
      </>}
      {step === 2 && <>
        <p>选择一个本机工程目录，并指定负责该项目的助手。</p>
        <Button onClick={addProject}>添加项目</Button>
        {!assistantReady && <p>请先添加一个执行助手。</p>}
      </>}
    </div>
    <div className="dialog-actions">
      <Button onClick={close}>稍后继续</Button>
      {first === -1 ? <Button variant="primary" onClick={complete}>开始使用</Button> :
        step < 2 && <Button variant="primary" disabled={!ready[step]} onClick={() => setSelectedStep(step + 1)}>下一步</Button>}
    </div>
  </dialog>;
}

export function Help({ simple }: { simple: boolean }) {
  return <>
    <Heading title="帮助" />
    <div className="settings-grid simple-settings help-grid">
      <Panel title="快速开始"><ol>
        <li>从侧栏添加项目，选择目录和执行助手。</li>
        <li>点击新建任务，选好项目并描述要完成的事。</li>
        <li>任务结束后，从侧栏打开任务阅读或复制结果。</li>
        <li>有待你确认的事项时，打开侧栏的「待确认」并提交答复。</li>
        <li>需要飞书私聊时，打开「设置 → 远程控制」查看配置方法。</li>
      </ol></Panel>
      <Panel title="常见问题"><div className="setup-copy">
        <details><summary>为什么任务没有执行或一直等待？</summary><p>检查 AI 是否已配置、项目目录是否仍可访问，以及执行助手是否在线。等候期间可在任务里查看执行详情。</p></details>
        <details><summary>为什么需要确认？</summary><p>助手需要你补充信息或决定下一步。提交答复后，已配置的任务会按原流程继续。</p></details>
        <details><summary>如何更换模型或助手？</summary><p>进入设置查看 AI 连接和执行助手。精细的任务选型可以在高级模式下配置。</p></details>
        <details><summary>如何查看详细执行过程？</summary><p>打开历史任务，点击「查看执行详情」，再选择具体执行记录。</p></details>
        <details><summary>如何启动与关闭系统？</summary><p>Windows 和 macOS 使用项目根目录的启动与关闭脚本。通过终端启动的控制台可用 Ctrl+C 停止。</p></details>
      </div></Panel>
      {!simple && <Panel title="高级概念"><dl className="setup-glossary">
        <dt>Router</dt><dd>理解任务并决定直接回答还是执行。</dd>
        <dt>Hub</dt><dd>记录任务、审批与执行结果。</dd>
        <dt>Worker</dt><dd>从 Hub 领取任务并调用执行助手。</dd>
        <dt>Source / Channel</dt><dd>前者提交事件，后者转发通知和审批。</dd>
        <dt>Rule / Run / Session</dt><dd>规则匹配事件，轮次记录一次工作，Session 关联助手的续办会话。</dd>
        <dt>执行方案</dt><dd>按任务条件匹配助手、模型和能力。</dd>
      </dl></Panel>}
    </div>
  </>;
}
