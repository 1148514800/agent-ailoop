import { EventSourceSettings } from "./event-source-settings.tsx";
import { ServiceSettingsPanel } from "./service-settings.tsx";
import { Settings } from "./manage.tsx";
import { CircleHelp, Cable, Layers, Plus, ShieldCheck, SlidersHorizontal, Radio, Sun, Moon, Bot, Plug, Activity } from "lucide-react";
import { usePolling } from "./live.ts";
import { useEffect, useRef, useState } from "react";
import type { FeishuChatStatus } from "../shared/types.ts";
import type { ProjectPolicy } from "../shared/router-global.ts";
import { AiConnection } from "./ai-connection.tsx";
import type { AiConnectionState } from "./ai-connection.tsx";
import { feishuLabels } from "./data.ts";
import type { Live } from "./live.ts";
import { LocalAgents } from "./local-agents.tsx";
import { ProjectPoliciesPanel } from "./router-global.tsx";
import type { RouterWorkspace } from "./router-workspace.tsx";
import type { Act } from "./runs.tsx";
import { PlanDialog } from "./execution-plans.tsx";
import { TierDialog, executionLabel, projectChoices, tierChoice, tiers, type TierEditor } from "./conversation-execution.tsx";
import { MODEL_PROFILES, type ExecutionPlan, type GlobalTier, type ModelProfile, type RouterProject } from "../shared/router.ts";
import { Button, Heading, Panel, Select, TextLink } from "./ui.tsx";

type Setup = {
  work: RouterWorkspace;
  connection: AiConnectionState;
  live: Live;
  act: Act;
  addProject(agent?: string): void;
};

function ProjectTiers({ project, defaults, act, changed }: {
  project?: RouterProject; defaults: GlobalTier[]; act: Act; changed(): void;
}) {
  const [editing, edit] = useState<{ project: RouterProject; editor: TierEditor } | { tier: ModelProfile; current?: GlobalTier }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const choices = project ? projectChoices(project) : [];
  return <>
    {MODEL_PROFILES.map(tier => {
      const { label, icon: Icon } = tiers[tier];
      const name = tier === "fast" ? "Fast" : "Strong";
      const { item, local, editor } = tierChoice(choices, tier);
      const current = defaults.find(entry => entry.plan.globalTier === tier);
      const inherited = !!item?.plan?.globalTier;
      const saved = project ? (inherited ? item?.config : local?.config) : current?.execution;
      const details = saved ? executionLabel(saved) : current ? "此项目无法使用全局档位" : "未设置";
      const action = inherited ? "自定义" : saved ? "编辑" : "设置";
      const source = inherited ? "恢复项目设置" : "跟随全局";
      const switchSource = async () => {
        if (!project || !current || !local) return;
        setBusy(true); setError("");
        try {
          await act("/router/plans/source", { projectId: project.id, scope: project.scope, tier, inherit: !inherited,
            revision: current.revision, localRevision: project.executionRevisions?.[local.id] });
          changed();
        } catch (err) { setError(err instanceof Error ? err.message : "切换失败，请刷新后重试。"); }
        finally { setBusy(false); }
      };
      const badge = project && saved ? inherited ? "跟随全局" : "项目自定义" : tier === "fast" ? "简单任务" : "复杂任务";
      return <div key={tier} className="assistant-row saved-agent">
        <span className="assistant-avatar" data-kind={tier}><Icon size={18} /></span>
        <div className="assistant-label">
          <strong>{label}<span>{badge}</span></strong>
          <small title={details}>{details}</small>
          {project && local && current && project.execution?.worker === current.execution.worker &&
            <button className="tier-source" aria-label={name + " " + source} disabled={busy} onClick={switchSource}>{source}</button>}
        </div>
        <Button aria-label={action + " " + name} disabled={busy}
          onClick={() => edit(project ? { project, editor } : { tier, current })}>{action}</Button>
      </div>;
    })}
    {error && <p role="alert">{error}</p>}
    {editing && ("project" in editing
      ? <TierDialog {...editing} act={act} changed={changed} close={() => edit(undefined)} />
      : <PlanDialog projects={[]} act={act} changed={changed} close={() => edit(undefined)}
          manual={{ shortcut: editing.tier, plan: editing.current?.plan, globalRevision: editing.current?.revision }} />)}
  </>;
}

export function AssistantSettings({ work, live, act, simple }: Pick<Setup, "work" | "live" | "act"> & { simple: boolean }) {
  const [individual, setIndividual] = useState(false);
  const [selected, select] = useState("");
  const [editor, edit] = useState<{ project: RouterProject; plan?: ExecutionPlan } | { all: true; id?: string }>();
  const projects = work.projects.filter(item => item.scope && !item.error);
  const project = projects.find(item => item.id === (selected || work.projectId)) ?? projects[0];
  const plans = project?.plans?.filter(plan => !plan.globalTier && !plan.proactiveOnly && plan.enabled) ?? [];
  const close = () => edit(undefined);
  const global = simple && !individual;
  const ready = (global || !!project) && !work.loading && !work.projectError;
  return <>
    <LocalAgents act={act} simple agents={live.state?.agents} revision={live.state?.rulesRevision} connected={!!live.online && !live.error} />
    <Panel icon={Layers} title={simple ? "项目档位" : "执行组合"} className={simple ? "tier-settings" : "combination-settings"}
      extra={simple ? <div className="tier-scope" role="group" aria-label="档位范围">
        <button aria-pressed={global} onClick={() => setIndividual(false)}>全局默认</button>
        <button aria-pressed={individual} onClick={() => setIndividual(true)}>项目单独设置</button>
      </div> : <Button icon={Plus} disabled={!ready} onClick={() => edit({ project })}>新增组合</Button>}>
      <div className="agent-library">
        {!global && project && <Select label="所属项目" choices={projects.map(item => [item.id, item.name])} value={project.id} onChange={select} />}
        {!ready ? <p className="muted">{work.projectError || (work.loading ? "正在读取项目…" : "添加项目后即可配置执行方式。")}</p> :
          simple ? <ProjectTiers key={global ? "" : project.id} defaults={work.globalTiers} project={global ? undefined : project} act={act} changed={work.reloadProjects} /> :
          !plans.length ? <p className="muted">这个项目还没有保存的组合。</p> : plans.map(plan => {
            const { name, model, effort, use } = plan.execution;
            const label = plan.shortcut ? (plan.shortcut === "fast" ? "Fast" : "Strong") + " · " + name :
              plan.manualOnly ? name : plan.name;
            const details = [!plan.manualOnly && name, model || "默认模型", effort || (use === "antigravity" ? "随模型" : "默认强度")].filter(Boolean).join(" · ");
            return <div key={plan.id} className="assistant-row saved-agent">
              <div className="assistant-label"><strong title={label}>{label}</strong><small title={details}>{details}</small></div>
              <Button aria-label={"编辑组合 " + label + " · " + details}
                onClick={() => edit(plan.projects.length === 1 ? { project, plan } : { all: true, id: plan.id })}>
                {plan.projects.length === 1 ? "编辑" : "管理共享方案"}
              </Button>
            </div>;
          })}
        {!simple && <Button variant="quiet" className="all-plans" disabled={work.loading || !!work.projectError} onClick={() => edit({ all: true })}>管理全部方案</Button>}
      </div>
    </Panel>
    {editor && <PlanDialog act={act} projects={work.projects} close={close} changed={work.reloadProjects}
      initialPlanId={"all" in editor ? editor.id : undefined}
      manual={"all" in editor ? undefined : { ...editor, shortcut: editor.plan?.shortcut }} />}
  </>;
}

export function ConsoleSettings({ csrf, work, policies, refreshPolicies, connection, live, act, theme, changeTheme, switchMode, guide, simple }: Omit<Setup, "addProject"> & {
  csrf: string; policies: ProjectPolicy[]; refreshPolicies(): void; simple: boolean;
  theme: "dark" | "light"; changeTheme(theme: "dark" | "light"): void; switchMode(): void; guide(): void;
}) {
  const { data: feishu } = usePolling<FeishuChatStatus>("/feishu/status", 5000);
  const feishuApproval = live.state?.channels.find((channel) => channel.id === "feishu");
  const sections = [
    ["models", "模型与助手", Bot], ["projects", "项目授权", ShieldCheck], ["services", "接入与服务", Plug],
    ["general", "常规", SlidersHorizontal], ["diagnostics", "运行诊断", Activity],
  ] as const;
  const [section, select] = useState<typeof sections[number][0]>("models");
  return <>
    <Heading title={simple ? "设置" : "运行设置"}>
      <Button variant="quiet" icon={CircleHelp} aria-label="打开首次使用引导" onClick={guide}>使用引导</Button>
    </Heading>
    <div className="settings-sections" role="group" aria-label="设置分类">
      {sections.map(([id, title, Icon]) => (id !== "diagnostics" || !simple) &&
        <button key={id} type="button" aria-pressed={section === id} onClick={() => select(id)}>
          <Icon size={17} aria-hidden="true" />{title}
        </button>)}
    </div>
    <div className="preferences simple-settings">
      <div className="settings-section" hidden={section !== "models"}>
        <Panel icon={Cable} title="AI 连接" className="connection-panel">
          <AiConnection connection={connection} saved={work.reloadProjects} />
        </Panel>
        <AssistantSettings simple={simple} work={work} live={live} act={act} />
      </div>
      <div className="settings-section" hidden={section !== "projects"}>
        <Panel icon={ShieldCheck} title="项目授权" className="policy-settings">
          <ProjectPoliciesPanel csrf={csrf} projects={work.projects} policies={policies} changed={refreshPolicies} />
        </Panel>
      </div>
      <div className="settings-section" hidden={section !== "services"}>
        <Panel icon={Radio} title="飞书" className="feishu-settings">
          <div className="setup-copy">
            <div className="preference-line"><span>私聊入口</span><span>{feishu ? feishuLabels[feishu.entry] : "检测中"}</span></div>
            <div className="preference-line"><span>审批通知</span><span>{feishuApproval ? (feishuApproval.online ? "在线" : "离线") : live.state ? "未配置" : "检测中"}</span></div>
            {feishu?.error && <p role="alert">{feishu.error}</p>}
            {feishu?.entry === "listening" && <p>{feishu.receive === "verified" ? "已收到授权私聊。" : "私聊接收待验证。"}</p>}
            <details><summary>配置飞书</summary><p>安装并授权 lark-cli，按 <code>docs/feishu-chat.md</code> 配置账户和项目后重启控制台。</p></details>
          </div>
        </Panel>
        <div className="system-settings"><EventSourceSettings csrf={csrf} projects={work.projects} /><ServiceSettingsPanel csrf={csrf} /></div>
      </div>
      <div className="settings-section" hidden={section !== "general"}>
        <Panel icon={SlidersHorizontal} title="常规">
          <div className="setup-copy">
            <div className="preference-line"><span>外观</span>
              <div className="segmented" aria-label="主题">
                <button type="button" aria-pressed={theme === "light"} onClick={() => changeTheme("light")}><Sun size={16} /> 浅色</button>
                <button type="button" aria-pressed={theme === "dark"} onClick={() => changeTheme("dark")}><Moon size={16} /> 深色</button>
              </div>
            </div>
            <div className="preference-line"><span>界面模式</span><Button onClick={switchMode}>{simple ? "切换高级模式" : "切换简洁模式"}</Button></div>
            <div className="preference-line"><span>帮助</span><TextLink to="#help">快速使用与常见问题</TextLink></div>
          </div>
        </Panel>
      </div>
      {!simple && section === "diagnostics" && <Settings live={live} />}
    </div>
  </>;
}

export function SetupGuide({ work, connection, live, act, addProject, close, complete }: Setup & { close(): void; complete(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [savedAgent, setSavedAgent] = useState<string>();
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
    <div className="dialog-head"><h2 id="setup-title">首次使用引导</h2><small>{ready.filter(Boolean).length} / 3 已配置</small></div>
    <p>先连接 AI 就能聊天。需要助手操作文件时，再添加助手和项目。</p>
    <ol className="setup-steps">{titles.map((title, index) => <li key={title}>
      <Button aria-current={step === index ? "step" : undefined} onClick={() => setSelectedStep(index)}>
        {index + 1} {title}{ready[index] ? " ✓" : ""}
      </Button>
    </li>)}</ol>
    <div className="setup-copy">
      {step === 0 && <AiConnection connection={connection} guided saved={() => { work.reloadProjects(); setSelectedStep(undefined); }} />}
      {step === 1 && <>
        <p>执行助手负责读取文件、修改代码、运行程序和完成实际任务。</p>
        <p>打开控制台时会自动添加支持只读权限的本机助手。Codex、DeepSeek Harness、Claude Code 和 Antigravity 的登录与授权在各自的 CLI 中完成。</p>
        <LocalAgents simple act={act} agents={live.state?.agents} revision={live.state?.rulesRevision} connected={!!live.online && !live.error} onSaved={id => { setSavedAgent(id); setSelectedStep(2); }} />

      </>}
      {step === 2 && <>
        <p>选择一个本机工程目录，并指定负责该项目的助手。</p>
        {savedAgent && <p role="status">已添加 {live.state?.agents.find(agent => agent.id === savedAgent)?.name ?? savedAgent}，添加项目时会为你选中。</p>}
        <Button onClick={() => addProject(savedAgent)}>添加项目</Button>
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
    <Heading title="帮助" description="从一次对话开始，了解怎样让助手处理项目任务。" />
    <div className="settings-grid simple-settings help-grid">
      <Panel title="快速开始"><ol>
        <li>打开「新建会话」，直接提问或点一个示例，补充内容后再发送。</li>
        <li>从侧栏添加项目，填写名称、目录、执行助手和可选的项目描述。</li>
        <li>在「设置 → 项目授权」或聊天栏「项目授权」中统一开启项目的可见性与执行权限。</li>
        <li>描述任务后，AI 会自动匹配项目。Fast 适合快速处理，Strong 适合深入分析。</li>
        <li>在同一个聊天窗口中可以连续处理不同项目的任务、查询进度，或继续、补充、停止已有任务。</li>
        <li>需要手动指定时，可在输入框下方选择目标项目和执行档位，或从项目菜单创建单项目会话。</li>
      </ol></Panel>
      <Panel title="常见问题"><div className="setup-copy">
        <details><summary>为什么任务没有执行或一直等待？</summary><p>检查 AI 是否已配置、项目目录是否仍可访问，以及执行助手是否在线。等候期间可在任务里查看执行详情。</p></details>
        <details><summary>为什么需要确认？</summary><p>助手需要你补充信息或决定下一步。提交答复后，已配置的任务会按原流程继续。</p></details>
        <details><summary>如何更换模型或助手？</summary><p>进入「设置 → 执行助手」修改助手默认值。在「项目档位」设置全局 Fast 和 Strong。需要例外时选择「项目单独设置」。普通执行组合可在高级模式的「运行设置」中管理。</p></details>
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
