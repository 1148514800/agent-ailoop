import { useEffect, useRef, useState } from "react";
import { BrainCircuit, Check, Pencil, Plus, Sparkles, X, Zap } from "lucide-react";
import { MODEL_PROFILES, TASK_TYPES, type ExecutionConfig, type ExecutionPlan, type ModelProfile, type RouterProject } from "../shared/router.ts";
import { ModelProfileDialog, profileLabel } from "./router-models.tsx";
import { PlanDialog } from "./execution-plans.tsx";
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

type Choice = { id: string; config: ExecutionConfig; plan?: ExecutionPlan };
export function projectChoices(project: RouterProject): Choice[] {
  return [
    ...(project.execution ? [{ id: "default", config: project.execution }] : []),
    ...MODEL_PROFILES.flatMap(id => {
      const config = project.profiles?.[id];
      return config ? [{ id, config }] : [];
    }),
    ...(project.plans ?? []).filter(plan => plan.enabled && !plan.proactiveOnly)
      .map(plan => ({ id: "plan:" + plan.id, config: plan.execution, plan })),
  ];
}

// A suggestion points to a real, selectable configuration. Never synthesize an effort or a model.
export function tierChoice(choices: Choice[], tier: ModelProfile) {
  const local = choices.find(item => item.plan?.shortcut === tier) ?? choices.find(item => item.id === tier);
  const saved = choices.find(item => item.plan?.globalTier === tier) ?? local;
  const item = saved ?? choices.find(({ id, plan, config }) =>
    (id === "default" || (plan?.manualOnly && !plan.shortcut && !plan.globalTier && TASK_TYPES.every(type => plan.tasks.includes(type)))) &&
    tiers[tier].efforts.includes(config.effort ?? ""));
  const editor: TierEditor = saved?.id === tier ? { kind: "profile", profile: tier } :
    { kind: "plan", shortcut: tier, plan: local?.plan, initial: item?.config };
  return { item, local, suggested: !!item && !saved, editor };
}

export function automaticLabel(project: RouterProject) {
  const choices = projectChoices(project);
  const saved = MODEL_PROFILES.filter(tier => choices.some(item => item.plan?.globalTier === tier || item.plan?.shortcut === tier || item.id === tier));
  if (saved.length === 2) return "简单任务用 Fast，复杂任务用 Strong";
  if (saved.length === 1) return saved[0] === "fast" ? "简单任务用 Fast，复杂任务按项目方案匹配" : "简单任务按项目方案匹配，复杂任务用 Strong";
  return "按项目方案匹配，保存档位后可自动切换";
}

export type TierEditor = { kind: "plan"; plan?: ExecutionPlan; initial?: ExecutionConfig; shortcut: ModelProfile } |
  { kind: "profile"; profile: ModelProfile };
type Props = {
  project: RouterProject; selected?: ManualChoice; choose(selection?: ManualChoice): void;
  close(): void; act: Act; changed(): void;
};

export function TierDialog({ project, editor, act, changed, close, choose }: Omit<Props, "selected" | "choose"> & {
  editor: TierEditor; choose?: Props["choose"];
}) {
  if (editor.kind === "profile") return <ModelProfileDialog project={project} act={act} initialProfile={editor.profile}
    saved={() => { changed(); close(); }} close={close} />;
  return <PlanDialog projects={[project]} act={act} changed={changed} close={close}
    manual={{ ...editor, project, use: choose ? (id, executionRevision, auto) => {
      choose(auto ? undefined : { executionProfile: "plan:" + id, executionRevision, tier: editor.shortcut });
      changed();
    } : undefined }} />;
}

export function ExecutionPicker(props: Props) {
  const [editor, edit] = useState<TierEditor>();
  if (editor) return <TierDialog {...props} editor={editor} close={() => edit(undefined)} />;
  return <ChoiceList {...props} edit={edit} />;
}

function ChoiceList({ project, selected, choose, close, edit }: Props & { edit(editor: TierEditor): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const choices = projectChoices(project);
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
        const { item, suggested, editor } = tierChoice(choices, tier);
        const { icon: Icon, label, hint } = tiers[tier];
        const configure = () => edit(editor);
        const active = item && current(item, tier);
        return <div key={tier} className={"tier-card " + tier} data-selected={!!active}>
          <button type="button" aria-pressed={!!active} disabled={!!item && !project.executionRevisions?.[item.id]}
            onClick={() => item ? pick(item, tier) : configure()}>
            <strong><Icon size={17} />{label}</strong>
            <small>{item?.plan?.globalTier ? "跟随全局 · " : ""}{hint}</small>
            {item ? <><b>{item.config.name}{suggested && <em>建议 · 未保存</em>}{active && <Check size={15} />}</b>
              <small>{parameters(item.config)}</small></> : <b><Plus size={15} />设置档位</b>}
          </button>
          {item && <Button className="edit-option" icon={Pencil} aria-label={"编辑 " + profileLabel[tier]} title={item.plan?.globalTier ? "仅为当前项目自定义 " + label : "编辑 " + label} onClick={configure} />}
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
