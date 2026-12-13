import { useEffect, useRef, useState } from "react";
import { Bot, BrainCircuit, Check, Pencil, Plus, Sparkles, X, Zap } from "lucide-react";
import { MODEL_PROFILES, TASK_TYPES, type ExecutionConfig, type ExecutionPlan, type ModelProfile, type RouterProject } from "../shared/router.ts";
import { ModelProfileDialog, profileLabel } from "./router-models.tsx";
import { PlanDialog } from "./execution-plans.tsx";
import { LocalAgents } from "./local-agents.tsx";
import type { Act } from "./runs.tsx";
import { Button } from "./ui.tsx";

export type ManualChoice = { executionProfile: string; executionRevision: string; tier?: ModelProfile };
export const tiers = {
  fast: { label: "Fast 快速", icon: Zap, hint: "适合日常小改", efforts: ["none", "minimal", "low", "off"] },
  strong: { label: "Strong 深度", icon: BrainCircuit, hint: "适合复杂任务", efforts: ["high", "xhigh", "max", "ultra"] },
};
function parameters(config: ExecutionConfig) {
  return [config.model || "默认模型", config.effort || (config.use === "antigravity" ? "随模型" : "默认强度")].join(" · ");
}
export function executionLabel(config: ExecutionConfig) {
  return config.name + " · " + parameters(config);
}

type Choice = { id: string; name: string; config: ExecutionConfig; plan?: ExecutionPlan };
export function projectChoices(project: RouterProject): Choice[] {
  return [
    ...(project.execution ? [{ id: "default", name: "项目默认", config: project.execution }] : []),
    ...MODEL_PROFILES.flatMap(id => {
      const config = project.profiles?.[id];
      return config ? [{ id, name: profileLabel[id], config }] : [];
    }),
    ...(project.plans ?? []).filter(plan => plan.enabled && !plan.proactiveOnly)
      .map(plan => ({ id: "plan:" + plan.id, name: plan.manualOnly ? "自选组合" : plan.name, config: plan.execution, plan })),
  ];
}

// A suggestion points to a real, selectable configuration. Never synthesize an effort or a model.
function tierChoice(choices: Choice[], tier: ModelProfile) {
  const saved = choices.find(item => item.plan?.shortcut === tier) ?? choices.find(item => item.id === tier);
  if (saved) return { item: saved, suggested: false };
  const item = choices.find(({ id, plan, config }) =>
    (id === "default" || (plan?.manualOnly && !plan.shortcut && TASK_TYPES.every(type => plan.tasks.includes(type)))) &&
    tiers[tier].efforts.includes(config.effort ?? ""));
  return { item, suggested: !!item };
}

export function automaticLabel(project: RouterProject) {
  const choices = projectChoices(project);
  const saved = MODEL_PROFILES.filter(tier => choices.some(item => item.plan?.shortcut === tier || item.id === tier));
  if (saved.length === 2) return "简单任务用 Fast，复杂任务用 Strong";
  if (saved.length === 1) return saved[0] === "fast" ? "简单任务用 Fast，复杂任务按项目方案匹配" : "简单任务按项目方案匹配，复杂任务用 Strong";
  return "按项目方案匹配，保存档位后可自动切换";
}

type Editor = { kind: "plan"; plan?: ExecutionPlan; initial?: ExecutionConfig; shortcut?: ModelProfile } |
  { kind: "agent"; id: string } | { kind: "profile"; profile: ModelProfile };
type Props = {
  project: RouterProject; selected?: ManualChoice; choose(selection?: ManualChoice): void;
  close(): void; act: Act; changed(): void;
};

export function ExecutionPicker(props: Props) {
  const [editor, edit] = useState<Editor>();
  const { project, act, changed, choose } = props;
  const back = () => edit(undefined);
  const saved = () => { changed(); back(); };
  if (editor?.kind === "agent") return <LocalAgents act={act} simple standalone={{ id: editor.id, close: back }} onSaved={saved} />;
  if (editor?.kind === "profile") return <ModelProfileDialog project={project} act={act} initialProfile={editor.profile}
    saved={saved} close={back} />;
  if (editor?.kind === "plan") return <PlanDialog projects={[project]} act={act} changed={changed} close={back}
    manual={{ ...editor, project, use: (id, executionRevision, auto) => {
      choose(auto ? undefined : { executionProfile: "plan:" + id, executionRevision, tier: editor.shortcut });
      changed();
    } }} />;
  return <ChoiceList {...props} edit={edit} />;
}

function ChoiceList({ project, selected, choose, close, edit }: Props & { edit(editor: Editor): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const choices = projectChoices(project);
  const rows = choices.filter(({ id, plan }) => id === "default" || (plan && !plan.shortcut));
  const current = (item: Choice, tier?: ModelProfile) => selected?.executionProfile === item.id && selected.tier === tier &&
    project.executionRevisions?.[item.id] === selected.executionRevision;
  const pick = (item: Choice, tier?: ModelProfile) => {
    const executionRevision = project.executionRevisions?.[item.id];
    if (executionRevision) choose({ executionProfile: item.id, executionRevision, tier });
  };
  return <dialog className="dialog execution-picker" ref={ref} aria-labelledby="execution-title" onCancel={close}>
    <div className="dialog-head"><h2 id="execution-title">选择执行助手</h2>
      <Button className="icon-button" icon={X} aria-label="关闭" onClick={close} /></div>
    <p>{project.name} · 仅用于新任务，续办沿用原配置</p>
    <button type="button" className="execution-auto" aria-pressed={!selected} onClick={() => choose()}>
      <i><Sparkles size={18} /></i><span>自动匹配<small>{automaticLabel(project)}</small></span>
      {!selected && <Check size={18} />}
    </button>
    <div className="execution-tiers">
      {MODEL_PROFILES.map(tier => {
        const { item, suggested } = tierChoice(choices, tier);
        const { icon: Icon, label, hint } = tiers[tier];
        const configure = () => edit(item?.id === tier ? { kind: "profile", profile: tier } :
          { kind: "plan", shortcut: tier, plan: suggested ? undefined : item?.plan, initial: item?.config });
        const active = item && current(item, tier);
        return <div key={tier} className={"tier-card " + tier} data-selected={!!active}>
          <button type="button" aria-pressed={!!active} disabled={!!item && !project.executionRevisions?.[item.id]}
            onClick={() => item ? pick(item, tier) : configure()}>
            <strong><Icon size={17} />{label}</strong>
            <small>{hint}</small>
            {item ? <><b>{item.config.name}{suggested && <em>建议 · 未保存</em>}{active && <Check size={15} />}</b>
              <small>{parameters(item.config)}</small></> : <b><Plus size={15} />设置档位</b>}
          </button>
          {item && <Button className="edit-option" icon={Pencil} aria-label={"编辑 " + profileLabel[tier]} title={"编辑 " + label} onClick={configure} />}
        </div>;
      })}
    </div>
    <div className="execution-list-head"><h3>项目助手</h3>
      <Button className="add-combination" icon={Plus} onClick={() => edit({ kind: "plan" })}>新增组合</Button>
    </div>
    <div className="execution-list">
      {rows.map(item => {
        const { id, config, name, plan } = item;
        const copy = plan && plan.projects.length !== 1;
        const action = copy ? "另存为项目组合" : plan ? "编辑组合" : "编辑助手默认值";
        return <div key={id} className="execution-row">
          <button type="button" aria-pressed={current(item)} disabled={!project.executionRevisions?.[id]} onClick={() => pick(item)}>
            <Bot size={18} /><span>{config.name}<em>{name}</em><small>{parameters(config)}</small></span>
            {current(item) && <Check size={16} />}
          </button>
          <Button className="edit-option" icon={Pencil} title={action} aria-label={action + " " + config.name}
            onClick={() => edit(plan ? { kind: "plan", plan: copy ? undefined : plan, initial: config } : { kind: "agent", id: config.agent })} />
        </div>;
      })}
    </div>
  </dialog>;
}

export function pinnedLabel(project: RouterProject | undefined, profile: string, revision: string) {
  const match = project && projectChoices(project).find(item => item.id === profile);
  return match && project?.executionRevisions?.[profile] === revision
    ? "已选 " + executionLabel(match.config) : "原执行配置已变更或暂不可用，请核对后重新提交。";
}
