import { useEffect, useRef } from "react";
import { Bot, Check, Plus, Sparkles, X } from "lucide-react";
import { MODEL_PROFILES, type ExecutionConfig, type RouterProject } from "../shared/router.ts";
import { profileLabel } from "./router-models.tsx";
import { Button } from "./ui.tsx";

export type ManualChoice = { executionProfile: string; executionRevision: string };
export function executionLabel(config: ExecutionConfig) {
  return [config.name, config.model || "默认模型", config.effort || (config.use === "antigravity" ? "随模型" : "默认强度")].join(" · ");
}

export function projectChoices(project: RouterProject) {
  return [
    ...(project.execution ? [{ id: "default", name: "项目默认", config: project.execution }] : []),
    ...MODEL_PROFILES.flatMap(id => {
      const config = project.profiles?.[id];
      return config ? [{ id, name: profileLabel[id], config }] : [];
    }),
    ...(project.plans ?? []).filter(plan => plan.enabled && !plan.proactiveOnly)
      .map(plan => ({ id: "plan:" + plan.id, name: plan.manualOnly ? "自选组合" : plan.name, config: plan.execution })),
  ];
}

export function ExecutionPicker({ project, selected, choose, create, close }: {
  project: RouterProject; selected?: string; choose(selection?: ManualChoice): void; create(): void; close(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog className="dialog execution-picker" ref={ref} aria-labelledby="execution-title" onCancel={close}>
    <div className="dialog-head"><h2 id="execution-title">选择执行助手</h2>
      <Button className="icon-button" icon={X} aria-label="关闭" onClick={close} /></div>
    <p>用于「{project.name}」的新任务。补充和续办沿用原任务配置。</p>
    <div className="execution-list">
      <button type="button" aria-pressed={!selected} onClick={() => choose()}>
        <Sparkles size={17} /><span>自动匹配<small>根据任务类型、复杂度和工具需求选择</small></span>
        {!selected && <Check size={16} />}
      </button>
      {projectChoices(project).map(({ id, name, config }) => {
        const revision = project.executionRevisions?.[id];
        return <button key={id} type="button" aria-pressed={selected === id} disabled={!revision}
          onClick={() => revision && choose({ executionProfile: id, executionRevision: revision })}>
          <Bot size={17} /><span>{executionLabel(config)}<small>{name}</small></span>
          {selected === id && <Check size={16} />}
        </button>;
      })}
    </div>
    <button className="add-combination" type="button" onClick={create}><Plus size={16} />新增组合</button>
  </dialog>;
}

export function pinnedLabel(project: RouterProject | undefined, profile: string, revision: string) {
  const match = project && projectChoices(project).find(item => item.id === profile);
  return match && project?.executionRevisions?.[profile] === revision
    ? "已选 " + executionLabel(match.config) : "原执行配置已变更或暂不可用，请核对后重新提交。";
}
