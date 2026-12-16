import type { MemberConfigDraft, InferenceMemberConfigAdapter } from "./memberConfigTypes";
import { DraftMemberConfigEditor } from "./inferences/components/MemberConfigEditor";
import { stringify } from "yaml";
import { syncCommonMemberConfig } from "./memberConfig";
import { useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react";
import {
  Alert, AlertDescription, Badge, Button, CodeBlock, ConfirmDialog, Empty, EmptyHeader, EmptyTitle,
  FilterSelect, FormSection, InputGroup,
  InputGroupAddon, InputGroupInput, PropertyList, SectionCard,
  Spinner, Tooltip, TooltipContent, TooltipTrigger,
} from "@modelsphere/ui";
import { ArrowUpToLine, Check, GitCompare, CircleHelp, ChevronLeft, ChevronRight, Pencil, Pin, Search, X } from "lucide-react";
import { buildExecutionSteps } from "./executionSteps";
import { formatApiError, planValues, planWeightPath, type DownloadedModelFile, type FleetApi, type SwissNode, type SwissPlanRequest } from "./api";
import { DEFAULT_MODEL_LABEL_PREFIX, formatModelSize, groupDownloadedPaths, matchesCatalogModel, normalizeModelPath, resolveModelWeightLabel } from "./modelStore";
import { bindSingleBackend, resolveTargetApi } from "./singleBackend";
import { countRange, DeploymentReview, modelTagLabels, ReviewProperties, ReviewRecipeBadges, type SelectionRow } from "./DeploymentReview";
import {
  candidateServiceNames, isServiceNameConflictError, defaultAvailableRecipe, defaultServiceName, validateServiceName, executeCreation, isPdRecipe, matchingRecipes, namespaceRestartWarning, previewCreation, recipeCapacityError, recipeInfo, recipeUnitCards, resourceRange, startExecution,
  type Execution, type GpuGroup, type MemberPreview,
  type OperationActor, type PdSpec, type Preview, type Recipe, type WizardData, type WizardModel, type WizardSiteData,
} from "./creation";

type Step = 0 | 1 | 2;
type GroupDraft = { recipe: Recipe; minCards: number; maxCards: number; autoscale?: boolean; manualVersion?: boolean; resolvingVersion?: boolean };
type SiteContext = Pick<WizardData, "targetId" | "clusterName" | "fleetNamespace" | "allowDeploy">;
const steps = ["选模型与配方", "配置参数", "检查并创建"] as const;
const stepSummaryTagClassName = "fleet:h-auto fleet:min-w-0 fleet:max-w-full fleet:shrink fleet:border-border fleet:text-xs fleet:font-normal fleet:text-muted-foreground";
const storageVersion = 1;

const messages = {
  pending: "待安装",
  installing: "安装中",
  "waiting-route": "等待成员路由",
  ready: "成员路由已确认",
  failed: "需要处理",
} satisfies Record<Execution["members"][number]["phase"], string>;

function errorMessage(error: unknown) {
  return formatApiError(error, "请求未完成，请重试。");
}

function executionRecord(key: string): Execution | undefined {
  const saved = localStorage.getItem(key);
  if (!saved) return;
  const invalid = () => new Error("本地创建记录不完整，无法安全恢复。请核对原操作的成员部署后处理这条记录。");
  let payload: { version?: number; execution?: Execution } | null;
  try { payload = JSON.parse(saved); } catch { throw invalid(); }
  const { version, execution } = payload ?? {};
  if (version !== storageVersion || !execution || !execution.id || !execution.actor?.origin || !execution.actor.username
    || (execution.mode !== undefined && !["create", "append"].includes(execution.mode))
    || !["installing", "publishing", "failed", "complete"].includes(execution.phase)
    || !execution.preview?.input?.fleetName || !execution.preview.input.namespace || !execution.preview.fleetNamespace || !execution.preview.clusterName
    || (execution.preview.targetId !== undefined && (typeof execution.preview.targetId !== "string" || !execution.preview.targetId))
    || execution.request?.operationId !== execution.id || execution.request?.name !== execution.preview.input.fleetName
    || (execution.namespacePreparation !== undefined && (!["pending", "preparing", "ready"].includes(execution.namespacePreparation)
      || execution.preview.input.namespace !== execution.preview.input.fleetName))
    || execution.request?.modelName !== execution.preview.input.modelName
    || !Array.isArray(execution.request?.members) || !Array.isArray(execution.preview.members)
    || !Array.isArray(execution.members) || !execution.preview.members.length
    || execution.request.members.length !== execution.preview.members.length
    || execution.members.length !== execution.preview.members.length
    || !execution.preview.members.every((member, index) => {
      const request = execution.request.members[index];
      return !!member?.planHash && member.plan?.hash === member.planHash && member.diff?.planHash === member.planHash
        && member.namespace === execution.preview.input.namespace && member.plan.release?.name === member.release
        && member.plan.release.namespace === member.namespace && member.planRequest?.release === member.release
        && member.planRequest.namespace === member.namespace && ["helm", "llmsvc"].includes(member.applyWith)
        && request?.name === member.id && request.namespace === member.namespace && request.release === member.release
        && execution.members[index]?.id === member.id && execution.members[index].phase in messages;
    })) {
    throw invalid();
  }
  return execution;
}

function recoverExecution(key: string, actor: OperationActor): { execution?: Execution; error?: string } {
  try {
    const execution = executionRecord(key);
    if (!execution) return {};
    if (execution.actor.origin !== actor.origin || execution.actor.username !== actor.username) {
      return { error: "创建记录属于其他登录用户或 Console。请回到原站点和账号继续。" };
    }
    return { execution: execution.phase === "complete" ? undefined : execution };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

function saveExecution(key: string, execution: Execution) {
  const saved = executionRecord(key);
  if (saved && saved.id !== execution.id && saved.phase !== "complete") {
    throw new Error("另一个创建操作已保存在此浏览器中。重新打开向导可查看已保存操作。");
  }
  localStorage.setItem(key, JSON.stringify({ version: storageVersion, execution }));
}

function executionContextError(execution: Execution, actor: OperationActor, data: SiteContext) {
  if (execution.actor.origin !== actor.origin || execution.actor.username !== actor.username
    || execution.preview.targetId !== data.targetId || execution.preview.clusterName !== data.clusterName
    || execution.preview.fleetNamespace !== data.fleetNamespace) {
    return "创建记录与当前账号、站点或 Fleet 命名空间不一致。请切回原环境继续。";
  }
}

function ErrorNotice({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return <Alert variant="destructive">
    <AlertDescription className="fleet:w-full">
      <p className="fleet:break-words">{children}</p>
      {onRetry && <Button type="button" size="sm" variant="outline" className="fleet:mt-3" onClick={onRetry}>重新加载</Button>}
    </AlertDescription>
  </Alert>;
}

function Stepper({ step, model, rows, onChange }: { step: Step; model?: WizardModel; rows: SelectionRow[]; onChange: (next: Step) => void }) {
  return <nav aria-label="创建步骤" className="fleet-wizard-stepper">
    <ol className="fleet-wizard-stepper-list">
      {steps.map((title, index) => {
        const active = index === step;
        const complete = index < step;
        const stateAttr = complete ? "done" : active ? "active" : "pending";
        return <li key={title} className="fleet-wizard-step-item">
          {index > 0 && <span aria-hidden className="fleet-wizard-step-line" data-done={index <= step} />}
          <button
            type="button"
            disabled={!complete}
            data-state={stateAttr}
            aria-current={active ? "step" : undefined}
            onClick={() => onChange(index as Step)}
            className="fleet-wizard-step"
          >
            <span aria-hidden className="fleet-wizard-step-badge">
              {complete ? <Check className="fleet:size-3.5" /> : index + 1}
            </span>
            <span>{title}</span>
            {complete && index === 0 && model && <Badge variant="outline" className={`${stepSummaryTagClassName} fleet:h-5 fleet:max-w-[140px] fleet:px-1.5 fleet:text-[11px]`} title={`${model.label} · ${rows.map(({group}) => group.product).join("+")}`}><span className="fleet:truncate">{model.label} · {rows.map(({group}) => group.product).join("+")}</span></Badge>}
          </button>
        </li>;
      })}
    </ol>
  </nav>;
}

type ModelPickerNavigation = { locateSelected: () => void };
const stepLoadingClassName = "fleet:min-h-24 fleet:flex-1 fleet:p-4 fleet:text-center";

function ModelPicker({ catalogs, catalog, models, inventory, downloadedModels, error, selected, onCatalogChange, onRetry, onSelect, navigationRef }: {
  catalogs: WizardSiteData["catalogs"];
  catalog: string | undefined;
  models?: WizardModel[];
  inventory?: GpuGroup[];
  downloadedModels: DownloadedModelFile[];
  error: string;
  selected?: WizardModel;
  onCatalogChange: (catalog: string) => void;
  onRetry: () => void;
  onSelect: (model: WizardModel) => void;
  navigationRef: Ref<ModelPickerNavigation>;
}) {
  const [search, setSearch] = useState("");
  const [tag, setTag] = useState("");
  const [compatibleOnly, setCompatibleOnly] = useState(false);
  const [downloadedOnly, setDownloadedOnly] = useState(false);
  const [locateRequest, setLocateRequest] = useState(0);
  const [scrolled, setScrolled] = useState(false);
  const selectedCard = useRef<HTMLButtonElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const tags = useMemo(() => [...new Set(models?.flatMap((model) => model.tags))].sort(), [models]);
  const compatibleProductsByModelId = useMemo(() => {
    if (!models || !inventory?.length) return undefined;
    const map = new Map<string, string[]>();
    for (const model of models) {
      const products = inventory
        .filter((group) => matchingRecipes(model, group).length > 0)
        .map((group) => group.product);
      if (products.length) map.set(model.id, products);
    }
    return map;
  }, [models, inventory]);
  const compatibleModelIds = useMemo(
    () => (compatibleProductsByModelId ? new Set(compatibleProductsByModelId.keys()) : undefined),
    [compatibleProductsByModelId],
  );
  const downloadedByModelId = useMemo(() => {
    const map = new Map<string, DownloadedModelFile[]>();
    if (!models || !downloadedModels.length) return map;
    for (const model of models) {
      const matched = downloadedModels.filter((file) => matchesCatalogModel(file, model));
      if (matched.length) map.set(model.id, matched);
    }
    return map;
  }, [models, downloadedModels]);
  const visible = useMemo(() => {
    const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (models ?? [])
      .filter((model) => (!tag || model.tags.includes(tag))
        && (!compatibleOnly || !compatibleModelIds || compatibleModelIds.has(model.id))
        && (!downloadedOnly || downloadedByModelId.has(model.id))
        && terms.every((term) => [model.label, model.name, model.catalog, model.source?.hf ?? "", ...model.tags, ...model.tags.map((item) => modelTagLabels[item] ?? item)].some((value) => value.toLowerCase().includes(term))))
      .sort((a, b) => {
        const aCompat = compatibleModelIds ? Number(compatibleModelIds.has(a.id)) : 0;
        const bCompat = compatibleModelIds ? Number(compatibleModelIds.has(b.id)) : 0;
        if (bCompat !== aCompat) return bCompat - aCompat;
        const aDl = Number(downloadedByModelId.has(a.id));
        const bDl = Number(downloadedByModelId.has(b.id));
        if (bDl !== aDl) return bDl - aDl;
        return Number(b.variants.length > 0) - Number(a.variants.length > 0);
      });
  }, [models, search, tag, compatibleOnly, downloadedOnly, compatibleModelIds, downloadedByModelId]);

  useImperativeHandle(navigationRef, () => ({
    locateSelected() {
      if (!selected) return;
      setSearch("");
      setTag("");
      setCompatibleOnly(false);
      setDownloadedOnly(false);
      if (catalogs.some(({ name }) => name === selected.catalog) && selected.catalog !== catalog) onCatalogChange(selected.catalog);
      setLocateRequest((request) => request + 1);
    },
  }), [catalog, catalogs, onCatalogChange, selected]);

  const autoScrolledId = useRef<string>(undefined);
  useEffect(() => {
    if (locateRequest) {
      selectedCard.current?.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
      return;
    }
    if (selected?.id && autoScrolledId.current !== selected.id && selectedCard.current) {
      autoScrolledId.current = selected.id;
      selectedCard.current.scrollIntoView({ block: "center", inline: "nearest" });
    }
  }, [locateRequest, selected?.id, visible.length]);

  return <div className="fleet-wizard-step0-grid">
    <div className="fleet-wizard-col">
      <SectionCard
        title="1. 模型"
        className="fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col"
        contentClassName="fleet:relative fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col fleet:gap-3"
        actions={
          <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-2">
            {catalogs.length > 1 && <FilterSelect
              title="目录"
              options={catalogs.map(({ name }) => ({ value: name, label: name || "默认目录" }))}
              value={catalog}
              onValueChange={(value) => {
                if (!value || value === catalog) return;
                setTag("");
                onCatalogChange(value);
              }}
              disabled={catalogs.length < 2}
              clearable={false}
            />}

            {models && <Badge variant="outline">{visible.length === models.length ? `${models.length} 个模型` : `${visible.length} / ${models.length}`}</Badge>}
          </div>
        }
      >
        <div className="fleet:shrink-0">
          <InputGroup>
            <InputGroupAddon><Search aria-hidden className="fleet:size-4" /></InputGroupAddon>
            <InputGroupInput type="search" aria-label="搜索模型" placeholder="搜索模型名称、来源或标签…" value={search} onChange={(event) => setSearch(event.target.value)} />
          </InputGroup>
        </div>
        <div className="fleet-model-tags">
          <button type="button" aria-pressed={!tag && !compatibleOnly && !downloadedOnly} onClick={() => { setTag(""); setCompatibleOnly(false); setDownloadedOnly(false); }}>全部</button>
          {compatibleModelIds && (
            <button type="button" aria-pressed={compatibleOnly} onClick={() => setCompatibleOnly((value) => !value)}>
              本集群显卡可用 ({compatibleModelIds.size})
            </button>
          )}
          {downloadedModels.length > 0 && (
            <button type="button" aria-pressed={downloadedOnly} onClick={() => setDownloadedOnly((value) => !value)}>
              本地已下载 ({downloadedByModelId.size})
            </button>
          )}
          {tags.map((item) => <button key={item} type="button" aria-pressed={tag === item} onClick={() => setTag((current) => current === item ? "" : item)}>{modelTagLabels[item] ?? item}</button>)}
        </div>
        {error ? <ErrorNotice onRetry={onRetry}>{error}</ErrorNotice>
          : !models ? <Spinner text="正在读取模型目录…" wrapperClassName={stepLoadingClassName} />
          : !visible.length ? <Empty><EmptyHeader><EmptyTitle>{models.length ? "没有匹配的模型" : "当前目录没有模型"}</EmptyTitle></EmptyHeader></Empty>
          : <>
            <div
              ref={gridRef}
              onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 120)}
              className="fleet:grid fleet:min-h-0 fleet:flex-1 fleet:content-start fleet:gap-2.5 fleet:overflow-y-auto fleet:pr-1"
            >
              {visible.map((model) => {
                const isSelected = selected?.id === model.id;
                const matchedFiles = downloadedByModelId.get(model.id);
                const compatibleProducts = compatibleProductsByModelId?.get(model.id);
                const compatible = !compatibleModelIds || Boolean(compatibleProducts?.length);
                return <button
                  key={model.id}
                  ref={isSelected ? selectedCard : undefined}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => onSelect(model)}
                  className="fleet-wizard-choice-card fleet:focus-visible:outline-2 fleet:focus-visible:outline-ring"
                >
                  <div className="fleet:flex fleet:items-start fleet:justify-between fleet:gap-2">
                    <span className="fleet:min-w-0 fleet:truncate fleet:text-sm fleet:font-semibold fleet:text-foreground" title={model.label}>{model.label}</span>
                    <Badge variant={isSelected ? "info" : "outline"} className="fleet:shrink-0">
                      {model.variants.length} 个配方
                    </Badge>
                  </div>
                  <span className="fleet:truncate fleet:font-mono fleet:text-xs fleet:text-muted-foreground" title={model.source?.hf || model.catalog}>
                    {model.source?.hf || model.catalog}
                  </span>
                  {(compatibleProducts?.length || matchedFiles) ? (
                    <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-1">
                      {compatibleProducts?.length && (
                        <Badge
                          variant="info"
                          className="fleet:h-5 fleet:px-1.5 fleet:text-[11px]"
                          title={`适配本集群显卡：${compatibleProducts.join("、")}`}
                        >
                          本集群显卡可用
                        </Badge>
                      )}
                      {matchedFiles && (
                        <Badge
                          variant="success"
                          className="fleet:h-5 fleet:px-1.5 fleet:text-[11px]"
                          title={matchedFiles.map((f) => `${f.node}: ${f.fullPath}`).join("\n")}
                        >
                          本地已下载
                        </Badge>
                      )}
                    </div>
                  ) : !compatible ? (
                    <span className="fleet:text-[11px] fleet:text-muted-foreground">当前集群显卡暂无兼容配方</span>
                  ) : null}
                  {model.description && <p className="fleet:line-clamp-2 fleet:text-xs fleet:leading-5 fleet:text-muted-foreground">{model.description}</p>}
                  {!!model.tags.length && <div className="fleet:mt-0.5 fleet:flex fleet:flex-wrap fleet:gap-1">
                    {[...new Set(model.tags)].slice(0, 3).map((item) => <Badge key={item} variant="secondary" className="fleet:h-5 fleet:px-1.5 fleet:text-[11px] fleet:font-normal">{modelTagLabels[item] ?? item}</Badge>)}
                  </div>}
                </button>;
              })}
            </div>
            {scrolled && <Button type="button" variant="outline" size="icon-sm" title="回到顶部" aria-label="回到顶部"
              className="fleet:absolute fleet:right-5 fleet:bottom-4 fleet:rounded-full fleet:bg-card fleet:shadow-sm"
              onClick={() => gridRef.current?.scrollTo({ top: 0, behavior: "smooth" })}>
              <ArrowUpToLine aria-hidden className="fleet:size-4" />
            </Button>}
          </>}
      </SectionCard>
    </div>

  </div>;
}

function HardwareRecipes({ inventory, error, model, groups, rows, focused, onFocus, onChange, onRetry }: {
  inventory?: GpuGroup[]; error: string; model?: WizardModel; groups: Record<string, GroupDraft>; rows: SelectionRow[];
  focused?: string; onFocus: (id: string) => void; onChange: (id: string, draft?: GroupDraft) => void; onRetry: () => void;
}) {
  const active = inventory?.find(({id}) => id === focused) ?? inventory?.find(({id}) => groups[id]);
  const recipes = model && active ? matchingRecipes(model, active) : [];
  return <>
    <section className="fleet-selection-panel" aria-label="硬件选择">
      <header><div className="fleet:flex fleet:justify-between fleet:items-center"><h3>2. 硬件</h3><Badge variant="outline">已选 {rows.length} / {inventory?.length ?? 0} 种</Badge></div><p>勾选要部署的 GPU 硬件（支持多选）；空闲卡数为节点级可分配数，实际调度受集群配额约束。</p></header>
      <div className="fleet-selection-scroll">
        {error ? <ErrorNotice onRetry={onRetry}>{error}</ErrorNotice> : !inventory ? <Spinner text="正在读取 GPU 资源…" wrapperClassName={stepLoadingClassName} /> : !inventory.length ? <p>当前集群没有 GPU 资源。</p> : inventory.map((group) => {
          const compatible = model ? matchingRecipes(model, group) : [];
          const available = model ? defaultAvailableRecipe(model, group) : undefined;
          const choice = groups[group.id];
          return <div key={group.id} className="fleet-hardware-card" data-selected={!!choice} data-focused={active?.id === group.id} data-disabled={!available}>
            <input type="checkbox" aria-label={`选择 ${group.product}`} checked={!!choice} disabled={!choice && !available}
              onChange={(event) => { if (event.target.checked && available) { onChange(group.id, recipeDefaults(available)); onFocus(group.id); } else onChange(group.id); }}/>
            <button type="button" aria-label={`查看 ${group.product} 配方`} disabled={!compatible.length} onClick={() => onFocus(group.id)}>
              <span className="fleet:flex fleet:justify-between fleet:gap-2"><strong>{group.product}</strong><Badge variant={choice ? "info" : "outline"}>{group.freeCards === undefined ? "空闲未知" : group.freeCards} / {group.totalCards} 卡空闲</Badge></span>
              <span>{choice ? `已选配方：${choice.recipe.id}` : compatible.length ? `共 ${compatible.length} 个兼容配方` : "当前模型暂无兼容此显卡的配方"}</span>
              {choice && <span className="fleet:text-primary fleet:text-right">查看配方 ›</span>}
              {!choice && compatible.length > 0 && !available && <span>当前空闲资源不足以部署兼容配方</span>}
            </button>
          </div>;
        })}
      </div>
    </section>
    <section className="fleet-selection-panel" aria-label="配方选择">
      <header><div className="fleet:flex fleet:justify-between fleet:items-center"><h3>3. 配方 {active && <Badge variant="info">{active.product}</Badge>}</h3><Badge variant="outline">{recipes.length} 个兼容配方</Badge></div><p>{active ? `为 ${active.product} 选择要使用的推理部署配方` : "选择硬件查看对应部署配方"}</p></header>
      <div className="fleet-selection-scroll">
        {recipes.map((recipe) => { const selected = active && groups[active.id]?.recipe.id === recipe.id; const capacityError = active && recipeCapacityError(recipe, active); return <button key={recipe.id} type="button" disabled={!!capacityError} aria-pressed={!!selected} className="fleet-wizard-choice-card fleet:w-full" onClick={() => active && onChange(active.id, recipeDefaults(recipe))}>
          <span className="fleet:flex fleet:justify-between fleet:gap-2"><strong className="fleet:text-xs">{recipe.id}</strong>{selected && <Badge variant="info">已选用</Badge>}</span>
          <span className="fleet:flex fleet:flex-wrap fleet:gap-1 fleet:text-xs fleet:text-muted-foreground">{recipe.engine || "引擎未标注"} · {recipe.chartVersion || recipe.version || "默认版本"} · {recipe.nodes} 节点 · {recipeUnitCards(recipe)} 卡<ReviewRecipeBadges model={model} recipe={recipe}/></span>
          {recipe.description && <p className="fleet:text-xs fleet:text-muted-foreground">{recipe.description}</p>}{capacityError && <p className="fleet:text-xs fleet:text-destructive">{capacityError}</p>}
        </button>; })}
      </div>
      <div className="fleet-selection-summary"><div className="fleet:flex fleet:justify-between"><span>已选组合</span><span>{rows.length} 组 · 共 {rows.reduce((sum,row) => sum + row.selection.minCards,0)} 卡</span></div>{rows.map(({group,recipe}) => <div className="fleet:flex fleet:justify-between fleet:gap-3" key={group.id}><span>{group.product}</span><span className="fleet:truncate">{recipe.id}</span></div>)}</div>
    </section>
  </>;
}

function eligibleNodesSatisfyCapacity(
  resolvedNodes: readonly string[],
  clusterNodes: readonly SwissNode[],
  group: GpuGroup,
  recipe: Recipe,
  selection: { groupId: string; recipeId: string; recipeVersion?: string; minCards: number; maxCards: number },
): boolean {
  if (!clusterNodes.length) return true;
  const eligibleSet = new Set(resolvedNodes);
  const matchingNodes = clusterNodes.filter(
    (node) =>
      node.Name &&
      node.Ready &&
      node.Schedulable &&
      node.GPUs > 0 &&
      node.GPUProduct === group.product &&
      eligibleSet.has(node.Name),
  );
  if (!matchingNodes.length) return false;
  const cardsByNode = matchingNodes.map((node) => node.GPUs);
  const totalCards = cardsByNode.reduce((sum, cards) => sum + cards, 0);
  const constrainedGroup: GpuGroup = {
    ...group,
    cardsByNode,
    freeByNode: cardsByNode,
    totalCards,
    freeCards: totalCards,
  };
  return !resourceRange(selection, recipe, constrainedGroup).error;
}

function MemberParameters({ api, model, rows, groups, drafts, focused, onFocus, serviceModelName, prefill, prefillRevision, downloadedModels, clusterNodes, onDraft, onValidity, onSelection }: {
  api: FleetApi; model: WizardModel; rows: SelectionRow[]; groups: Record<string, GroupDraft>; drafts: Record<string, MemberConfigDraft>;
  focused?: string; onFocus: (id: string) => void; serviceModelName: string; prefill?: CreationPrefill; prefillRevision: number;
  downloadedModels: DownloadedModelFile[]; clusterNodes: SwissNode[];
  onDraft: (id: string, draft: MemberConfigDraft) => void; onValidity: (id: string, valid: boolean) => void;
  onSelection: (id: string, selection: {recipeId?: string;recipeVersion?:string;minCards:number;maxCards:number}) => void;
}) {
  const active = rows.find(({group}) => group.id === focused) ?? rows[0];
  const [syncRevision, setSyncRevision] = useState(0);
  const [synced, setSynced] = useState(false);
  const [syncError, setSyncError] = useState("");
  const [showAllDownloads, setShowAllDownloads] = useState(false);
  const groupedDownloads = useMemo(() => groupDownloadedPaths(downloadedModels, model), [downloadedModels, model]);
  const matchingDownloads = groupedDownloads.filter((item) => item.matchesModel);
  const visibleDownloads = showAllDownloads || !matchingDownloads.length ? groupedDownloads : matchingDownloads;
  const compatibleNodeNamesFor = (groupProduct: string) =>
    clusterNodes.length
      ? new Set(
          clusterNodes
            .filter((node) => node.Name && node.Ready && node.Schedulable && node.GPUs > 0 && node.GPUProduct === groupProduct)
            .map((node) => node.Name!),
        )
      : undefined;
  const renderLocalPathHelper = (row: SelectionRow) => {
    if (!groupedDownloads.length) return undefined;
    const groupProduct = row.group.product;
    const compatibleNodeNames = compatibleNodeNamesFor(groupProduct);
    const currentSelection = drafts[row.group.id]?.selection
      ? { ...drafts[row.group.id].selection, groupId: row.group.id }
      : row.selection;
    const prefillPath = normalizeModelPath(prefill?.localPath);
    const prefillLabel = prefill?.modelKey
      ? { modelKey: prefill.modelKey, labelPrefix: prefill.labelPrefix || DEFAULT_MODEL_LABEL_PREFIX }
      : undefined;
    return (currentPath: string, onSelectPath: (path: string) => void) => {
      const normalized = normalizeModelPath(currentPath);
      const prefillApplies = Boolean(prefillLabel && (!prefillPath || !normalized || normalized === prefillPath));
      const resolvedDownload = prefillApplies
        ? undefined
        : resolveModelWeightLabel(downloadedModels, model, {
            localPath: normalized || undefined,
            preferredNodes: compatibleNodeNames,
          });
      const insufficientEligibleCapacity = Boolean(
        resolvedDownload &&
        !eligibleNodesSatisfyCapacity(resolvedDownload.nodes, clusterNodes, row.group, row.recipe, currentSelection),
      );
      const effectiveLabel = prefillApplies
        ? prefillLabel
        : resolvedDownload && !insufficientEligibleCapacity
          ? resolvedDownload
          : undefined;
      const selectedDownloadInfo = normalized
        ? (effectiveLabel
            ? groupedDownloads.find(
                (item) =>
                  normalizeModelPath(item.fullPath) === normalized &&
                  item.key === effectiveLabel.modelKey &&
                  item.labelPrefix === effectiveLabel.labelPrefix,
              )
            : undefined)
          ?? groupedDownloads.find((item) => normalizeModelPath(item.fullPath) === normalized && item.matchesModel)
          ?? groupedDownloads.find((item) => normalizeModelPath(item.fullPath) === normalized)
        : undefined;
      const pathMissingOnGpuNodes = Boolean(
        selectedDownloadInfo && compatibleNodeNames && compatibleNodeNames.size > 0
          && selectedDownloadInfo.nodes.length > 0
          && !selectedDownloadInfo.nodes.some((node) => compatibleNodeNames.has(node)),
      );
      return (
        <div className="fleet:space-y-1.5 fleet:pt-0.5 fleet:text-xs">
          <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
            <span className="fleet:text-muted-foreground">
              从「模型文件」快速填入{matchingDownloads.length ? `（匹配当前模型 ${matchingDownloads.length} 个）` : ""}
            </span>
            {matchingDownloads.length > 0 && groupedDownloads.length > matchingDownloads.length && (
              <Button type="button" variant="ghost" size="sm" className="fleet:h-6 fleet:px-2 fleet:text-xs" onClick={() => setShowAllDownloads((v) => !v)}>
                {showAllDownloads ? "仅看当前模型" : `查看全部已下载 (${groupedDownloads.length})`}
              </Button>
            )}
          </div>
          <div className="fleet:flex fleet:flex-wrap fleet:gap-1.5">
            {visibleDownloads.slice(0, 8).map((item) => {
              const selectedPath = normalized === normalizeModelPath(item.fullPath)
                && (!selectedDownloadInfo || (selectedDownloadInfo.key === item.key && selectedDownloadInfo.labelPrefix === item.labelPrefix));
              const size = formatModelSize(item.sizeBytes);
              const onGpu = !compatibleNodeNames || !compatibleNodeNames.size || item.nodes.some((n) => compatibleNodeNames.has(n));
              return (
                <button
                  key={`${item.fullPath}:${item.labelPrefix}:${item.key}`}
                  type="button"
                  aria-pressed={selectedPath}
                  onClick={() => onSelectPath(item.fullPath)}
                  className={`fleet:inline-flex fleet:max-w-full fleet:items-center fleet:gap-1.5 fleet:rounded-md fleet:border fleet:px-2.5 fleet:py-1 fleet:text-left fleet:transition-colors ${
                    selectedPath
                      ? "fleet:border-primary fleet:bg-primary/10 fleet:text-foreground"
                      : "fleet:border-border fleet:bg-background fleet:text-muted-foreground fleet:hover:border-primary/50 fleet:hover:text-foreground"
                  }`}
                  title={`${item.fullPath}${item.nodes.length ? ` · 节点：${item.nodes.join(", ")}` : ""}`}
                >
                  <span className="fleet:truncate fleet:font-mono">{item.fullPath}</span>
                  {item.nodes.length > 0 && <Badge variant={onGpu ? "outline" : "warning"} className="fleet:h-4 fleet:px-1 fleet:text-[10px] fleet:font-normal">{item.nodes.join(",")}</Badge>}
                  {size && <span className="fleet:shrink-0 fleet:text-[10px] fleet:text-muted-foreground">{size}</span>}
                </button>
              );
            })}
          </div>
          {effectiveLabel && (
            <p className="fleet:text-muted-foreground">
              默认调度标签：<code className="fleet:font-mono">{`${effectiveLabel.labelPrefix}/${effectiveLabel.modelKey}=ready`}</code>
            </p>
          )}
          {insufficientEligibleCapacity && resolvedDownload && !pathMissingOnGpuNodes && (
            <p className="fleet:text-warning">
              注意：就绪权重当前仅位于节点 {resolvedDownload.nodes.join("、")}，不足以容纳当前配置的拓扑与卡数（最多 {currentSelection.maxCards} 卡），暂未自动绑定模型调度标签；请先在「模型文件」将权重分发至更多 {groupProduct} 节点。
            </p>
          )}
          {pathMissingOnGpuNodes && selectedDownloadInfo && (
            <p className="fleet:text-warning">
              注意：路径 <code>{selectedDownloadInfo.fullPath}</code> 当前仅记录在节点 {selectedDownloadInfo.nodes.join("、")}，所选 GPU 节点（{groupProduct}）可能未存放该权重，建议先在「模型文件」分发至目标 GPU 节点。
            </p>
          )}
        </div>
      );
    };
  };
  const toolbarActions = rows.length > 1 && <div className="fleet-member-sync"><Button type="button" size="sm" variant="outline" disabled={!drafts[active?.group.id]?.hasCommonChanges || rows.some(({group}) => !drafts[group.id]?.editorState || !!drafts[group.id]?.error)} onClick={() => {
        if (!active) return;
        setSynced(false);
        setSyncError("");
        const source = drafts[active.group.id];
        let updates: { groupId: string; draft: MemberConfigDraft }[];
        try {
          updates = rows.filter(({group}) => group.id !== active.group.id).map(({group}) => ({
            groupId: group.id,
            draft: syncCommonMemberConfig(source, drafts[group.id]),
          }));
        } catch (error) {
          setSyncError(errorMessage(error));
          return;
        }
        for (const update of updates) {
          onDraft(update.groupId, update.draft);
          onValidity(update.groupId, false);
        }
        setSyncRevision((revision) => revision + 1);
        setSynced(true);
      }}>同步通用配置</Button>{rows.some(({group}) => !drafts[group.id]?.editorState || !!drafts[group.id]?.error) && <span>请等待所有成员加载完成，并修正配置错误后同步</span>}</div>;
  return <div className="fleet-parameter-panel">
    <aside className="fleet-member-rail"><header><h3>已选资源与配方</h3><p>共 {rows.length} 组显卡 · 点击切换右侧配置对象</p></header>{rows.map(({group,recipe,selection,range}) => <button type="button" key={group.id} aria-label={`配置 ${group.product}`} aria-pressed={active?.group.id === group.id} onClick={() => onFocus(group.id)}>
      <span className="fleet-member-card-row"><strong title={group.product}>{group.product}</strong><span className="fleet-member-card-count">{countRange(selection.minCards,selection.maxCards)} 卡 · {countRange(range.minReplicas,range.maxReplicas)} 实例</span></span>
      <span className="fleet-member-card-row"><span className="fleet-member-card-recipe" title={recipe.id}>{recipe.id}</span><span className="fleet-member-card-badges">{recipeInfo(model, recipe).optimized && <Badge variant="info">调优</Badge>}{recipeInfo(model, recipe).isDefault && <Badge variant="outline">默认</Badge>}{!!drafts[group.id]?.changedCount && <Badge variant="info">已改 {drafts[group.id].changedCount} 项</Badge>}</span></span>
    </button>)}</aside>
    <div className="fleet-member-editor">
      {syncError && <ErrorNotice>{syncError}</ErrorNotice>}
      {synced && <Alert><AlertDescription>已将非硬件绑定通用配置同步至其余推理服务（各服务独立的 GPU 型号、卡数与配方保持不变）。</AlertDescription></Alert>}
      {rows.map((row) => <div key={row.group.id} hidden={row.group.id !== active?.group.id} className="fleet-member-editor-instance">
        <MemberParameterEditor key={`${model.id}:${row.group.id}:${groups[row.group.id].recipe.id}:${syncRevision}:${prefillRevision}`} api={api} model={model} row={row} serviceModelName={serviceModelName} draft={drafts[row.group.id]} prefill={prefill} downloadedModels={downloadedModels} clusterNodes={clusterNodes} toolbarActions={toolbarActions} localPathHelper={renderLocalPathHelper(row)} onDraft={onDraft} onValidity={onValidity} onSelection={onSelection}/>
      </div>)}
    </div>
  </div>;
}

function MemberParameterEditor({api, model, row: active, serviceModelName, draft, prefill, downloadedModels, clusterNodes, toolbarActions, localPathHelper, onDraft, onValidity, onSelection}: {
  api: FleetApi; model: WizardModel; row: SelectionRow; serviceModelName: string; draft?: MemberConfigDraft; prefill?: CreationPrefill; downloadedModels: DownloadedModelFile[]; clusterNodes: SwissNode[]; toolbarActions?: ReactNode;
  localPathHelper?: (currentPath: string, onSelectPath: (path: string) => void) => ReactNode;
  onDraft: (id: string,draft:MemberConfigDraft) => void; onValidity: (id:string,valid:boolean) => void; onSelection: (id:string,selection:{recipeId?:string;recipeVersion?:string;minCards:number;maxCards:number}) => void;
}) {
  const adapter = useMemo<InferenceMemberConfigAdapter>(() => ({
    loadContext: (signal) => api.loadDraftConfigContext!(model.catalog, model.name, active.recipe.id, active.recipe.version, signal),
    loadRecipeVersion: (catalog, name, variant, version, signal) => api.rawRecipeVersion!(catalog, name, variant, version, signal),
    listRecipeVersions: async (catalog, name, variant, signal) => (await api.recipeHistory(catalog, name, variant, signal)).revisions.map(({version}) => version),
    compose: async (request, signal) => await api.compose(request as unknown as SwissPlanRequest, signal) as unknown as Record<string, unknown>,
    diff: async (hash, signal) => await api.diff(hash, signal) as unknown as Record<string, unknown>,
  }), [api, model.catalog, model.name, active?.recipe.id, active?.recipe.version]);
  const compatibleNodeNames = useMemo(
    () =>
      clusterNodes.length
        ? new Set(
            clusterNodes
              .filter((node) => node.Name && node.Ready && node.Schedulable && node.GPUs > 0 && node.GPUProduct === active.group.product)
              .map((node) => node.Name!),
          )
        : undefined,
    [clusterNodes, active.group.product],
  );
  const selRecipeId = draft?.selection.recipeId ?? active.selection.recipeId;
  const selRecipeVersion = draft?.selection.recipeVersion ?? active.selection.recipeVersion;
  const selMinCards = draft?.selection.minCards ?? active.selection.minCards;
  const selMaxCards = draft?.selection.maxCards ?? active.selection.maxCards;
  const currentSelection = useMemo(
    () => ({
      groupId: active.group.id,
      recipeId: selRecipeId,
      recipeVersion: selRecipeVersion,
      minCards: selMinCards,
      maxCards: selMaxCards,
    }),
    [active.group.id, selRecipeId, selRecipeVersion, selMinCards, selMaxCards],
  );
  const effectivePrefill = useMemo<CreationPrefill | undefined>(() => {
    if (prefill?.localPath) return prefill;
    const auto = resolveModelWeightLabel(downloadedModels, model, {
      preferredNodes: compatibleNodeNames,
    });
    if (!auto || !eligibleNodesSatisfyCapacity(auto.nodes, clusterNodes, active.group, active.recipe, active.selection)) {
      return prefill;
    }
    return { ...prefill, localPath: auto.fullPath };
  }, [prefill, downloadedModels, model, compatibleNodeNames, clusterNodes, active.group, active.recipe, active.selection]);
  const resolveModelLabel = useMemo(() => {
    const prefillPath = normalizeModelPath(prefill?.localPath);
    const prefillLabelKey = prefill?.modelKey
      ? `${prefill.labelPrefix || DEFAULT_MODEL_LABEL_PREFIX}/${prefill.modelKey}`
      : undefined;
    return (localPath: string) => {
      const normalized = normalizeModelPath(localPath);
      if (prefillLabelKey && (!prefillPath || !normalized || normalized === prefillPath)) {
        return prefillLabelKey;
      }
      const resolved = resolveModelWeightLabel(downloadedModels, model, {
        localPath: normalized || undefined,
        preferredNodes: compatibleNodeNames,
      });
      if (!resolved || !eligibleNodesSatisfyCapacity(resolved.nodes, clusterNodes, active.group, active.recipe, currentSelection)) {
        return undefined;
      }
      return `${resolved.labelPrefix}/${resolved.modelKey}`;
    };
  }, [prefill?.localPath, prefill?.modelKey, prefill?.labelPrefix, downloadedModels, model, compatibleNodeNames, clusterNodes, active.group, active.recipe, currentSelection]);
  return <DraftMemberConfigEditor groupId={active.group.id} catalog={model.catalog} model={model.name} serviceModelName={serviceModelName} gpuGroup={active.group} initialSelection={active.selection} draft={draft} adapter={adapter} prefill={effectivePrefill} resolveModelLabel={resolveModelLabel} toolbarActions={toolbarActions} localPathHelper={localPathHelper}
    onDraftChange={(next) => onDraft(active.group.id,next)} onValidityChange={(valid) => onValidity(active.group.id,valid)} onSelectionChange={(selection) => onSelection(active.group.id,selection)}/>;
}

function selectedRows(data: WizardData, model: WizardModel, groups: Record<string, GroupDraft>): SelectionRow[] {
  return data.gpuGroups.flatMap((group) => {
    const choice = groups[group.id];
    if (!choice) return [];
    const { recipe, minCards, maxCards } = choice;
    const selection = { groupId: group.id, recipeId: recipe.id, recipeVersion: recipe.version, minCards, maxCards };
    const range = matchingRecipes({ ...model, variants: [recipe] }, group).length
      ? resourceRange(selection, recipe, group)
      : { minReplicas: 0, maxReplicas: 0, error: "该配方版本与当前 GPU 资源组不兼容。" };
    return [{ selection, group, recipe, range: !range.error && choice.autoscale && minCards === maxCards
      ? { ...range, error: "开启自动扩缩时，最多 GPU 卡数须大于最少 GPU 卡数。" } : range }];
  });
}

function recipeDefaults(recipe: Recipe): GroupDraft {
  const cards = recipeUnitCards(recipe);
  return { recipe, minCards: cards, maxCards: cards };
}

function memberProperties(member: MemberPreview, recovery = false) {
  const weightPath = planWeightPath(member.plan);
  return [
    { label: "硬件", value: member.device },
    { label: "配方", value: member.variant },
    { label: "配方版本", value: member.version ?? "—" },
    { label: "Chart", value: member.chart ?? "—" },
    { label: "部署方式", value: member.applyWith === "llmsvc" ? "LLMService" : "Helm" },
    ...(weightPath ? [{ label: "模型权重目录", wide: true, value: <code className={recovery ? "fleet:break-all" : "fleet:break-all fleet:text-xs"}>{weightPath}</code> }] : []),
    ...(recovery && member.diff.exists ? [{ label: "预期修订", value: member.diff.revision }] : []),
  ];
}

function MemberWarnings({ member }: { member: MemberPreview }) {
  return member.warnings.length > 0 ? <ul className="fleet:list-inside fleet:list-disc fleet:space-y-1 fleet:text-xs fleet:text-warning">{member.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul> : null;
}

function MemberPlan({ member }: { member: MemberPreview }) {
  const [showPlan, setShowPlan] = useState(false);
  const [showDiff, setShowDiff] = useState(true);
  const detailsId = useId();
  const replicas = countRange(member.minReplicas, member.maxReplicas);
  return <SectionCard title={`${member.namespace}/${member.release}`} actions={<Badge variant="outline">{replicas} 个推理实例</Badge>}>
    <div className="fleet:min-w-0 fleet:space-y-3">
      <PropertyList variant="cell" items={memberProperties(member, true)} />
      <MemberWarnings member={member} />
      <div className="fleet:flex fleet:flex-wrap fleet:gap-2">
        <Button type="button" size="sm" variant="outline" aria-expanded={showPlan} aria-controls={`${detailsId}-plan`} onClick={() => setShowPlan((open) => !open)}>查看 Plan</Button>
        <Button type="button" size="sm" variant="outline" aria-expanded={showDiff} aria-controls={`${detailsId}-diff`} onClick={() => setShowDiff((open) => !open)}><GitCompare aria-hidden className="fleet:size-4" />查看 Diff</Button>
      </div>
      <div id={`${detailsId}-plan`} hidden={!showPlan}>
        {showPlan && <CodeBlock language="json" value={JSON.stringify(member.plan, null, 2)} maxHeight="20rem" lineNumbers />}
      </div>
      <div id={`${detailsId}-diff`} hidden={!showDiff}>
        {showDiff && (member.diff.output ? <CodeBlock language="plaintext" value={member.diff.output} maxHeight="20rem" lineNumbers />
          : <p className="fleet:text-sm fleet:text-muted-foreground">Swiss 返回的 Diff 为空。</p>)}
      </div>
    </div>
  </SectionCard>;
}

function DeploymentPreview({ preview, rows, model, loading, error, onRetry, onEditResources, changedCounts }: {
  preview?: Preview; rows: SelectionRow[]; model?: WizardModel; loading: boolean; error: string;
  onRetry: () => void; onEditResources: () => void; changedCounts: Record<string, number>;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const minCards = rows.reduce((sum, row) => sum + row.selection.minCards, 0);
  const maxCards = rows.reduce((sum, row) => sum + row.selection.maxCards, 0);
  return <SectionCard aria-label="推理服务清单预览" aria-busy={loading} className="fleet-resource-review fleet:min-w-0"
    title={<span>推理服务清单预览{loading && <Spinner className="fleet:size-4" />}</span>}
    actions={<div className="fleet:flex fleet:items-center fleet:gap-2"><Badge variant="outline">{rows.length} 个推理服务 · 共 {countRange(minCards, maxCards)} 卡</Badge><Button type="button" size="sm" variant="ghost" onClick={onEditResources}><Pencil className="fleet:size-3.5" />返回第 2 步调整</Button></div>}>
    {error && <ErrorNotice onRetry={onRetry}>{error}</ErrorNotice>}
    <ul className="fleet:space-y-3">{rows.map(({ group, recipe, selection, range }) => {
      const member = preview?.members.find((item) => item.groupId === group.id);
      return <li key={group.id} className="fleet-review-member">
        <div className="fleet:flex fleet:items-center fleet:justify-between fleet:gap-2">
          <h4 className="fleet:text-sm fleet:font-semibold">{member?.release ?? (loading ? "正在生成推理实例名称…" : "等待生成推理实例名称")}</h4>
          <div className="fleet:flex fleet:items-center fleet:gap-2">{!!changedCounts[group.id] && <Badge variant="info">已改 {changedCounts[group.id]} 项</Badge>}
          <Button type="button" variant="ghost" size="sm" disabled={!member} onClick={() => setExpanded((current) => ({ ...current, [group.id]: !current[group.id] }))}>{expanded[group.id] ? "收起最终 YAML" : "展开最终 YAML"}</Button></div>
        </div>
        <ReviewProperties compact items={[
          {label:"显卡型号",value:group.product},
          {label:"部署配方",value:<span className="fleet:flex fleet:items-center fleet:gap-1">{recipe.id}<ReviewRecipeBadges model={model} recipe={recipe}/></span>},
          {label:"实例数量",value:countRange(member?.minReplicas ?? range.minReplicas,member?.maxReplicas ?? range.maxReplicas)},
          {label:"显卡数量",value:`${countRange(selection.minCards,selection.maxCards)} 卡`},
        ]}/>
        {member && expanded[group.id] && <CodeBlock language="yaml" value={stringify(planValues(member.plan))} lineNumbers maxHeight="28rem" />}
        {member && <MemberWarnings member={member}/>}
      </li>;
    })}</ul>
  </SectionCard>;
}

function ExecutionProgress({ execution, running, cleaning, onRetry, onRestart, onAbortAndCleanup, onBack, onCompleteNow, persistenceError, canRun, reading }: {
  execution: Execution;
  running: boolean;
  cleaning: boolean;
  onRetry: () => void;
  onRestart: () => void;
  onAbortAndCleanup?: () => void;
  onBack: () => void;
  onCompleteNow: () => void;
  persistenceError: string;
  canRun: boolean;
  reading: boolean;
}) {
  const completed = execution.phase === "complete";
  const appending = execution.mode === "append";
  const publishing = execution.phase === "publishing";
  const hasAllocatedResources = Boolean(
    execution.request.managedNamespaceUID
    || execution.namespacePreparation === "preparing"
    || execution.namespacePreparation === "ready"
    || execution.members.some((member) => member.submitted || member.phase === "ready" || member.phase === "installing" || member.phase === "waiting-route"),
  );
  const busy = running || cleaning;
  const executionSteps = buildExecutionSteps(execution, running);
  const doneCount = executionSteps.filter((item) => item.state === "done").length;
  return <div className="fleet:mx-auto fleet:w-full fleet:max-w-5xl fleet:space-y-4 fleet:p-4 fleet:md:p-6">
    <section className="fleet:rounded-lg fleet:border fleet:border-border fleet:bg-card fleet:p-5" aria-live="polite">
      <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
        <div>
          <h2 className="fleet:break-words fleet:text-base fleet:font-semibold">{execution.preview.input.modelName}</h2>
          <p className="fleet:mt-1 fleet:text-xs fleet:text-muted-foreground">
            {completed
              ? `全部 ${executionSteps.length} 步已完成`
              : `已完成 ${doneCount} / ${executionSteps.length} 步`}
          </p>
        </div>
        {completed ? <Badge variant="success">{appending ? "资源已添加到模型服务" : "模型服务已创建"}</Badge> : <Badge variant={execution.phase === "failed" ? "warning" : "info"}>{execution.phase === "failed" ? appending ? "添加待继续" : "创建待继续" : appending && (publishing || running) ? "正在添加资源…" : publishing ? "正在发布模型服务" : running ? "正在执行创建步骤" : "可以继续安装"}</Badge>}
      </div>
      <ol aria-label="创建执行步骤" className="fleet-exec-steps fleet:mt-5 fleet:border-t fleet:border-border fleet:pt-5">
        {executionSteps.map((item, index) => {
          const isLast = index === executionSteps.length - 1;
          return (
            <li key={item.id} className="fleet-exec-step" data-state={item.state}>
              <div className="fleet-exec-step-rail" aria-hidden="true">
                <span className="fleet-exec-step-badge" data-state={item.state}>
                  {item.state === "done" ? <Check className="fleet:size-3.5" />
                    : item.state === "active" ? <Spinner className="fleet:size-3.5" />
                    : item.state === "failed" ? <X className="fleet:size-3.5" />
                    : index + 1}
                </span>
                {!isLast && <span className="fleet-exec-step-line" data-done={item.state === "done" ? "true" : undefined} />}
              </div>
              <div className={`fleet-exec-step-content${isLast ? " fleet-exec-step-content-last" : ""}`}>
                <div className="fleet:flex fleet:flex-wrap fleet:items-start fleet:justify-between fleet:gap-2">
                  <div className="fleet:min-w-0">
                    <p className="fleet-exec-step-title">{item.title}</p>
                    {item.description && <p className="fleet:mt-0.5 fleet:break-words fleet:text-xs fleet:text-muted-foreground">{item.description}</p>}
                    {item.error && <p className="fleet:mt-1 fleet:break-words fleet:text-xs fleet:text-destructive">{item.error}</p>}
                  </div>
                  <Badge variant={item.state === "done" ? "success" : item.state === "active" ? "info" : item.state === "failed" ? "destructive" : "outline"}>
                    {item.statusLabel}
                  </Badge>
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      {completed && <p className="fleet:mt-3 fleet:border-t fleet:border-border fleet:pt-3 fleet:text-sm fleet:text-muted-foreground">部署配置已下发，正在拉起推理实例。前往服务详情页可查看实例调度、事件日志与调用示例。</p>}
    </section>
    {execution.error && <ErrorNotice>{execution.error}</ErrorNotice>}
    {persistenceError && <ErrorNotice>{persistenceError}</ErrorNotice>}
    {execution.recovery && <FormSection title="确认成员恢复">
      <div className="fleet:space-y-3">
        <p className="fleet:text-sm fleet:text-muted-foreground">{execution.recovery.reason}</p>
        <MemberPlan key={`${execution.recovery.member.planHash}:${execution.recovery.member.diff.revision}`} member={execution.recovery.member} />
      </div>
    </FormSection>}
    <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-end fleet:gap-2">
      {completed ? <>
        <p role="status" className="fleet:text-sm fleet:text-muted-foreground">配置已下发，正在跳转至服务详情页…</p>
        <Button type="button" onClick={onCompleteNow}>立即查看服务详情</Button>
      </> : <>
        {hasAllocatedResources && onAbortAndCleanup ? (
          <Button type="button" variant="destructive" disabled={busy || !canRun} onClick={onAbortAndCleanup}>
            {cleaning ? <><Spinner className="fleet:size-4" />正在清理资源…</> : "放弃并清理已建资源"}
          </Button>
        ) : null}
        <Button type="button" variant="outline" disabled={busy} onClick={onRestart}>
          {hasAllocatedResources ? "仅放弃本地记录" : "重新开始新建"}
          <Tooltip>
            <TooltipTrigger render={<span className="fleet:inline-flex" aria-label="重新开始说明" />}>
              <CircleHelp className="fleet:size-3.5" />
            </TooltipTrigger>
            <TooltipContent>{hasAllocatedResources ? "仅清除浏览器中的本地创建进度，不删除集群内已创建的推理服务和命名空间。" : "重新开始会清除本地创建进度，已部署的成员服务会保留。"}</TooltipContent>
          </Tooltip>
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={onBack}>返回聚合列表</Button>
        <Button type="button" disabled={reading || busy || !canRun} onClick={onRetry}>{reading ? "正在核对站点…" : running ? appending ? "正在添加资源…" : "正在核对创建状态…" : execution.recovery
          ? execution.recovery.action === "apply" ? "确认差异并恢复成员" : "确认差异并安装成员"
          : execution.members.every((member) => member.phase === "ready") ? "重试 Fleet 发布" : "检查状态并继续"}</Button>
      </>}
    </div>
  </div>;
}

export type CreationPrefill = { catalog?: string; model?: string; variant?: string; localPath?: string; node?: string; modelKey?: string; labelPrefix?: string };

type QuickCreateProps = {
  prefill?: CreationPrefill;
  api: FleetApi;
  actor: OperationActor;
  canCreate: boolean;
  onBack: (targetId?: string) => void;
  onComplete: (targetId?: string, createdFleet?: { name: string; namespace: string }) => void;
  recoveryKey: string;
};

export function QuickCreate(props: QuickCreateProps) {
  const [attempt, setAttempt] = useState(0);
  return <QuickCreateWizard key={attempt} {...props} onRestart={() => setAttempt((value) => value + 1)} />;
}

function QuickCreateWizard({ api, actor, prefill, canCreate, onBack, onComplete, recoveryKey, onRestart }: QuickCreateProps & { onRestart: () => void }) {
  const [site, setSite] = useState<WizardSiteData>();
  const [catalog, setCatalog] = useState<string>();
  const [catalogsLoaded, setCatalogsLoaded] = useState(() => new Map<string, WizardModel[]>());
  const [catalogError, setCatalogError] = useState<{ catalog: string; message: string }>();
  const [catalogReload, setCatalogReload] = useState(0);
  const [inventory, setInventory] = useState<GpuGroup[]>();
  const [inventoryError, setInventoryError] = useState("");
  const [inventoryReload, setInventoryReload] = useState(0);
  const [downloadedModels, setDownloadedModels] = useState<DownloadedModelFile[]>([]);
  const [clusterNodes, setClusterNodes] = useState<SwissNode[]>([]);
  const [weightDefaults, setWeightDefaults] = useState<{ recipeKey: string; paths: string[] }>();
  const [recoveryContext, setRecoveryContext] = useState<SiteContext>();
  const [recoveryApi, setRecoveryApi] = useState<FleetApi>();
  const [reading, setReading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [step, setStep] = useState<Step>(0);
  const [selected, setSelected] = useState<WizardModel>();
  const [pdSpecs, setPdSpecs] = useState<Record<string, PdSpec>>({});
  const [groups, setGroups] = useState<Record<string, GroupDraft>>({});
  const [drafts, setDrafts] = useState<Record<string, MemberConfigDraft>>({});
  const [draftValidity, setDraftValidity] = useState<Record<string, boolean>>({});
  const [focusedGroup, setFocusedGroup] = useState<string>();
  const [activePrefill, setActivePrefill] = useState<CreationPrefill | undefined>(prefill);
  const [prefillRevision, setPrefillRevision] = useState(0);
  const [prefillNotice, setPrefillNotice] = useState("");
  const [appendName, setAppendName] = useState<string>();
  const [appendHardware, setAppendHardware] = useState<string>();
  const [newServiceName, setNewServiceName] = useState<string>();
  const [fields, setFields] = useState({ modelName: "", localPath: "" });
  const [preview, setPreview] = useState<Preview>();
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [serviceNameConflict, setServiceNameConflict] = useState("");
  const [previewReload, setPreviewReload] = useState(0);
  const previewActive = useRef(false);
  const previewRequest = useRef(0);
  const [saved] = useState(() => recoverExecution(recoveryKey, actor));
  const [execution, setExecution] = useState(saved.execution);
  const [working, setWorking] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    description: string;
    confirmLabel: string;
    cancelLabel?: string;
    tone?: "default" | "destructive";
    onConfirm: () => void | Promise<void>;
  } | null>(null);
  const [touched, setTouched] = useState(false);
  const [problem, setProblem] = useState("");
  const [persistenceError, setPersistenceError] = useState("");
  const inFlight = useRef(false);
  const operation = useRef<AbortController>(null);
  const mounted = useRef(false);
  const completedId = useRef<string>(undefined);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const modelNameEdited = useRef(false);
  const attemptedServiceNames = useRef(new Set<string>());
  const versionRequests = useRef(new Map<string, symbol>());
  const heading = useRef<HTMLHeadingElement>(null);
  const modelPicker = useRef<ModelPickerNavigation>(null);
  const previousStep = useRef(step);
  const initializedResources = useRef<string>(undefined);
  const [activeApi, setActiveApi] = useState<FleetApi>(api);
  const selectedApi = site ? activeApi : undefined;
  const resolvedSelected = useMemo(() => {
    if (!selected) return undefined;
    let changed = false;
    const variants = selected.variants.map((variant) => {
      if (variant.pd || !isPdRecipe(variant)) return variant;
      const hydrated = pdSpecs[`${selected.id}:${variant.id}:${variant.version ?? ""}`];
      if (!hydrated) return variant;
      changed = true;
      return { ...variant, pd: hydrated };
    });
    return changed ? { ...selected, variants } : selected;
  }, [selected, pdSpecs]);
  const targetModel = site?.allowDeploy ? resolvedSelected : undefined;
  const models = catalog === undefined ? undefined : catalogsLoaded.get(catalog);
  const data = useMemo(() => site && inventory && targetModel ? { ...site, model: targetModel, gpuGroups: inventory } : undefined, [site, inventory, targetModel]);
  const rows = useMemo(() => data && targetModel ? selectedRows(data, targetModel, groups) : [], [data, targetModel, groups]);
  const committedRows = preview ? rows.map((row) => {
    const member = preview.members.find((item) => item.groupId === row.group.id);
    return member ? { ...row, selection: member.selection ?? row.selection, range: { ...row.range, error: undefined, minReplicas: member.minReplicas, maxReplicas: member.maxReplicas } } : row;
  }) : rows;
  const resolvingVersion = Object.values(groups).some((group) => group.resolvingVersion);
  const context = saved.execution ? recoveryContext : site;
  const contextError = context && execution ? executionContextError(execution, actor, context) : undefined;
  const executionApi = saved.execution ? recoveryApi : selectedApi;
  const canRun = canCreate && !!actor.username && !!executionApi && context?.allowDeploy === true && !contextError && !loadError && !reading;

  const weightRecipes = JSON.stringify(rows.map(({ recipe: { id, version } }) => ({ id, version })));
  const defaultPaths = weightDefaults?.recipeKey === weightRecipes ? weightDefaults.paths : [];
  const configuredWeightPaths = [...new Set(
    committedRows
      .map(({ group }) => {
        const raw = drafts[group.id]?.planRequest?.localPath;
        return typeof raw === "string" ? raw.trim() : "";
      })
      .filter((value): value is string => Boolean(value)),
  )];
  const reviewWeightPaths = configuredWeightPaths.length ? configuredWeightPaths : defaultPaths;

  useEffect(() => {
    if (!canCreate || !actor.username || saved.error) return;
    const controller = new AbortController();
    setReading(true);
    setLoadError("");
    const load = (async () => {
      const resolved = await resolveTargetApi(api, controller.signal);
      if (controller.signal.aborted) return;
      const scopedApi = resolved.api;
      if (saved.execution) {
        const result = await scopedApi.loadRecoveryContext(controller.signal);
        if (controller.signal.aborted) return;
        const defaultTargetId = saved.execution.preview.targetId === undefined ? undefined : resolved.defaultTarget;
        const migrated = bindSingleBackend(saved.execution, actor, result, defaultTargetId);
        setExecution(migrated);
        setRecoveryApi(scopedApi);
        setRecoveryContext(result);
        return;
      }
      const result = await scopedApi.loadWizard(controller.signal);
      if (controller.signal.aborted) return;
      setActiveApi(scopedApi);
      setSite(result);
      setCatalog(result.catalogs.find((entry) => entry.name === activePrefill?.catalog)?.name ?? (result.catalogs.find((entry) => entry.default) ?? result.catalogs[0])?.name);
      if (activePrefill?.catalog && !result.catalogs.some((entry) => entry.name === activePrefill.catalog)) setPrefillNotice(`指定目录 ${activePrefill.catalog} 不存在，请重新选择模型。`);
      setCatalogsLoaded(new Map());
      setCatalogError(undefined);
      setSelected(undefined);
      setInventory(undefined);
      setInventoryError("");
      setStep(0);
    })();
    load.catch((error: unknown) => {
      if (!controller.signal.aborted) setLoadError(errorMessage(error));
    }).finally(() => {
      if (!controller.signal.aborted) setReading(false);
    });
    return () => controller.abort();
  }, [api, actor.username, canCreate, reload, saved.error, saved.execution]);

  const pickingModel = step === 0 && !reading && !execution;
  useEffect(() => {
    if (!pickingModel || !canCreate || !site?.allowDeploy || !selectedApi || catalog === undefined || models) return;
    const controller = new AbortController();
    selectedApi.loadCatalog(catalog, controller.signal).then((result) => {
      if (!controller.signal.aborted) setCatalogsLoaded((current) => new Map(current).set(catalog, result));
    }, (error: unknown) => {
      if (!controller.signal.aborted) setCatalogError({ catalog, message: errorMessage(error) });
    });
    return () => controller.abort();
  }, [pickingModel, selectedApi, canCreate, site, catalog, models, catalogReload]);

  useEffect(() => {
    if (!pickingModel || selected || !models?.length) return;
    const requested = activePrefill?.model ? models.find((model) => model.name === activePrefill.model) : undefined;
    if (activePrefill?.model && !requested) setPrefillNotice(`指定模型 ${activePrefill.model} 不在当前目录，请重新选择。`);
    const first = requested ?? models.find((model) => model.variants.length > 0) ?? models[0];
    if (first) chooseModel(first, false);
  }, [pickingModel, selected, models]);

  const needsInventory = !reading && !execution;
  useEffect(() => {
    if (!needsInventory || !canCreate || !site?.allowDeploy || !selectedApi || inventory) return;
    const controller = new AbortController();
    setInventoryError("");
    selectedApi.loadGpuGroups(site.clusterName, controller.signal).then((result) => {
      if (!controller.signal.aborted) setInventory(result);
    }, (error: unknown) => {
      if (!controller.signal.aborted) setInventoryError(errorMessage(error));
    });
    return () => controller.abort();
  }, [needsInventory, selectedApi, canCreate, inventory, inventoryReload, site]);

  useEffect(() => {
    if (!needsInventory || !canCreate || !site?.allowDeploy || !selectedApi) return;
    const controller = new AbortController();
    selectedApi.listDownloadedModels?.(controller.signal).then((items) => {
      if (!controller.signal.aborted) setDownloadedModels(items);
    }, () => {});
    selectedApi.listNodes?.(controller.signal).then((nodes) => {
      if (!controller.signal.aborted) setClusterNodes(nodes);
    }, () => {});
    return () => controller.abort();
  }, [needsInventory, selectedApi, canCreate, site]);

  useEffect(() => {
    if (step !== 2 || execution || !selectedApi || !targetModel) return;
    const controller = new AbortController();
    const recipes: { id: string; version?: string }[] = JSON.parse(weightRecipes);
    const distinctRecipes = new Map(recipes.map((recipe) => [`${recipe.id}/${recipe.version ?? ""}`, recipe]));
    void Promise.allSettled([...distinctRecipes.values()].map(({ id, version }) =>
      selectedApi.defaultWeightPath(targetModel.catalog, targetModel.name, id, version, controller.signal))).then((results) => {
      if (!controller.signal.aborted) setWeightDefaults({ recipeKey: weightRecipes, paths: [...new Set(results.flatMap((result) =>
        result.status === "fulfilled" && result.value ? [result.value] : []))] });
    });
    return () => controller.abort();
  }, [step, execution, selectedApi, targetModel, weightRecipes]);

  useEffect(() => {
    if (!selectedApi || !selected || execution) return;
    const pending = selected.variants.filter((variant) =>
      isPdRecipe(variant) && !variant.pd && !pdSpecs[`${selected.id}:${variant.id}:${variant.version ?? ""}`],
    );
    if (!pending.length) return;
    const controller = new AbortController();
    void Promise.allSettled(pending.map(async (variant) => {
      const resolved = await selectedApi.recipeVersion(selected.catalog, selected.name, variant.id, variant.version, controller.signal);
      return { key: `${selected.id}:${variant.id}:${variant.version ?? ""}`, pd: resolved.pd };
    })).then((results) => {
      if (controller.signal.aborted) return;
      const updates: Record<string, PdSpec> = {};
      for (const result of results) {
        if (result.status === "fulfilled" && result.value.pd) {
          updates[result.value.key] = result.value.pd;
        }
      }
      if (Object.keys(updates).length) {
        setPdSpecs((current) => ({ ...current, ...updates }));
      }
    });
    return () => controller.abort();
  }, [selectedApi, selected, execution, pdSpecs]);

  useEffect(() => {
    if (!targetModel) return;
    setGroups((current) => {
      let changed = false;
      const next: Record<string, GroupDraft> = { ...current };
      for (const [groupId, draft] of Object.entries(current)) {
        const fresh = targetModel.variants.find((variant) => variant.id === draft.recipe.id && variant.version === draft.recipe.version);
        if (fresh?.pd && !draft.recipe.pd) {
          const cards = recipeUnitCards(fresh);
          next[groupId] = { ...draft, recipe: fresh, minCards: cards, maxCards: cards, autoscale: false };
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [targetModel]);

  useEffect(() => {
    if (!data || !targetModel || initializedResources.current === targetModel.id) return;
    initializedResources.current = targetModel.id;
    if (activePrefill?.variant && targetModel.name === activePrefill.model) {
      const recipe = targetModel.variants.find((item) => item.id === activePrefill.variant);
      const group = recipe && data.gpuGroups.find((item) => matchingRecipes({ ...targetModel, variants: [recipe] }, item).length && !recipeCapacityError(recipe, item));
      if (recipe && group) { setGroups({ [group.id]: recipeDefaults(recipe) }); setFocusedGroup(group.id); }
      else setPrefillNotice(`指定配方 ${activePrefill.variant} 与当前 GPU 库存不兼容，请重新选择硬件与配方。`);
      return;
    }
    for (const group of data.gpuGroups) {
      const recipe = defaultAvailableRecipe(targetModel, group);
      if (!recipe) continue;
      setFocusedGroup(group.id);
      setGroups((current) => Object.keys(current).length ? current : { [group.id]: recipeDefaults(recipe) });
      break;
    }
  }, [step, data, targetModel]);

  useEffect(() => {
    if (step !== previousStep.current) heading.current?.focus();
    previousStep.current = step;
  }, [step]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      operation.current?.abort();
      versionRequests.current.clear();
    };
  }, [actor.origin, actor.username, recoveryKey]);

  useEffect(() => {
    if (execution?.phase !== "complete" || completedId.current === execution.id) return;
    try {
      if (executionRecord(recoveryKey)?.id === execution.id) localStorage.removeItem(recoveryKey);
    } catch { /* The persisted completion can be safely ignored on the next visit. */ }
    const targetId = execution.preview.targetId;
    const createdFleet = { name: execution.request.name, namespace: execution.preview.fleetNamespace };
    const id = execution.id;
    const timer = window.setTimeout(() => {
      if (completedId.current === id) return;
      completedId.current = id;
      onCompleteRef.current(targetId, createdFleet);
    }, 900);
    return () => window.clearTimeout(timer);
  }, [execution?.id, execution?.phase, execution?.preview.targetId, recoveryKey]);

  const serviceNameError = validateServiceName(fields.modelName, site?.fleetNamespace) || serviceNameConflict;

  useEffect(() => {
    if (step !== 2 || execution || !canCreate || !actor.username || !data?.allowDeploy || !selectedApi || !targetModel || resolvingVersion) {
      previewActive.current = false;
      setPreviewing(false);
      return;
    }
    const delay = previewActive.current ? 500 : 0;
    previewActive.current = true;
    const request = ++previewRequest.current;
    const isCurrent = () => request === previewRequest.current;
    setPreview(undefined);
    setPreviewError("");
    const modelName = fields.modelName.trim();
    const invalid = rows.find(({ range }) => range.error);
    if (serviceNameError) {
      setPreviewing(false);
      return;
    }
    if (!rows.length || invalid) {
      setPreviewing(false);
      setPreviewError(invalid ? `${invalid.group.product} · ${invalid.range.error}` : "请为至少一个 GPU 资源组选择配方。");
      return;
    }
    setPreviewing(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const fleetName = modelName;
          if (!isCurrent()) return;
          if (!modelNameEdited.current) attemptedServiceNames.current.add(modelName);
          const prefillPath = normalizeModelPath(activePrefill?.localPath);
          const prefillModelLabelKey = activePrefill?.modelKey
            ? `${activePrefill.labelPrefix || DEFAULT_MODEL_LABEL_PREFIX}/${activePrefill.modelKey}`
            : undefined;
          const memberModelLabels: Record<string, string> = {};
          for (const row of rows) {
            const rawPath = drafts[row.group.id]?.planRequest?.localPath;
            const memberLocalPath = (typeof rawPath === "string" && rawPath.trim()) ? rawPath.trim() : fields.localPath.trim();
            const normalizedMemberPath = normalizeModelPath(memberLocalPath);
            if (prefillModelLabelKey && (!prefillPath || !normalizedMemberPath || normalizedMemberPath === prefillPath)) {
              memberModelLabels[row.group.id] = prefillModelLabelKey;
              continue;
            }
            const compatibleNodes = clusterNodes.length
              ? new Set(
                  clusterNodes
                    .filter((node) => node.Name && node.Ready && node.Schedulable && node.GPUs > 0 && node.GPUProduct === row.group.product)
                    .map((node) => node.Name!),
                )
              : undefined;
            const memberSelection = drafts[row.group.id]?.selection
              ? { ...drafts[row.group.id].selection, groupId: row.group.id }
              : row.selection;
            const autoLabel = resolveModelWeightLabel(downloadedModels, targetModel, {
              localPath: normalizedMemberPath || undefined,
              preferredNodes: compatibleNodes,
            });
            if (autoLabel && eligibleNodesSatisfyCapacity(autoLabel.nodes, clusterNodes, row.group, row.recipe, memberSelection)) {
              memberModelLabels[row.group.id] = `${autoLabel.labelPrefix}/${autoLabel.modelKey}`;
            }
          }
          const result = await previewCreation(selectedApi, data, {
            fleetName, modelName, localPath: fields.localPath.trim(),
            ...(Object.keys(memberModelLabels).length > 0 ? { memberModelLabels } : {}),
            catalog: targetModel.catalog, model: targetModel.name,
            members: rows.map(({ selection }) => selection),
          }, drafts);
          if (!isCurrent()) return;
          if (result.mode === "append") {
            setAppendName(result.appendTarget?.name);
            // Safe default: never silently convert an unedited new-service flow into appending to an existing Fleet.
            if (!modelNameEdited.current) {
              const servedNames = [...new Set(rows.map(({ recipe }) => recipe.servedName).filter(Boolean))];
              const servedName = servedNames.length === 1 ? servedNames[0] : undefined;
              const next = candidateServiceNames(servedName || targetModel.name, targetModel.name, [data.fleetNamespace])
                .find((name) => !attemptedServiceNames.current.has(name));
              if (next) {
                setServiceNameConflict("");
                setFields((value) => ({ ...value, modelName: next }));
                return;
              }
            }
          }
          setPreview(result);
        } catch (error) {
          if (!isCurrent()) return;
          if (isServiceNameConflictError(error)) {
            if (!modelNameEdited.current) {
              const servedNames = [...new Set(rows.map(({ recipe }) => recipe.servedName).filter(Boolean))];
              const servedName = servedNames.length === 1 ? servedNames[0] : undefined;
              const next = candidateServiceNames(servedName || targetModel.name, targetModel.name, [data.fleetNamespace])
                .find((name) => !attemptedServiceNames.current.has(name));
              if (next) {
                setServiceNameConflict("");
                setFields((value) => ({ ...value, modelName: next }));
                return;
              }
            }
            setServiceNameConflict(errorMessage(error));
          } else {
            setPreviewError(errorMessage(error));
          }
        } finally {
          if (isCurrent()) setPreviewing(false);
        }
      })();
    }, delay);
    return () => {
      clearTimeout(timer);
      ++previewRequest.current;
    };
  }, [step, execution, canCreate, actor.username, data, selectedApi, targetModel, resolvingVersion, rows, fields.modelName, fields.localPath, activePrefill?.localPath, activePrefill?.modelKey, activePrefill?.labelPrefix, downloadedModels, clusterNodes, previewReload, serviceNameError, drafts]);

  useEffect(() => {
    if (preview?.mode !== "append" || !targetModel || !selectedApi || !site) return;
    let current = true;
    setNewServiceName(undefined);
    void (async () => {
      for (const name of candidateServiceNames(targetModel.name, undefined, [site.fleetNamespace])) {
        if (name === preview.input.fleetName) continue;
        let result;
        try { result = await selectedApi.validateName(name); }
        catch (error) { if (isServiceNameConflictError(error)) continue; throw error; }
        if (!current) return;
        if (result.mode === "create" && !result.namespaceExists) { setNewServiceName(name); return; }
      }
    })().catch(() => { /* Manual service naming remains available when a candidate cannot be checked. */ });
    return () => { current = false; };
  }, [preview?.mode, preview?.input.fleetName, targetModel, selectedApi, site]);

  useEffect(() => {
    if (!appendName || !selectedApi || !site) { setAppendHardware(undefined); return; }
    let current = true;
    selectedApi.getFleet(site.fleetNamespace, appendName).then((fleet) => {
      if (!current || !fleet) return;
      const counts = new Map<string, number>();
      for (const member of fleet.spec.members) counts.set(member.hardware.model, (counts.get(member.hardware.model) ?? 0) + (member.hardware.replicas ?? 1));
      setAppendHardware([...counts].map(([model, count]) => `${model} × ${count} 实例`).join(" / "));
    }, () => { if (current) setAppendHardware(undefined); });
    return () => { current = false; };
  }, [appendName, selectedApi, site]);

  function goTo(next: Step) {
    setProblem("");
    if (next > 0) setTouched(true);
    setStep(next);
  }

  function clearNodeBinding() {
    setActivePrefill((current) => {
      if (!current) return undefined;
      const { node: _node, modelKey: _modelKey, labelPrefix: _labelPrefix, ...rest } = current;
      return Object.keys(rest).length ? rest : undefined;
    });
    setDrafts({});
    setDraftValidity({});
    setPrefillRevision((revision) => revision + 1);
    setPreview(undefined);
    setProblem("");
  }

  function clearAllPrefill() {
    setActivePrefill(undefined);
    setPrefillNotice("");
    setDrafts({});
    setDraftValidity({});
    setFields((current) => ({ ...current, localPath: "" }));
    setPrefillRevision((revision) => revision + 1);
    setPreview(undefined);
    setProblem("");
  }

  function chooseModel(model: WizardModel, userInitiated = true) {
    if (selected?.id === model.id) return;
    if (userInitiated) setTouched(true);
    const keepPrefill = !userInitiated && (!activePrefill?.model || activePrefill.model === model.name);
    const nextPrefill = keepPrefill ? activePrefill : undefined;
    if (!keepPrefill && activePrefill) {
      setActivePrefill(undefined);
      setPrefillRevision((revision) => revision + 1);
      if (userInitiated) setPrefillNotice("");
    }
    modelNameEdited.current = false;
    attemptedServiceNames.current.clear();
    setServiceNameConflict("");
    versionRequests.current.clear();
    initializedResources.current = undefined;
    setSelected(model);
    setWeightDefaults(undefined);
    setGroups({});
    setDrafts({});
    setDraftValidity({});
    setFocusedGroup(undefined);
    setAppendName(undefined);
    setFields({ modelName: defaultServiceName(model.name, site ? [site.fleetNamespace] : undefined), localPath: nextPrefill?.localPath ?? "" });
    setPreview(undefined);
    setProblem("");
  }

  function editGroup(groupId: string, value?: GroupDraft) {
    const previousRecipeId = groups[groupId]?.recipe.id ?? drafts[groupId]?.selection.recipeId;
    if (!value || (previousRecipeId && previousRecipeId !== value.recipe.id)) {
      setDrafts((current) => { const next = { ...current }; delete next[groupId]; return next; });
      setDraftValidity((current) => { const next = { ...current }; delete next[groupId]; return next; });
    }
    setTouched(true);
    versionRequests.current.delete(groupId);
    setGroups((current) => {
      const next = { ...current };
      if (value) next[groupId] = value;
      else delete next[groupId];
      return next;
    });
    setPreview(undefined);
    setProblem("");
  }

  function selectVersion(group: GpuGroup, choice: GroupDraft, version: string) {
    if (!selectedApi || !targetModel || version === choice.recipe.version) return;
    const previous = groups[group.id];
    editGroup(group.id, { ...choice, resolvingVersion: true });
    const request = Symbol();
    versionRequests.current.set(group.id, request);
    selectedApi.recipeVersion(targetModel.catalog, targetModel.name, choice.recipe.id, version).then((recipe) => {
      if (versionRequests.current.get(group.id) !== request) return;
      const capacityError = recipeCapacityError(recipe, group);
      if (capacityError || !matchingRecipes({ ...targetModel, variants: [recipe] }, group).length) {
        editGroup(group.id, previous);
        setProblem(`${group.product} · ${capacityError ?? "该配方版本与当前 GPU 资源组不兼容。"}`);
        return;
      }
      const changedUnits = recipeUnitCards(recipe) !== recipeUnitCards(choice.recipe) || isPdRecipe(recipe) !== isPdRecipe(choice.recipe);
      editGroup(group.id, changedUnits ? { ...recipeDefaults(recipe), manualVersion: choice.manualVersion } : { ...choice, recipe, resolvingVersion: false });
    }, (error: unknown) => {
      if (versionRequests.current.get(group.id) !== request) return;
      editGroup(group.id, previous);
      setProblem(`${group.product} · 配方 ${version} 无法读取。${errorMessage(error)}`);
    });
  }

  function setField(field: keyof typeof fields, value: string) {
    if (fields[field] === value) return;
    setTouched(true);
    ++previewRequest.current;
    if (field === "modelName") {
      modelNameEdited.current = true;
      attemptedServiceNames.current.clear();
      setServiceNameConflict("");
    }
    setFields((previous) => ({ ...previous, [field]: value }));
    setProblem("");
    setPreview(undefined);
  }

  async function run(requested: Execution, approveRecovery = false) {
    if (inFlight.current || !canRun || !executionApi) return;
    inFlight.current = true;
    const controller = new AbortController();
    operation.current = controller;
    setWorking(true);
    setPersistenceError("");
    let persisted: Execution | undefined;
    const record = (next: Execution) => {
      controller.signal.throwIfAborted();
      try {
        saveExecution(recoveryKey, next);
      } catch (error) {
        controller.abort();
        if (mounted.current) setPersistenceError(`创建进度保存失败，后续请求已暂停。${errorMessage(error)}`);
        throw error;
      }
      persisted = next;
      setExecution(next);
    };
    const proceed = async () => {
      controller.signal.throwIfAborted();
      const stored = executionRecord(recoveryKey);
      let current = stored?.id === requested.id ? stored : requested;
      if (current.phase === "complete") { setExecution(current); return; }
      const confirmed = approveRecovery && current.recovery && requested.recovery
        && current.recovery.action === requested.recovery.action
        && current.recovery.member.id === requested.recovery.member.id
        && current.recovery.member.planHash === requested.recovery.member.planHash
        && current.recovery.member.diff.revision === requested.recovery.member.diff.revision
        && current.recovery.member.diff.output === requested.recovery.member.diff.output;
      const latestContext = await executionApi.loadRecoveryContext(controller.signal);
      controller.signal.throwIfAborted();
      const defaultTargetId = current.preview.targetId === undefined ? undefined
        : (await executionApi.loadTargets(controller.signal)).defaultTarget;
      controller.signal.throwIfAborted();
      current = bindSingleBackend(current, actor, latestContext, defaultTargetId);
      const mismatch = executionContextError(current, actor, latestContext);
      if (mismatch) throw new Error(mismatch);
      if (!latestContext.allowDeploy) throw new Error("当前站点已禁用部署。");
      record(current);
      const result = await executeCreation(executionApi, current, record, controller.signal, !!confirmed);
      if (!controller.signal.aborted && result !== persisted) record(result);
    };
    try {
      if (navigator.locks) {
        await navigator.locks.request(recoveryKey, { ifAvailable: true }, (lock) => {
          if (!lock) throw new Error("另一个页面正在处理创建操作，待该页面结束后继续。");
          return proceed();
        });
      } else await proceed();
    } catch (error) {
      if (mounted.current && !controller.signal.aborted) {
        setPersistenceError(errorMessage(error));
      }
    } finally {
      operation.current = null;
      if (mounted.current) setWorking(false);
      inFlight.current = false;
    }
  }

  async function executeAbortAndCleanup() {
    if (inFlight.current || !execution || !executionApi?.cleanupFailedCreation) return;
    setConfirmDialog(null);
    inFlight.current = true;
    setWorking(true);
    setCleaning(true);
    setPersistenceError("");
    const performCleanup = async () => {
      const stored = executionRecord(recoveryKey);
      if (stored && stored.id !== execution.id) {
        throw new Error("本地创建记录已被其他操作更新，请重新打开向导。");
      }
      const current = stored ?? execution;
      const opId = current.request.operationId;
      if (!opId) {
        throw new Error("当前创建记录缺少 operationId，无法自动校验命名空间归属。");
      }
      const result = await executionApi.cleanupFailedCreation!(
        current.request.name,
        opId,
        current.request.members,
      );
      if (result.namespaceStatus === "blocked") {
        const failedMembers = result.members.filter((m) => m.status === "error" && m.error);
        const detail = failedMembers.map((m) => `${m.release}: ${m.error}`).join("；");
        throw new Error(detail ? `部分推理服务未能卸载：${detail}` : result.message || "清理受阻，请稍后重试。");
      }
      localStorage.removeItem(recoveryKey);
      onRestart();
    };
    try {
      if (navigator.locks) {
        await navigator.locks.request(recoveryKey, { ifAvailable: true }, (lock) => {
          if (!lock) throw new Error("另一个页面正在处理创建操作，待该页面结束后再清理。");
          return performCleanup();
        });
      } else await performCleanup();
    } catch (error) {
      if (mounted.current) setPersistenceError(errorMessage(error));
    } finally {
      if (mounted.current) {
        setCleaning(false);
        setWorking(false);
      }
      inFlight.current = false;
    }
  }

  function abortAndCleanup() {
    if (inFlight.current || !execution || !executionApi?.cleanupFailedCreation) return;
    const targetName = execution.request.name;
    setConfirmDialog({
      title: "确认放弃并清理",
      description: `将卸载本次创建在命名空间 ${targetName} 中已安装的推理服务并回收该专用命名空间。确认放弃并清理？`,
      confirmLabel: "确认清理",
      cancelLabel: "取消",
      tone: "destructive",
      onConfirm: () => executeAbortAndCleanup(),
    });
  }

  async function executeRestart() {
    if (inFlight.current || !execution) return;
    setConfirmDialog(null);
    inFlight.current = true;
    setWorking(true);
    setPersistenceError("");
    const clear = () => {
      const stored = executionRecord(recoveryKey);
      if (stored && stored.id !== execution.id) {
        throw new Error("本地创建记录已被其他操作更新，请重新打开向导。");
      }
      localStorage.removeItem(recoveryKey);
      onRestart();
    };
    try {
      if (navigator.locks) {
        await navigator.locks.request(recoveryKey, { ifAvailable: true }, (lock) => {
          if (!lock) throw new Error("另一个页面正在处理创建操作，待该页面结束后再重新开始。");
          clear();
        });
      } else clear();
    } catch (error) {
      if (mounted.current) setPersistenceError(errorMessage(error));
    } finally {
      if (mounted.current) setWorking(false);
      inFlight.current = false;
    }
  }

  function restart() {
    if (inFlight.current || !execution) return;
    let current = execution;
    try {
      const stored = executionRecord(recoveryKey);
      if (stored && stored.id !== execution.id) {
        setPersistenceError("本地创建记录已被其他操作更新，请重新打开向导。");
        return;
      }
      if (stored) current = stored;
    } catch (error) {
      setPersistenceError(errorMessage(error));
      return;
    }
    const warning = namespaceRestartWarning(current);
    if (warning) {
      setConfirmDialog({
        title: "确认重新开始",
        description: warning,
        confirmLabel: "确认重新开始",
        cancelLabel: "取消",
        tone: "destructive",
        onConfirm: () => executeRestart(),
      });
      return;
    }
    void executeRestart();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || !canCreate || resolvingVersion) return;
    if (step === 0) {
      if (selected && rows.length && !rows.some(({range}) => range.error)) goTo(1);
      return;
    }
    if (!data?.allowDeploy || !selectedApi || !targetModel) return;
    if (!rows.length) { setProblem("请为至少一个 GPU 资源组选择配方。"); return; }
    const invalid = (step === 2 ? committedRows : rows).find(({ range }) => range.error);
    if (invalid) { setProblem(`${invalid.group.product} · ${invalid.range.error}`); return; }
    if (step === 1) {
      if (rows.some(({ group }) => draftValidity[group.id] !== true)) { setProblem("请完成各成员的参数配置并处理校验提示。"); return; }
      attemptedServiceNames.current.clear();
      const servedNames = [...new Set(rows.map(({ recipe }) => recipe.servedName).filter(Boolean))];
      if (!modelNameEdited.current && servedNames.length === 1 && servedNames[0]) {
        setServiceNameConflict("");
        const modelName = defaultServiceName(servedNames[0], site ? [site.fleetNamespace] : undefined);
        setFields((value) => ({ ...value, modelName }));
      }
      goTo(2);
      return;
    }
    if (preview && !previewing) await run(startExecution(preview, actor));
  }

  const catalogMessage = catalogError && catalogError.catalog === catalog ? catalogError.message : "";
  const loadingModels = step === 0 && !models && !catalogMessage;
  const loadingInventory = step === 0 && !inventory && !inventoryError;
  const loadingStep = loadingModels || loadingInventory;
  const fillStep = !execution && step < 2;
  const selectedMinCards = rows.reduce((total, { selection }) => total + selection.minCards, 0);
  const selectedMaxCards = rows.reduce((total, { selection }) => total + selection.maxCards, 0);
  const backTarget = execution?.preview.targetId ?? site?.targetId;

  function leave() {
    if (working) return;
    if (touched && execution?.phase !== "complete") {
      setConfirmDialog({
        title: "确认离开创建向导",
        description: "离开后将放弃尚未提交的模型服务配置，确认返回吗？",
        confirmLabel: "放弃并返回",
        cancelLabel: "继续编辑",
        tone: "destructive",
        onConfirm: () => {
          setConfirmDialog(null);
          onBack(backTarget);
        },
      });
      return;
    }
    onBack(backTarget);
  }

  return <div role="dialog" aria-modal="true" aria-labelledby="fleet-create-title" className="fleet-wizard-sheet">
      <header className="fleet-wizard-header">
        <div className="fleet-wizard-header-title">
          <Button type="button" variant="ghost" size="sm" disabled={working} onClick={leave}><ChevronLeft className="fleet:size-4" />返回模型服务</Button>
          <span className="fleet-wizard-header-divider" />
          <h1 id="fleet-create-title" className="fleet:truncate fleet:text-sm fleet:font-semibold">创建模型服务</h1>
        </div>
        <div className="fleet-wizard-header-actions">
          {site?.clusterName && <Badge variant="outline">集群：{site.clusterName}</Badge>}
        </div>
      </header>
      {!canCreate ? <div className="fleet-wizard-body"><ErrorNotice>当前账号没有创建模型服务的权限。</ErrorNotice></div>
        : !actor.username ? <div className="fleet-wizard-body"><ErrorNotice>未能确认登录账号，请重新登录 Console。</ErrorNotice></div>
        : saved.error ? <div className="fleet-wizard-body"><ErrorNotice>{saved.error}</ErrorNotice></div>
        : execution ? <div className="fleet-wizard-body">
          {(loadError || contextError || context && !context.allowDeploy) && <div className="fleet:mx-auto fleet:w-full fleet:max-w-5xl fleet:pb-4"><ErrorNotice onRetry={loadError ? () => setReload((value) => value + 1) : undefined}>{loadError || contextError || "当前站点已禁用部署。"}</ErrorNotice></div>}
          <ExecutionProgress execution={execution} running={working && !cleaning} cleaning={cleaning} reading={reading} canRun={canRun} persistenceError={persistenceError} onBack={() => onBack(execution.preview.targetId)} onCompleteNow={() => { if (completedId.current !== execution.id) { completedId.current = execution.id; onComplete(execution.preview.targetId, { name: execution.request.name, namespace: execution.preview.fleetNamespace }); } }} onRetry={() => void run(execution, !!execution.recovery)} onRestart={() => void restart()} onAbortAndCleanup={execution.mode !== "append" && execution.request.managedNamespaceUID && executionApi?.cleanupFailedCreation ? () => void abortAndCleanup() : undefined} />
        </div>
        : reading ? <div className="fleet-wizard-body" data-fill="true"><Spinner size="lg" className="fleet:size-12 fleet:shrink-0" wrapperClassName="fleet:min-h-0 fleet:flex-1 fleet:gap-4 fleet:p-5 fleet:text-center" text="正在读取站点配置…" /></div>
        : loadError || !site?.allowDeploy ? <div className="fleet-wizard-body"><ErrorNotice onRetry={() => setReload((value) => value + 1)}>
          {loadError || "当前站点未开放推理部署。"}
        </ErrorNotice></div>
        : <form className="fleet-creation-form fleet:flex fleet:min-h-0 fleet:w-full fleet:flex-1 fleet:flex-col" noValidate onSubmit={(event) => void submit(event)}>
          <Stepper step={step} model={targetModel} rows={step === 2 ? committedRows : rows} onChange={(next) => { if (!working) goTo(next); }} />
          <div className="fleet-wizard-body" data-fill={fillStep || undefined}>
            <section className={`fleet:mx-auto fleet:w-full fleet:max-w-[1440px] fleet:min-w-0 ${fillStep ? "fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col fleet:gap-4" : "fleet:space-y-4"}`}>
              <h2 ref={heading} tabIndex={-1} className="fleet:sr-only">{steps[step]}</h2>
              <fieldset disabled={working} className={`fleet:min-w-0 ${fillStep || loadingStep ? "fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col" : "fleet:space-y-4"}`}>
                {prefillNotice && <Alert variant="warning"><AlertDescription>{prefillNotice}</AlertDescription></Alert>}
                {step < 2 && (activePrefill?.node || activePrefill?.localPath || activePrefill?.modelKey) && (
                  <Alert variant={activePrefill?.node ? "warning" : "default"}>
                    <AlertDescription className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
                      <span className="fleet:min-w-0 fleet:text-xs">
                        已关联本地模型预填：
                        {activePrefill.localPath && <>路径 <code className="fleet:mx-1 fleet:font-mono">{activePrefill.localPath}</code></>}
                        {activePrefill.modelKey && <>· 调度标签 <code className="fleet:mx-1 fleet:font-mono">{`${activePrefill.labelPrefix || "model.modelsphere.dev"}/${activePrefill.modelKey}=ready`}</code></>}
                        {activePrefill.node && <>· 指定节点 <code className="fleet:mx-1 fleet:font-mono">{activePrefill.node}</code></>}
                      </span>
                      <span className="fleet:flex fleet:shrink-0 fleet:items-center fleet:gap-1.5">
                        {activePrefill.node && (
                          <Button type="button" variant="outline" size="sm" className="fleet:h-7 fleet:text-xs" onClick={clearNodeBinding}>
                            解除节点绑定，改为自动调度
                          </Button>
                        )}
                        <Button type="button" variant="ghost" size="sm" className="fleet:h-7 fleet:text-xs" onClick={clearAllPrefill}>
                          清除预填
                        </Button>
                      </span>
                    </AlertDescription>
                  </Alert>
                )}
                {step === 0 && <div className="fleet-selection-columns">
                  <ModelPicker catalogs={site.catalogs} catalog={catalog} models={models} inventory={inventory} downloadedModels={downloadedModels} error={catalogMessage} selected={resolvedSelected}
                    onCatalogChange={(name) => { setCatalog(name); setCatalogError(undefined); }}
                    onRetry={() => { setCatalogError(undefined); setCatalogReload((value) => value + 1); }}
                    onSelect={(model) => chooseModel(model, true)} navigationRef={modelPicker} />
                  <HardwareRecipes inventory={inventory} error={inventoryError} model={targetModel} groups={groups} rows={rows} focused={focusedGroup} onFocus={setFocusedGroup} onChange={editGroup}
                    onRetry={() => { setInventoryError(""); setInventoryReload((value) => value + 1); }}/>
                </div>}
                {step === 1 && data && targetModel && selectedApi && <MemberParameters api={selectedApi} model={targetModel} rows={rows} groups={groups} drafts={drafts} focused={focusedGroup} onFocus={setFocusedGroup} serviceModelName={fields.modelName} prefill={activePrefill} prefillRevision={prefillRevision}
                  downloadedModels={downloadedModels}
                  clusterNodes={clusterNodes}
                  onDraft={(groupId, draft) => { setDrafts((current) => ({ ...current, [groupId]: draft })); setTouched(true); }}
                  onValidity={(groupId, valid) => setDraftValidity((current) => current[groupId] === valid ? current : { ...current, [groupId]: valid })}
                  onSelection={(groupId, selection) => {
                    const current = groups[groupId];
                    const group = data.gpuGroups.find((item) => item.id === groupId);
                    if (!current || !group) return;
                    const next = { ...current, minCards: selection.minCards, maxCards: selection.maxCards, autoscale: selection.minCards !== selection.maxCards };
                    if (selection.recipeVersion && selection.recipeVersion !== current.recipe.version && !current.resolvingVersion) selectVersion(group, next, selection.recipeVersion);
                    else if (current.minCards !== selection.minCards || current.maxCards !== selection.maxCards) editGroup(groupId,next);
                  }}/ >}
                {step === 2 && (
                  <DeploymentReview model={targetModel} site={site} rows={committedRows} fields={fields} onFieldChange={setField}
                    defaultPaths={reviewWeightPaths}
                    preview={preview} previewReady={!!preview} previewLoading={previewing} previewError={previewError} serviceNameError={serviceNameError}
                    onEditModel={() => goTo(0)} onEditParameters={() => goTo(1)} appendName={appendName} appendHardware={appendHardware} onChooseName={(name) => setField("modelName", name)}
                    newServiceName={newServiceName}>
                    {serviceNameError ? <SectionCard title="推理服务清单预览"><p className="fleet:text-sm fleet:text-muted-foreground">请先修正服务名称后自动生成预览</p></SectionCard> : <DeploymentPreview preview={preview} rows={committedRows} model={targetModel} loading={previewing} error={previewError}
                      changedCounts={Object.fromEntries(Object.entries(drafts).map(([id, draft]) => [id, draft.changedCount ?? 0]))} onRetry={() => setPreviewReload((value) => value + 1)} onEditResources={() => goTo(1)} />}
                  </DeploymentReview>
                )}
              </fieldset>
              {(problem || persistenceError) && <ErrorNotice>{problem || persistenceError}</ErrorNotice>}
            </section>
          </div>
          <footer className="fleet-wizard-footer">
            <div className="fleet:flex fleet:min-w-0 fleet:flex-1 fleet:items-center fleet:gap-3">
              <Button type="button" variant="outline" disabled={working} onClick={leave}>取消</Button>
              {step === 0 && (
                <div className="fleet:flex fleet:min-w-0 fleet:items-center fleet:gap-1 fleet:text-xs fleet:text-muted-foreground">
                  <span aria-live="polite" className="fleet:truncate" title={resolvedSelected?.label}>
                    已选模型：<strong className="fleet:font-medium fleet:text-foreground">{resolvedSelected?.label ?? "未选择"}</strong> · 已选 {rows.length} 种显卡（共 {countRange(selectedMinCards, selectedMaxCards)} 卡）
                  </span>
                  <Button type="button" variant="ghost" size="icon-sm" title="定位已选模型" aria-label="定位已选模型" disabled={!resolvedSelected || working}
                    onClick={() => modelPicker.current?.locateSelected()}><Pin aria-hidden className="fleet:size-3.5" /></Button>
                </div>
              )}
              {step === 1 && (
                <p role="status" className="fleet:min-w-0 fleet:truncate fleet:text-xs fleet:text-muted-foreground">
                  {!rows.length ? "请选择至少一个可用 GPU 资源组"
                    : rows.some(({ group }) => draftValidity[group.id] !== true) ? "请完成各成员参数配置并处理上方校验提示后再继续"
                    : <>已选 <strong className="fleet:font-medium fleet:text-foreground fleet:tabular-nums">{rows.length}</strong> 种显卡 · 共 <strong className="fleet:font-medium fleet:text-foreground fleet:tabular-nums">{countRange(selectedMinCards, selectedMaxCards)}</strong> 卡</>}
                </p>
              )}
              {step === 2 && (
                <p role="status" className="fleet:min-w-0 fleet:truncate fleet:text-xs fleet:text-muted-foreground">
                  {serviceNameError ? "请先修正服务名称后自动生成预览。" : preview ? preview.mode === "append" ? `确认后将向已有服务 ${preview.input.fleetName} 追加 ${preview.members.length} 个推理服务` : `确认后将新建模型服务 ${preview.input.fleetName}（含 ${preview.members.length} 个推理服务）` : previewError ? "请处理预览中的问题后继续。" : "预览就绪后即可确认创建。"}
                </p>
              )}
            </div>
            <div className="fleet-wizard-footer-group">
              {step > 0 && (
                <Button type="button" variant="outline" disabled={working} onClick={() => goTo((step - 1) as Step)}>
                  <ChevronLeft aria-hidden className="fleet:size-4" />
                  上一步
                </Button>
              )}
              <Button type="submit" disabled={working || resolvingVersion || (step === 0 && (!selected || !rows.length || rows.some(({range}) => range.error))) || (step === 1 && (!rows.length || rows.some(({ range }) => range.error) || rows.some(({ group }) => draftValidity[group.id] !== true))) || (step === 2 && (!!serviceNameError || previewing || !preview))}>
                {working ? <><Spinner className="fleet:size-4" />{preview?.mode === "append" ? "正在添加资源…" : "正在处理…"}</> : step < 2 ? <>{step === 0 ? "下一步：配置参数" : "下一步：检查并创建"}<ChevronRight aria-hidden className="fleet:size-4" /></> : preview?.mode === "append" ? "确认合入模型服务" : "创建模型服务"}
              </Button>
            </div>
          </footer>
        </form>}
      <ConfirmDialog
        open={Boolean(confirmDialog)}
        onOpenChange={(open) => {
          if (!open && !working) setConfirmDialog(null);
        }}
        tone={confirmDialog?.tone ?? "default"}
        title={confirmDialog?.title ?? ""}
        description={confirmDialog?.description}
        confirmLabel={confirmDialog?.confirmLabel ?? "确认"}
        cancelLabel={confirmDialog?.cancelLabel ?? "取消"}
        loading={working}
        onConfirm={() => {
          if (confirmDialog) void confirmDialog.onConfirm();
        }}
      />
  </div>;
}
