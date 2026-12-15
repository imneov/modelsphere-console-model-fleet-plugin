import { TuningBadge } from "./TuningBadge";
import { useId, type ReactNode } from "react";
import { Badge, Button, FieldInput, FloatingField, SectionCard } from "@modelsphere/ui";
import { Box, Check, ExternalLink, Pencil, Settings2 } from "lucide-react";
import { recipeInfo, type Preview, type GpuGroup, type GroupSelection, type Recipe, type WizardModel, type WizardSiteData, type resourceRange } from "./creation";

export type SelectionRow = { selection: GroupSelection; group: GpuGroup; recipe: Recipe; range: ReturnType<typeof resourceRange> };
type ReviewFields = { modelName: string; localPath: string };
export const modelTagLabels: Record<string, string> = {
  chat: "对话", "tool-use": "工具调用", reasoning: "推理", moe: "MoE", code: "编程",
  vision: "视觉", multimodal: "多模态", embedding: "向量嵌入",
  "speculative-decoding": "推测解码",
};

export function countRange(min: number, max: number) {
  return min === max ? String(min) : `${min}–${max}`;
}

export function ReviewProperties({ items, compact = false }: { items: { label: string; value: ReactNode; wide?: boolean }[]; compact?: boolean }) {
  return <dl className={`fleet:grid fleet:min-w-0 fleet:grid-cols-1 fleet:sm:grid-cols-2 ${compact ? "fleet:gap-x-4 fleet:gap-y-2" : "fleet:gap-x-6 fleet:gap-y-4"}`}>
    {items.map(({ label, value, wide }) => <div key={label} className={`fleet:min-w-0 ${wide ? "fleet:sm:col-span-2" : ""}`}>
      <dt className={`${compact ? "fleet:mb-0.5" : "fleet:mb-1"} fleet:text-xs fleet:text-muted-foreground`}>{label}</dt>
      <dd className={`fleet:break-words fleet:text-sm fleet:text-foreground fleet:[overflow-wrap:anywhere] ${compact ? "fleet:leading-5" : "fleet:leading-6"}`}>{value}</dd>
    </div>)}
  </dl>;
}

export function ReviewRecipeBadges({ model, recipe }: { model?: WizardModel; recipe: Recipe }) {
  if (!model) return null;
  const { optimized, uplift, isDefault, baseline } = recipeInfo(model, recipe);
  const className = "fleet:shrink-0 fleet:h-4 fleet:px-1 fleet:text-[10px] fleet:leading-none";
  return <>
    {optimized && <TuningBadge uplift={uplift} className={className} />}
    {isDefault && <Badge variant="outline" className={className}>默认配方</Badge>}
    {baseline && <Badge variant="outline" className={className}>基线配方</Badge>}
  </>;
}

export function DeploymentReview({ model, site, rows, fields, onFieldChange, showMoreConfig, onMoreConfigChange, defaultPaths, preview, previewReady, previewLoading, previewError, serviceNameError, onEditModel, appendName, appendHardware, newServiceName, onChooseName, children }: {
  model?: WizardModel;
  site: WizardSiteData;
  rows: SelectionRow[];
  fields: ReviewFields;
  onFieldChange: (field: keyof ReviewFields, value: string) => void;
  showMoreConfig: boolean;
  onMoreConfigChange: (open: boolean) => void;
  defaultPaths: string[];
  preview?: Preview;
  previewReady: boolean;
  previewLoading: boolean;
  previewError: string;
  serviceNameError?: string;
  onEditModel: () => void;
  appendName?: string;
  appendHardware?: string;
  newServiceName?: string;
  onChooseName: (name: string) => void;
  children: ReactNode;
}) {
  const id = useId();
  const minCards = preview ? preview.members.reduce((total, member) => total + (member.selection?.minCards ?? 0), 0) : rows.reduce((total, { selection }) => total + selection.minCards, 0);
  const maxCards = preview ? preview.members.reduce((total, member) => total + (member.selection?.maxCards ?? 0), 0) : rows.reduce((total, { selection }) => total + selection.maxCards, 0);
  const cardSummary = minCards === maxCards ? `${minCards} 卡` : `${minCards}–${maxCards} 卡`;
  const effectiveWeightPath = fields.localPath.trim() || (defaultPaths.length === 1 ? defaultPaths[0] : "站点默认权重目录");
  const summaryRows = [
    { key: "service", label: "服务名称", value: `${fields.modelName.trim() || "—"}${preview?.mode === "append" ? "（合入已有）" : "（新建）"}` },
    { key: "cluster", label: "目标集群", value: site.clusterName },
    { key: "catalog", label: "模型目录", value: model?.catalog ?? "—" },
    { key: "members", label: preview?.mode === "append" ? "新增推理服务" : "推理服务数量", value: preview?.mode === "append" ? `新增 ${preview?.members.length ?? rows.length} 个 · ${cardSummary}（现有 ${preview.appendTarget?.memberCount} 个）` : `${preview?.members.length ?? rows.length} 个 · ${cardSummary}` },
    { key: "weights", label: "权重目录", value: effectiveWeightPath },
  ];

  return <div className="fleet-deployment-review fleet-wizard-grid">
    <div className="fleet-wizard-main">
      <SectionCard
        title="服务设置"
        icon={<Settings2 aria-hidden className="fleet:size-4" />}
        actions={
          <Button type="button" variant="ghost" size="sm" aria-label={showMoreConfig ? "完成编辑更多配置" : "编辑更多配置"} aria-expanded={showMoreConfig} aria-controls={`${id}-config`} onClick={() => onMoreConfigChange(!showMoreConfig)}>
            {showMoreConfig ? <><Check aria-hidden className="fleet:size-3.5" />完成编辑</> : <><Pencil aria-hidden className="fleet:size-3.5" />权重目录</>}
          </Button>
        }
        className="fleet-review-settings"
      >
        <div className="fleet-review-settings-body fleet:space-y-4">
          <div className={serviceNameError ? "fleet-review-service-name fleet:pb-4" : "fleet-review-service-name"}>
            <FloatingField label="服务名称" error={serviceNameError} required hint="即 API 调用中的 model 参数，并用作资源名称和命名空间；以小写字母开头，仅含小写字母、数字或连字符，以字母或数字结尾，最多 50 个字符。">
              <FieldInput aria-label="服务名称" value={fields.modelName} onChange={(event) => onFieldChange("modelName", event.target.value)} />
            </FloatingField>
            {preview && <div role="status" className="fleet-review-mode">
              <Badge variant={preview.mode === "append" ? "info" : "outline"}>{preview.mode === "append" ? "合入已有服务" : "新建模型服务"}</Badge>
              <span>{preview.mode === "append" ? `将向现有 ${preview.appendTarget?.name}（${preview.appendTarget?.memberCount} 个推理服务${appendHardware ? ` · ${appendHardware}` : ""}）追加本次算力` : "将独立创建新的模型服务与路由入口"}</span>
              {preview.mode === "append" && newServiceName && <Button type="button" variant="link" size="sm" onClick={() => onChooseName(newServiceName)}>改名新建 ({newServiceName})</Button>}
              {preview.mode !== "append" && appendName && <Button type="button" variant="link" size="sm" onClick={() => onChooseName(appendName)}>改为合入已有 ({appendName})</Button>}
            </div>}

          </div>
          <div id={`${id}-config`} className="fleet-review-config fleet:border-t fleet:border-border fleet:pt-3">
            {showMoreConfig ? (
              <FloatingField label="模型权重目录" className="fleet:h-12" value={fields.localPath || defaultPaths[0]} hint="留空使用站点默认目录；生成预览后可查看各成员实际使用的路径。">
                <FieldInput autoFocus value={fields.localPath} placeholder={defaultPaths.length === 1 ? defaultPaths[0] : "使用站点默认目录"} onChange={(event) => onFieldChange("localPath", event.target.value)} />
              </FloatingField>
            ) : (
              <ReviewProperties compact items={[
                { label: "模型权重目录", value: effectiveWeightPath, wide: true },
              ]} />
            )}
          </div>
        </div>
      </SectionCard>
      <div className="fleet:min-w-0">{children}</div>
    </div>

    <aside className="fleet-wizard-aside">
      <SectionCard
        title="部署摘要"
        actions={<Badge variant={serviceNameError || previewError ? "warning" : previewReady ? "info" : "outline"}>{serviceNameError || previewError ? "需处理" : previewLoading ? "生成中" : previewReady ? "已就绪" : "待生成"}</Badge>}
      >
        <dl className="fleet:flex fleet:flex-col fleet:gap-2.5 fleet:text-xs">
          {summaryRows.map((row) => (
            <div key={row.key} className="fleet:flex fleet:items-baseline fleet:justify-between fleet:gap-3 fleet:border-b fleet:border-border fleet:pb-2 fleet:last:border-b-0 fleet:last:pb-0">
              <dt className="fleet:shrink-0 fleet:text-muted-foreground">{row.label}</dt>
              <dd className="fleet:min-w-0 fleet:truncate fleet:text-right fleet:font-medium fleet:text-foreground" title={row.value}>
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
      </SectionCard>

      <SectionCard
        title="已选模型"
        icon={<Box aria-hidden className="fleet:size-4" />}
        actions={<Button type="button" size="sm" variant="ghost" onClick={onEditModel}><Pencil aria-hidden className="fleet:size-3.5" />更换模型</Button>}
        className="fleet-review-model"
      >
        <div className="fleet:flex fleet:min-w-0 fleet:flex-col fleet:gap-3">
          <div className="fleet:min-w-0 fleet:space-y-2">
            <h4 className="fleet:break-words fleet:text-sm fleet:font-semibold fleet:[overflow-wrap:anywhere]">{model?.label ?? "—"}</h4>
            {!!model?.tags.length && <div aria-label="模型标签" className="fleet:flex fleet:flex-wrap fleet:gap-1.5">
              {[...new Set(model.tags)].map((tag) => <Badge key={tag} variant="secondary" className="fleet:h-5 fleet:px-1.5 fleet:text-[11px] fleet:font-normal">{modelTagLabels[tag] ?? tag}</Badge>)}
            </div>}
          </div>
          {model?.source?.hf && <p className="fleet:flex fleet:min-w-0 fleet:items-center fleet:gap-1.5 fleet:text-xs fleet:leading-4 fleet:text-muted-foreground">
            <a href={`https://huggingface.co/${model.source.hf.split("/").map(encodeURIComponent).join("/")}`} target="_blank" rel="noopener noreferrer" title={model.source.hf}
              className="fleet:flex fleet:min-w-0 fleet:items-center fleet:gap-1 fleet:font-mono fleet:text-primary fleet:underline-offset-4 fleet:hover:underline">
              <span className="fleet:truncate">{model.source.hf}</span><ExternalLink aria-hidden className="fleet:size-3 fleet:shrink-0" />
            </a>
          </p>}
        </div>
      </SectionCard>
    </aside>
  </div>;
}
