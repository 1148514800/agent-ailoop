import { useEffect, useMemo, useState } from "react";
import { FolderOpen, Folder, History, Plus, Search, ShieldCheck, SquarePen, FolderMinus, X } from "lucide-react";
import { routerProjectOf } from "../shared/router.ts";
import type { GlobalTier, RouterHistory, RouterProject } from "../shared/router.ts";
import type { State } from "../shared/types.ts";
import { api, messageOf, runLabels, runStatus } from "./data.ts";
import { mergeRuns } from "./model.ts";
import { HistoryActions, SidebarActions } from "./history-actions.tsx";
import type { useConversations } from "./router-conversations.tsx";
import type { Action } from "./ui.tsx";
import { RouterProjectDialog } from "./router-project-dialog.tsx";
import type { Act } from "./runs.tsx";
import { Button, Confirm, Notice } from "./ui.tsx";

export const historyPath = (id: number) => "/runs/" + id + "/why?view=router";
export const taskTitle = (message: string, fallback: string) => {
  const first = message.trim().split(/\r?\n/, 1)[0].trim();
  const chars = [...first];
  return chars.length > 64 ? chars.slice(0, 64).join("") + "…" : first || fallback;
};

export function useRouterWorkspace(state: State | null, epoch: AbortSignal, offline: boolean) {
  const [globalTiers, setGlobalTiers] = useState<GlobalTier[]>([]);
  const [projects, setProjects] = useState<RouterProject[]>([]);
  const [projectId, setProjectId] = useState(() => localStorage.getItem("autoloop-project") ?? "");
  const [classifierModel, setClassifierModel] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [projectError, setProjectError] = useState("");
  const [reload, setReload] = useState(0);
  const [cache, setCache] = useState<{ epoch: AbortSignal; pages: State[]; entries: Record<number, RouterHistory | null> }>({ epoch, pages: [], entries: {} });
  const pages = cache.epoch === epoch ? cache.pages : [];
  const entries: Record<number, RouterHistory | null> = cache.epoch === epoch ? cache.entries : {};
  const [pagingEpoch, setPagingEpoch] = useState<AbortSignal | null>(null);
  const paging = pagingEpoch === epoch;
  const [projectSnapshot, setProjectSnapshot] = useState<{ epoch: AbortSignal; revision: string | undefined }>();
  const [historyError, setHistoryError] = useState("");
  const [retry, setRetry] = useState(0);
  const [notice, setNotice] = useState("");
  const waiting = !state && !offline;
  useEffect(() => {
    if (waiting) return;
    const controller = new AbortController();
    setLoading(true); setProjectError("");
    void api<{ globalTiers?: GlobalTier[]; projects: RouterProject[]; classifierModel: string | null }>("/router/projects", { signal: AbortSignal.any([controller.signal, epoch]) })
      .then(({ projects, classifierModel, globalTiers }) => {
        if (controller.signal.aborted || epoch.aborted) return;
        setProjectSnapshot({ epoch, revision: state?.rulesRevision });
        setGlobalTiers(globalTiers ?? []);
        setProjects(projects);
        setClassifierModel(classifierModel);
        setProjectId((id) => projects.find((item) => item.id === id && !item.error)?.id ??
          projects.find((item) => item.id === "default" && !item.error)?.id ?? projects.find((item) => !item.error)?.id ??
          projects.find((item) => item.id === id)?.id ?? projects[0]?.id ?? "");
      }).catch((error) => {
        if (!controller.signal.aborted && !epoch.aborted) setProjectError(messageOf(error));
      }).finally(() => { if (!controller.signal.aborted && !epoch.aborted) setLoading(false); });
    return () => controller.abort();
  }, [reload, state?.rulesRevision, epoch, waiting]);
  const currentProjects = projectSnapshot?.epoch === epoch ? projects : [];
  const projectsPending = loading || (!projectError && projectSnapshot?.revision !== state?.rulesRevision);
  const project = currentProjects.find((item) => item.id === projectId);
  useEffect(() => {
    if (!projectsPending && project && !project.error) localStorage.setItem("autoloop-project", project.id);
  }, [projectsPending, project]);
  useEffect(() => { setCache({ epoch, pages: [], entries: {} }); setHistoryError(""); }, [epoch]);

  const runs = useMemo(() => mergeRuns(state?.runs ?? [], pages.flatMap((page) => page.runs))
    .filter((run) => !run.manual && routerProjectOf(run.rule, run.events)), [state?.runs, pages]);
  const candidateIds = useMemo(() => runs.map((run) => run.id).join(","), [runs]);
  useEffect(() => {
    if (!candidateIds) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, epoch]);
    const ids = candidateIds.split(",").map(Number).filter((id) => !Object.hasOwn(entries, id));
    async function read() {
      for (let offset = 0; !signal.aborted && offset < ids.length; offset += 4) {
        const results = await Promise.all(ids.slice(offset, offset + 4).map(async (id) => {
          try { return [id, await api<RouterHistory | null>(historyPath(id), { signal })] as const; }
          catch { return null; }
        }));
        if (signal.aborted) return;
        if (results.includes(null)) setHistoryError("部分历史任务暂时无法读取。");
        setCache((previous) => previous.epoch !== epoch || signal.aborted ? previous : {
          ...previous, entries: { ...previous.entries, ...Object.fromEntries(results.filter((row) => row !== null)) },
        });
      }
    }
    void read();
    return () => controller.abort();
  }, [candidateIds, epoch, retry]); // The cached rows only change which IDs the next batch needs.
  const cursor = pages.length ? pages.at(-1)!.nextBefore : state?.nextBefore;
  async function loadOlder() {
    if (!cursor || paging || epoch.aborted) return;
    setPagingEpoch(epoch); setHistoryError("");
    try {
      const page = await api<State>("/state?before=" + cursor, { signal: epoch });
      if (!epoch.aborted && page.hubIdentity === state?.hubIdentity) {
        setCache((previous) => previous.epoch === epoch ? { ...previous, pages: [...previous.pages, page] } : previous);
      }
    } catch (error) { if (!epoch.aborted) setHistoryError(messageOf(error)); }
    finally { if (!epoch.aborted) setPagingEpoch(null); }
  }

  return {
    globalTiers, projects: currentProjects, project, projectId, setProjectId, classifierModel, loading: projectsPending, projectError,
    reloadProjects: () => { setLoading(true); setReload((value) => value + 1); },
    changeTitle(id: number, sidebar: RouterHistory["sidebar"]) {
      setCache(prev => {
        const record = prev.entries[id];
        return prev.epoch !== epoch || !record ? prev :
          { ...prev, entries: { ...prev.entries, [id]: { ...record, sidebar } } };
      });
    },
    history: useMemo(() => runs.flatMap((run) => {
      const entry = entries[run.id];
      if (!entry || entry.sidebar?.hidden) return [];
      return [{ ...entry, run, title: entry.sidebar?.title ?? taskTitle(entry.message, "任务 #" + run.id) }];
    }), [runs, entries]),
    cursor, paging, historyError, loadOlder,
    retryHistory: () => { setHistoryError(""); setRetry((value) => value + 1); },
    notice, setNotice,
  };
}

export type RouterWorkspace = ReturnType<typeof useRouterWorkspace>;

export function ProjectSidebar({ work, active, targetProject, select, managePolicy, pending, open, add, remove, simple,
  list, conversation, openConversation, leave, csrf }: {
  list: ReturnType<typeof useConversations>; conversation: string | null; openConversation(id: string): void; leave(): void; csrf: string;
  simple: boolean;
  work: RouterWorkspace; active: number | null; targetProject: string; pending: boolean; select(project: RouterProject, createChat?: boolean): void;
  managePolicy(project: RouterProject): void; open(id: number): void;
  add(): void; remove(project: RouterProject): void;
}) {
  const [search, setSearch] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [action, setAction] = useState<Action | null>(null);
  const [more, setMore] = useState(false);
  const filter = search?.trim().toLowerCase() ?? "";
  function edit(title: string, deleting: boolean, current: boolean, target: { chat: string } | { run: number; dispatch: string }) {
    const chat = "chat" in target;
    const label = chat ? "会话" : "任务记录";
    setAction({
      title: deleting ? "删除" + label + "？" : "重命名" + label,
      description: deleting ? "将从历史列表删除「" + title + "」。" +
        (chat ? "关联任务结束后可删除。如仍有待处理事项，请使用「隐藏会话」。" : "") + "已派发的任务不会停止，项目文件与执行记录会保留。" : "设置侧栏中显示的名称。",
      fields: deleting ? undefined : [{ label: "名称", name: "title", value: title, max: 100, required: true }],
      confirm: deleting ? "删除" : "保存", danger: deleting,
      async run(values) {
        const body = deleting ? { remove: true as const } : { title: values.title };
        if ("chat" in target) await list.update(target.chat, body);
        else {
          const sidebar = await api<RouterHistory["sidebar"]>("/router/conversations/sidebar/" + target.dispatch, { csrf, body });
          work.changeTitle(target.run, sidebar);
        }
        if (deleting && current) leave();
        return "";
      },
    });
  }
  function query(value: string | null) {
    setSearch(value); list.setSearch(value ?? "");
    if (value === null) list.setArchived(false);
  }
  const matching = list.archived ? [] : work.history.filter(({ title, run }) => title.toLowerCase().includes(filter) ||
    String(run.id).includes(filter.replace(/^run\s*#?\s*|^#/, "")));
  const activeScopes = new Set(work.projects.flatMap((project) => project.scope ? [project.id + ":" + project.scope] : []));
  const grouped = new Map<string, typeof matching>();
  for (const entry of matching) {
    const key = entry.projectId + ":" + entry.projectScope;
    const entries = grouped.get(key);
    if (entries) entries.push(entry);
    else grouped.set(key, [entry]);
  }
  const chats = list.items;
  const scopeOf = (item: typeof chats[number]) => item.projectId + ":" + item.projectScope;
  const byScope = useMemo(() => {
    const groups = new Map<string, typeof chats>();
    for (const chat of chats) {
      const key = scopeOf(chat);
      const group = groups.get(key);
      if (group) group.push(chat);
      else groups.set(key, [chat]);
    }
    return groups;
  }, [chats]);
  const recent = chats.filter(item => !activeScopes.has(scopeOf(item)));
  const chatLink = (item: typeof chats[number]) => <div className="history-row" key={item.id}>
    <button className="rail-command" type="button" title={item.title} aria-current={conversation === item.id ? "page" : undefined}
      onClick={() => openConversation(item.id)}><span>{item.title}</span></button>
    <HistoryActions title={item.title} hidden={list.archived}
      hide={item.archived === null ? () => void list.update(item.id, { hidden: !list.archived })
        .catch(error => work.setNotice(error.message)) : undefined} choose={remove => edit(item.title, remove, conversation === item.id, { chat: item.id })} />
  </div>;
  const archived = new Map([...grouped].filter(([key]) => !activeScopes.has(key)));
  const taskLink = ({ run, title }: typeof matching[number]) => {
    const [label, tone] = runLabels[runStatus(run)] ?? runLabels.unknown;
    const stageLabel = "初始轮次 · " + label;
    const dispatch = run.events[0]?.subject?.slice(5);
    return <div key={run.id} className="history-row"><a className="project-task" href={"#router/" + run.id} title={simple ? title : title + " · Run #" + run.id + " · " + stageLabel}
      aria-current={active === run.id ? "page" : undefined} onClick={(event) => { event.preventDefault(); open(run.id); }}>
      <span className={"task-dot task-dot-" + (tone === "green" ? "neutral" : tone)} aria-hidden={simple || undefined} aria-label={simple ? undefined : stageLabel} /><span>{title}</span>
    </a>
      {dispatch && <HistoryActions title={title} choose={remove => edit(title, remove, active === run.id, { run: run.id, dispatch })} />}
    </div>;
  };
  return <>
    <button className="rail-command" type="button" aria-expanded={search !== null} onClick={() => query(search === null ? "" : null)}>
      <Search size={16} /><span>搜索任务和会话</span>
    </button>
    {search !== null && <div className="rail-search"><input aria-label="搜索已加载任务" autoFocus value={search}
      placeholder="会话、任务或 Run ID" onChange={(event) => query(event.target.value)} onKeyDown={(event) => {
        if (event.key === "Escape") query(null);
      }} /><label><input type="checkbox" checked={list.archived} onChange={e => list.setArchived(e.target.checked)} /> 查看已隐藏和已归档会话</label></div>}
    {action && <Confirm action={action} close={() => setAction(null)} complete={() => setAction(null)} disabled={false} />}
    {!!recent.length && <section className="rail-recent" aria-label="最近">
      <div className="rail-section-label">最近</div>
      {(more || filter ? recent : recent.slice(0, 8)).map(chatLink)}
      {!filter && recent.length > 8 && <button className="rail-older" onClick={() => setMore(!more)}>{more ? "收起" : "展开显示"}</button>}
    </section>}
    <div className="rail-projects">
      <div className="rail-section-label">项目</div>
      <div className="project-scroll">
        {work.projects.map((project) => {
          const children = project.scope ? grouped.get(project.id + ":" + project.scope) ?? [] : [];
          const sessions = byScope.get(project.id + ":" + project.scope) ?? [];
          if ((filter || list.archived) && !children.length && !sessions.length) return null;
          const expanded = !!filter || list.archived || !(collapsed[project.id] ??
            (project.id !== targetProject && !sessions.some(item => item.id === conversation)));
          const Icon = expanded ? FolderOpen : Folder;
          function chooseProject(createChat = false) {
            if (pending) return;
            if (createChat) query(null);
            setCollapsed(previous => ({ ...previous, [project.id]: false }));
            select(project, createChat);
          }
          return <div key={project.id} className="rail-project">
            <div className="project-row" data-selected={targetProject === project.id}>
              <button type="button" className="project-toggle" aria-label={(expanded ? "折叠 " : "展开 ") + project.name}
                aria-expanded={expanded} onClick={() => setCollapsed((previous) => ({ ...previous, [project.id]: expanded }))}><Icon size={17} /></button>
              <button type="button" className="project-name" title={project.name} aria-pressed={targetProject === project.id}
                onClick={() => chooseProject()}><span>{project.name}</span></button>
              <SidebarActions className="project-menu-button" label={"管理项目 " + project.name} menu="项目操作" items={[
                { name: "项目授权与描述", icon: ShieldCheck, disabled: work.loading || !!project.error || !project.scope,
                  run: () => managePolicy(project) },
                { name: "创建会话", icon: SquarePen, disabled: pending || work.loading || !!project.error || !project.scope,
                  run: () => chooseProject(true) },
                ...(project.directory || (project.id === "default" && project.scope) ? [{ name: "移除项目", icon: FolderMinus, danger: true, run: () => remove(project) }] : []),
              ]} />
            </div>
            {expanded && [...sessions.map(item => ({ at: item.updated, row: chatLink(item) })),
              ...children.map(item => ({ at: Date.parse(item.run.createdAt), row: taskLink(item) }))]
              .sort((a, b) => b.at - a.at).map(item => item.row)}
          </div>;
        })}
        {!!archived.size && <details className="archived-projects" open={filter || [...archived.values()].flat().some(({ run }) => run.id === active) ? true : undefined}>
          <summary><History size={15} /> 历史项目</summary>
          {[...archived].map(([scope, children]) => <div key={scope}><p className="rail-empty" title={children[0].projectId}>{children[0].projectId}</p>{children.map(taskLink)}</div>)}
        </details>}
        {(filter || list.archived) && !matching.length && !chats.length && <p className="rail-empty">没有匹配的记录</p>}
        {list.before && <button type="button" className="rail-older" onClick={() => { setMore(true); void list.loadMore(); }}>更多会话</button>}
        {work.historyError && <div className="rail-empty">{work.historyError} <button type="button" onClick={work.retryHistory}>重试</button></div>}
        {!!work.cursor && <button type="button" className="rail-older" disabled={work.paging} onClick={() => void work.loadOlder()}>{work.paging ? "正在加载…" : "加载更早任务"}</button>}
      </div>
    </div>
    <button className="rail-command rail-add" type="button" onClick={add}><Plus size={16} /><span>添加项目</span></button>
  </>;
}

export function ProjectDialogs({ preferredAgent, work, act, adding, removing, close, added, simple, configure }: {
  work: RouterWorkspace; act: Act; simple: boolean; configure(): void; preferredAgent?: string; adding: boolean; removing: RouterProject | null; close(): void; added(id: string): void;
}) {
  return <>
    {adding && <RouterProjectDialog act={act} simple={simple} preferredAgent={preferredAgent ?? work.project?.execution?.agent} close={close}
      configure={() => { close(); configure(); }} added={(id) => {
      close(); work.reloadProjects(); added(id); work.setNotice("项目已添加。");
    }} />}
    {removing && <Confirm disabled={false} close={close} complete={(message) => {
      close(); work.reloadProjects(); work.setNotice(message);
    }} action={{
      title: "移除项目",
      description: `将「${removing.name}」（${removing.directory ?? "默认项目"}）从任务工作台移除。工程文件、规则和历史记录会保留。`,
      confirm: "确认移除", danger: true,
      async run() {
        await act("/router/projects/remove", { projectId: removing.id, ...(removing.id === "default" && { scope: removing.scope }) });
        return simple ? "项目已从工作台移除。" : "项目已从 AI Router 移除。";
      },
    }} />}
  </>;
}

export function WorkspaceNotice({ work }: { work: RouterWorkspace }) {
  if (!work.notice) return null;
  return <div className="workspace-notice"><Notice>{work.notice}
    <Button icon={X} className="icon-button" aria-label="关闭工作台提示" onClick={() => work.setNotice("")} />
  </Notice></div>;
}
