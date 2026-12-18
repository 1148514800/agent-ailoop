import { AntigravityPending } from "./agent-context.ts";
import { GlobalWorkbench, ProjectPolicyDialog, useProjectPolicies } from "./router-global.tsx";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Activity, CircleHelp, Bot, ClipboardCheck, Inbox, ShieldCheck, Zap, Plus, LayoutDashboard, ListTodo, LoaderCircle, Menu, Moon, PanelLeft, RefreshCw, Server, Settings2, SquarePen, Sun, Workflow, X } from "lucide-react";
import type { Pause } from "../shared/types.ts";
import { ConversationPanel, useConversations } from "./router-conversations.tsx";
import type { SendRouterMessage } from "./router.tsx";
import { ProjectDialogs, ProjectSidebar, useRouterWorkspace } from "./router-workspace.tsx";
import type { RouterProject, RouterResult } from "../shared/router.ts";
import { api, ApiError, fmtDate, messageOf } from "./data.ts";
import { useLive } from "./live.ts";
import type { Act } from "./runs.tsx";
import { Badge, Button, Confirm, Empty, ErrorLine, Heading, Notice } from "./ui.tsx";
import type { Action } from "./ui.tsx";
import { useAiConnection } from "./ai-connection.tsx";
import "./styles.css";

// An older tab may still refer to bundles removed by a console upgrade.
function loadFailure() {
  return { default: () => <div className="notice" role="alert">页面资源加载失败，请保存草稿后刷新。
    <Button onClick={() => location.reload()}>重新加载</Button></div> };
}
const WatchdogDashboard = lazy(() => import("./watchdog.tsx").then(m => ({ default: m.WatchdogDashboard }), loadFailure));
const ProactiveWork = lazy(() => import("./router-proactive.tsx").then(m => ({ default: m.ProactiveWork }), loadFailure));
const RouterInbox = lazy(() => import("./router-proactive.tsx").then(m => ({ default: m.RouterInbox }), loadFailure));
const Approvals = lazy(() => import("./approvals.tsx").then(m => ({ default: m.Approvals }), loadFailure));
const Dashboard = lazy(() => import("./dashboard.tsx").then(m => ({ default: m.Dashboard }), loadFailure));
const RouterPanel = lazy(() => import("./router.tsx").then(m => ({ default: m.RouterPanel }), loadFailure));
const Agents = lazy(() => import("./manage.tsx").then(m => ({ default: m.Agents }), loadFailure));
const Rules = lazy(() => import("./manage.tsx").then(m => ({ default: m.Rules }), loadFailure));
const EventFeed = lazy(() => import("./runs.tsx").then(m => ({ default: m.EventFeed }), loadFailure));
const RunDetail = lazy(() => import("./runs.tsx").then(m => ({ default: m.RunDetail }), loadFailure));
const Runs = lazy(() => import("./runs.tsx").then(m => ({ default: m.Runs }), loadFailure));
const ConsoleSettings = lazy(() => import("./simple-settings.tsx").then(m => ({ default: m.ConsoleSettings }), loadFailure));
const Help = lazy(() => import("./simple-settings.tsx").then(m => ({ default: m.Help }), loadFailure));
const SetupGuide = lazy(() => import("./simple-settings.tsx").then(m => ({ default: m.SetupGuide }), loadFailure));
const loadingPage = <p className="loading-line" role="status"><LoaderCircle className="spin" size={17} /> 正在打开页面…</p>;

const navigation = [
  { id: "overview", name: "运行总览", icon: LayoutDashboard },
  { id: "runs", name: "任务轮次", icon: ListTodo },
  { id: "rules", name: "自动化规则", icon: Workflow },
  { id: "agents", name: "Agent", icon: Bot },
  { id: "approvals", name: "审批中心", icon: ClipboardCheck },
  { id: "events", name: "事件动态", icon: Activity },
  { id: "settings", name: "运行设置", icon: Settings2 },
] as const;

const helpRoute = { id: "help", name: "帮助" } as const;
const defaultRoute = { id: "router", name: "新建任务" } as const;
type Session = { csrf: string };
type Theme = "dark" | "light";

function readRoute() {
  const address = location.hash.slice(1).split("?");
  const [path, part] = address[0].split("/");
  let detail: string | null = null;
  if (part) try { detail = decodeURIComponent(part); } catch { /* The invalid detail stays closed. */ }
  return { page: navigation.find((item) => item.id === path) ?? (path === "help" ? helpRoute : defaultRoute), detail, query: new URLSearchParams(address[1]) };
}

function positiveId(value: string | null) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function Brand({ simple }: { simple: boolean }) {
  return <div className="brand"><img src="/mark.svg" alt="" width="30" height="30" /><div><strong>Autoloop</strong>{!simple && <small>AGENT 工作台</small>}</div></div>;
}

function Shell({ csrf, expired, theme, setTheme }: { csrf: string; expired(): void; theme: Theme; setTheme(value: Theme): void }) {
  const [simple, setSimple] = useState(() => localStorage.getItem("autoloop-mode") !== "advanced");
  const [guide, setGuide] = useState(false);
  const [guideDismissed, setGuideDismissed] = useState(() => localStorage.getItem("autoloop-guide-dismissed") === "true");
  const [route, setRoute] = useState(() => ({ ...readRoute(), visit: 0 }));
  const [taskTarget, setTaskTarget] = useState<{ visit: number; epoch: AbortSignal; id: string }>();
  const [mobileNav, setMobileNav] = useState(false);
  const [rail, setRail] = useState(() => localStorage.getItem("autoloop-sidebar") !== "closed");
  const [reset, setReset] = useState(0);
  const [conversationReset, setConversationReset] = useState(0);
  const [freshProject, setFreshProject] = useState<string | null>(() => readRoute().query.get("project"));
  const [startedHere, setStartedHere] = useState<string>();
  const [routerPending, setRouterPending] = useState(false);
  const [adding, setAdding] = useState(false);
  const [preferredAgent, preferAgent] = useState<string>();
  const [removing, setRemoving] = useState<RouterProject | null>(null);
  const [policyDialog, setPolicyDialog] = useState<string | "all" | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [toast, setToast] = useState("");
  const [resumed, setResumed] = useState<Map<string, Pause>>(() => new Map());
  const live = useLive(expired);
  const { state, online } = live;
  const work = useRouterWorkspace(state, live.epoch, !!live.error);
  const projectPolicyKey = work.projects.map(({ id, scope }) => id + ":" + (scope ?? "")).join(",");
  const { policies, refresh: refreshPolicies } = useProjectPolicies(csrf, projectPolicyKey);
  const aiConnection = useAiConnection(csrf, expired);
  const ai = aiConnection.snapshot?.settings;
  const validProject = !work.loading && !work.projectError && !!work.project?.scope && !!work.project.execution && !work.project.error;
  const assistant = validProject ? state?.agents.find((agent) => agent.id === work.project?.execution?.agent) : undefined;
  const availability = online === false ? { label: "服务离线", tone: "red", tip: "请启动本机 Hub。" } :
    live.error ? { label: "服务离线", tone: "red", tip: "控制台暂时无法读取 Hub 状态。" } :
    !state || (!ai && !aiConnection.error) || work.loading ? { label: "正在检测", tone: "neutral", tip: "正在检查服务、AI 和项目。" } :
    ai?.connection === "failed" ? { label: "AI 连接失败", tone: "red", tip: "请到设置中重新测试 AI 连接。" } :
    !ai?.valid || !validProject ? { label: "需要配置", tone: "amber", tip: aiConnection.error || (!ai?.valid ? "请配置并启用 AI。" : "请添加可执行的项目。") } :
    ai.connection !== "verified" || !assistant?.online
      ? { label: "已配置，待验证", tone: "amber", tip: ai.connection !== "verified" ? "请测试 AI 连接。" : "当前项目的助手尚未在线。" }
      : { label: "可以使用", tone: "green", tip: "AI 连接已验证，当前项目的助手在线。" };
  useEffect(() => { localStorage.setItem("autoloop-sidebar", rail ? "open" : "closed"); }, [rail]);
  useEffect(() => {
    if (!mobileNav) return;
    const dismiss = (event: KeyboardEvent) => { if (event.key === "Escape") setMobileNav(false); };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [mobileNav]);
  useEffect(() => {
    const onHash = () => {
      const next = readRoute();
      setStartedHere(id => id === next.query.get("conversation") ? id : undefined);
      setFreshProject(next.query.get("project"));
      setRoute((previous) => ({ ...next, visit: previous.visit + Number(previous.page.id !== next.page.id || previous.detail !== next.detail) }));
      setMobileNav(false);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 5500);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => { setResumed(new Map()); setAction(null); }, [live.generation]);
  const navigate = (hash: string) => {
    if (location.hash !== hash) location.hash = hash;
    else setMobileNav(false);
  };
  const toggleMode = () => {
    if (!simple && !["router", "approvals", "settings", "help"].includes(route.page.id)) navigate("#settings");
    localStorage.setItem("autoloop-mode", simple ? "advanced" : "simple");
    setSimple(!simple);
  };
  const closeGuide = () => {
    setGuide(false);
    setGuideDismissed(true);
    localStorage.setItem("autoloop-guide-dismissed", "true");
  };
  const freshTask = () => {
    if (routerPending) return;
    setReset((value) => value + 1);
    navigate("#router?independent=1");
  };
  const addForAgent = (id?: string) => { preferAgent(id); setMobileNav(false); setAdding(true); };
  const addProject = () => addForAgent();
  const write: Act = async (path, body) => {
    try {
      return await api(path, { body, csrf });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) expired();
      throw new Error(messageOf(error));
    } finally {
      await live.refresh();
    }
  };
  const [approvalNeeded, setApprovalNeeded] = useState(false);
  const discovery = useRef("");
  useEffect(() => {
    if (!online || !state || live.error || discovery.current === csrf) return;
    discovery.current = csrf;
    void api<{ added: string[]; needsApproval: boolean }>("/router/agents/discover", { csrf, body: {} })
      .then(async ({ added, needsApproval }) => {
        setApprovalNeeded(needsApproval);
        if (added.length) await live.refresh();
        const messages = [added.length ? "已按只读权限添加 " + added.join("、") + "。可在设置中编辑。" : "",
          needsApproval ? "Antigravity 需要完全访问，请在设置中确认。" : ""];
        if (messages.some(Boolean)) setToast(messages.join(""));
      }).catch(() => setToast("助手自动检测未完成。可在设置中重新扫描。"));
  }, [online, !!state, live.error, csrf]);
  const sendRouter: SendRouterMessage = async (body, mode, signal) => {
    try {
      const result = await api<RouterResult>(mode === "direct" ? "/router/task" : "/router/message", { body, csrf, signal });
      if (!signal.aborted && result.action === "execute") void live.refresh();
      return result;
    } catch (error) {
      if (!signal.aborted && error instanceof ApiError && error.status === 401) expired();
      throw error;
    } finally {
      if (!signal.aborted && mode === "auto") void aiConnection.refresh();
    }
  };
  const writeDisabled = online !== true || !!live.error;
  const pid = route.page.id;
  const detailId = positiveId(route.detail);
  const upToDate = state && !live.error;
  const activeTask = pid === "router" ? detailId : null;
  const independent = !!detailId || route.query.get("independent") === "1";
  // Retain a visited task editor when switching pages so drafts and pending requests survive.
  const showTaskEditor = pid === "router" && independent;
  const [editorOpened, setEditorOpened] = useState(showTaskEditor);
  useEffect(() => { if (showTaskEditor) setEditorOpened(true); }, [showTaskEditor]);
  const conversationId = independent ? null : route.query.get("conversation");
  const conversations = useConversations(csrf, true);
  const freshConversation = () => { setFreshProject(null); setConversationReset((value) => value + 1); navigate("#router"); };
  const startProjectConversation = (projectId: string) => {
    setFreshProject(projectId);
    setConversationReset((value) => value + 1);
    navigate("#router?project=" + encodeURIComponent(projectId));
  };
  const openConversation = (id: string, task?: string) => navigate("#router?conversation=" + encodeURIComponent(id) +
    (task ? "&task=" + encodeURIComponent(task) : ""));
  const proactive = !independent && route.query.get("global") === "proactive";
  const watchdog = !independent && route.query.get("global") === "watchdog";
  const inbox = !independent && route.query.get("global") === "inbox";
  const globalTasks = !independent && route.query.get("global") === "tasks";
  const initialProject = !independent && !conversationId ? freshProject : null;
  const openPolicies = (focus?: string) => { setMobileNav(false); setPolicyDialog(focus ?? "all"); };
  const policiesChanged = () => { refreshPolicies(); void conversations.refresh(); };
  const newGlobalConversation = () => freshConversation();
  const visibleNavigation = simple ? navigation.filter(({ id }) => id === "settings" || id === "approvals") : navigation;
  const pendingConfirmations = state?.cards.filter((card) => card.state === "open").length ?? 0;
  const needsSetup = !ai?.valid || ai.connection === "failed" || !work.projects.some((project) => project.scope && project.execution && !project.error);
  useEffect(() => {
    if (!guideDismissed && simple && pid === "router" && !detailId && !adding && online === true &&
        (ai || aiConnection.error) && !work.loading && needsSetup) setGuide(true);
  }, [guideDismissed, simple, pid, detailId, adding, online, ai, aiConnection.error, work.loading, needsSetup]);
  const selectedChat = conversations.items.find(item => item.id === conversationId);
  const routerTitle = detailId ? "任务详情" : independent ? "新建任务" : globalTasks ? "全局任务"
    : proactive ? "主动工作" : watchdog ? "系统监督" : inbox ? "待处理事项"
    : initialProject || selectedChat?.projectId ? "项目会话" : "全局统筹";
  const pageName = simple && pid === "approvals" ? "待确认" : simple && pid === "settings" ? "设置" : route.page.name;
  const drawerId = route.query.get("details") === "1" ? detailId : positiveId(route.query.get("details"));
  const targetProject = activeTask
    ? taskTarget?.visit === route.visit && taskTarget.epoch === live.epoch ? taskTarget.id : ""
    : work.projectId;
  return <AntigravityPending.Provider value={approvalNeeded}><div className={`layout ${rail ? "" : "rail-closed"} ${pid === "router" ? "router-layout" : ""}`}>
    {mobileNav && <button className="nav-scrim" type="button" aria-label="关闭导航" onClick={() => setMobileNav(false)} />}
    <aside data-simple={simple} className={`sidebar ${mobileNav ? "sidebar-open" : ""}`} aria-label="工作台侧栏">
      <a className="brand-link" href="#router" aria-label="Autoloop 新建会话" onClick={(event) => { event.preventDefault(); freshConversation(); }}><Brand simple={simple} /></a>
      <div className="rail-primary">
        <button type="button" className="rail-command rail-new" onClick={freshConversation}>
          <SquarePen size={16} /><span>新建会话</span></button>
        {!simple && <button type="button" className="rail-command" disabled={routerPending} onClick={freshTask}>
          <Plus size={16} />新建任务</button>}
        <button type="button" className="rail-command" aria-current={globalTasks ? "page" : undefined} onClick={() => navigate("#router?global=tasks")}><ListTodo size={16} />全局任务</button>
        {!simple && <button type="button" className="rail-command" aria-current={proactive ? "page" : undefined} onClick={() => navigate("#router?global=proactive")}><Zap size={16} />主动工作</button>}
        {!simple && <a className="rail-command" href="#router?global=watchdog" aria-current={watchdog ? "page" : undefined} onClick={() => setMobileNav(false)}><ShieldCheck size={16} />系统监督</a>}
        <a className="rail-command" href="#router?global=inbox" aria-current={inbox ? "page" : undefined} onClick={() => setMobileNav(false)}><Inbox size={16} />待处理事项</a>
        <ProjectSidebar list={conversations} conversation={conversationId} openConversation={openConversation}
        leave={() => navigate("#router")} csrf={csrf} simple={simple} work={work} active={activeTask} targetProject={targetProject} pending={routerPending}
        managePolicy={(project) => openPolicies(project.id)}
        select={(project, createChat) => {
        if (routerPending) return;
        work.setProjectId(project.id);
        if (independent && !createChat) freshTask();
        else startProjectConversation(project.id);
      }} open={(id) => navigate("#router/" + id)} add={addProject} remove={(project) => { setMobileNav(false); setRemoving(project); }} />
      </div>
      <nav aria-label="主导航" className="rail-management">
        {!simple && <div className="rail-section-label">管理</div>}
        {visibleNavigation.map(({ id, name, icon: Icon }) =>
          <a key={id} href={"#" + id} aria-current={pid === id ? "page" : undefined} onClick={() => setMobileNav(false)}>
            <Icon size={16} /><span>{simple && id === "approvals" ? "待确认" : simple && id === "settings" ? "设置" : name}</span>{id === "approvals" && pendingConfirmations > 0 && <small className="nav-count">{pendingConfirmations}</small>}</a>)}
        <a href="#help" onClick={() => setMobileNav(false)} aria-current={pid === "help" ? "page" : undefined}><CircleHelp size={16} /><span>帮助</span></a>
      </nav>
      <div className="rail-mode"><button type="button" className="rail-command" onClick={toggleMode}>
        <Settings2 size={16} /><span>{simple ? "切换高级模式" : "切换简洁模式"}</span>
      </button></div>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <div className="breadcrumb"><Button className="icon-button mobile-menu" icon={Menu} aria-label="打开导航" aria-expanded={mobileNav} onClick={() => setMobileNav(!mobileNav)} />
          <Button className="icon-button desktop-menu" icon={PanelLeft} aria-label={rail ? "折叠侧栏" : "展开侧栏"} aria-expanded={rail} onClick={() => setRail(!rail)} />
          <strong>{pid === "router" ? routerTitle : pageName}</strong></div>
        <div className="top-actions">
          {simple ? <a href="#settings" className="connection-status-link" title={availability.tip}><Badge tone={availability.tone} dot>{availability.label}</Badge></a>
            : <Badge tone={online ? "green" : online === false ? "red" : "neutral"} dot>{online ? "中台在线" : online === false ? "中台离线" : "检测中"}</Badge>}
          {simple && pendingConfirmations > 0 && <a className="mobile-confirmations" href="#approvals" aria-label={pendingConfirmations + " 项待确认"}>
            <ClipboardCheck size={16} /><span>{pendingConfirmations}</span>
          </a>}
          <span className="top-divider" />
          <Button className="icon-button" icon={RefreshCw} busy={live.refreshing} aria-label="刷新状态" title="刷新状态" onClick={() => { void live.refresh(); void aiConnection.refresh(); }} />
          <Button className="icon-button" icon={theme === "dark" ? Sun : Moon} aria-label={theme === "dark" ? "切换浅色主题" : "切换深色主题"} title={theme === "dark" ? "切换浅色主题" : "切换深色主题"} onClick={() => setTheme(theme === "dark" ? "light" : "dark")} />
        </div>
      </header>
      <main className={pid === "router" ? "content router-content" : pid === "settings" ? "content settings-content" : "content"} id="main-content">
        {live.error && <ErrorLine>{live.error}{state && ` 当前显示 ${fmtDate(state.now, state.timezone, "full")} 的快照。`}</ErrorLine>}
        <Suspense fallback={loadingPage}>
        {pid === "router" && globalTasks && <GlobalWorkbench key={route.query.get("scope") ?? "all"} projects={work.projects} revision={state?.seq ?? 0}
          scope={route.query.get("scope") ?? undefined}
          open={openConversation} create={() => void newGlobalConversation()} />}
        {pid === "router" && proactive && <ProactiveWork csrf={csrf} projects={work.projects} open={openConversation} />}
        {pid === "router" && watchdog && <WatchdogDashboard csrf={csrf} />}
        {pid === "router" && inbox && <RouterInbox cards={state?.cards ?? []} />}
        {pid === "router" && !independent && !globalTasks && !proactive && !inbox && !watchdog && <ConversationPanel sidebarTitle={selectedChat?.title} key={conversationId && conversationId !== startedHere ? conversationId : "fresh:" + conversationReset}
          task={route.query.get("task") ?? route.query.get("ref")} initialProject={initialProject} csrf={csrf} id={conversationId} projects={work.projects} policies={policies} openPolicies={openPolicies} reloadProjects={work.reloadProjects} revision={state?.seq ?? 0}
          open={id => { setStartedHere(id); openConversation(id); }} changed={() => { void conversations.refresh(); void aiConnection.refresh(); }} />}
        <div className="router-host" hidden={pid !== "router" || !independent}>
          {(editorOpened || showTaskEditor) && <RouterPanel simple={simple} visible={showTaskEditor} reset={reset} id={activeTask} state={state} epoch={live.epoch} visit={route.visit} setTaskTarget={setTaskTarget}
            work={work} send={sendRouter} act={write} add={addProject} navigate={navigate} setPending={setRouterPending} online={online && !live.error} />}
        </div>
        {pid === "router" && detailId && (route.query.get("details") === "1" || drawerId) && state &&
          <RunDetail key={live.generation + ":" + (drawerId ?? detailId)} id={drawerId ?? detailId} state={state} facts={live.facts} act={write}
            close={() => navigate("#router/" + detailId)} choose={setAction} disabled={writeDisabled} />}
        {pid === "router" ? null : pid === "help" ? <Help simple={simple} /> :
          pid === "settings" ? <ConsoleSettings key={String(simple)} simple={simple} csrf={csrf} work={work} policies={policies} refreshPolicies={policiesChanged}
            connection={aiConnection} live={live} act={write} theme={theme} changeTheme={setTheme} switchMode={toggleMode} guide={() => setGuide(true)} /> : state ? <>
          {pid === "overview" && <Dashboard state={state} newTask={freshTask} />}
          {pid === "runs" && <Runs key={live.generation} state={state} query={route.query} navigate={navigate} />}
          {pid === "rules" && <Rules state={state} name={route.detail} close={() => navigate("#rules")} act={write} choose={setAction}
            disabled={writeDisabled} resumed={resumed} setResumed={(name, pause) => setResumed((previous) => new Map(previous).set(name, pause))} />}
          {pid === "agents" && <Agents state={state} act={write} />}
          {pid === "approvals" && <Approvals simple={simple} key={live.generation} state={state} act={write} disabled={writeDisabled} id={detailId} navigate={navigate} />}
          {pid === "events" && <EventFeed facts={live.facts} state={state} connection={live.stream} />}
          {pid === "runs" && detailId && <RunDetail key={live.generation + ":" + detailId} id={detailId} state={state} facts={live.facts} act={write}
            close={() => navigate("#runs" + (route.query.size ? "?" + route.query : ""))} choose={setAction}
            disabled={writeDisabled} />}
        </> : <>
          <Heading title={pageName} description="连接本机 Agent Autoloop 中台。" />
          <div className="panel">{live.error ? <Empty title="暂时无法读取中台" icon={Server}><Button icon={RefreshCw} onClick={() => void live.refresh()} busy={live.refreshing}>重新连接</Button></Empty>
            : <Empty title="正在加载中台状态" icon={LoaderCircle}>正在读取当前快照…</Empty>}</div>
        </>}
        </Suspense>
        {!simple && upToDate && pid !== "router" && <footer className="content-foot"><span>Agent Autoloop</span><span>快照 <code>#{state.seq}</code> <span className="foot-dot">·</span> {state.timezone}</span></footer>}
      </main>
    </div>
    {guide && <Suspense fallback={loadingPage}><SetupGuide work={work} connection={aiConnection} live={live} act={write} addProject={addForAgent} close={closeGuide}
      complete={() => { closeGuide(); if (!simple) toggleMode(); navigate("#router"); }} /></Suspense>}
    <ProjectDialogs preferredAgent={preferredAgent} work={work} simple={simple} configure={() => { if (guide) closeGuide(); navigate("#settings"); }} act={write} adding={adding} removing={removing} close={() => { setAdding(false); setRemoving(null); }}
      added={(id) => { work.setProjectId(id); refreshPolicies(); if (independent) freshTask(); }} />
    {policyDialog && <ProjectPolicyDialog csrf={csrf} projects={work.projects} policies={policies}
      focusProject={policyDialog === "all" ? undefined : policyDialog}
      changed={policiesChanged} close={() => setPolicyDialog(null)} />}
    {toast && <div className="toast"><Notice>{toast}<button type="button" onClick={() => setToast("")} aria-label="关闭提示"><X size={15} /></button></Notice></div>}
    {action && <Confirm action={action} disabled={writeDisabled} close={() => setAction(null)} complete={(message) => { setAction(null); setToast(message); }} />}
  </div></AntigravityPending.Provider>;
}

function App() {
  const [theme, setTheme] = useState<Theme>(() => localStorage.getItem("autoloop-theme") === "light" ? "light" : "dark");
  const [csrf, setCsrf] = useState("");
  const [failure, setFailure] = useState("");
  const [attempt, setAttempt] = useState(0);
  const expired = useCallback(() => {
    setCsrf("");
    setFailure("");
    setAttempt((value) => value + 1);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("autoloop-theme", theme);
  }, [theme]);
  useEffect(() => {
    const controller = new AbortController();
    void api<Session>("/session", { signal: controller.signal }).then((session) => {
      if (typeof session.csrf !== "string" || !session.csrf) throw new Error("无法打开本机会话，请重启 Web 控制台。");
      setCsrf(session.csrf);
    }).catch((reason) => { if (!controller.signal.aborted) setFailure(messageOf(reason)); });
    return () => controller.abort();
  }, [attempt]);
  if (csrf) return <Shell csrf={csrf} expired={expired} theme={theme} setTheme={setTheme} />;
  return <main className="session-entry">
    {failure ? <><ErrorLine>{failure}</ErrorLine><Button icon={RefreshCw} onClick={expired}>重新连接</Button></>
      : <p role="status" className="loading-line"><LoaderCircle className="spin" size={17} /> 正在连接本地控制台…</p>}
  </main>;
}

createRoot(document.getElementById("root")!).render(<App />);
