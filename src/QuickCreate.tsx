import { TuningBadge } from "./TuningBadge";
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react";
import {
  Alert, AlertDescription, Badge, Button, CodeBlock, Empty, EmptyHeader, EmptyTitle,
  FilterSelect, FormSection, InputGroup,
  InputGroupAddon, InputGroupInput, Label, PanelTabs, PropertyList, SectionCard, Select, SelectContent, SelectItem, SelectTrigger,
  Sheet, SheetBody, SheetCancelButton, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger, Switch, Spinner, Tabs, TabsContent, Tooltip, TooltipContent, TooltipTrigger,
} from "@modelsphere/ui";
import { ArrowUpToLine, Box, Check, GitCompare, CircleHelp, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ExternalLink, Eye, Maximize2, Minimize2, Pencil, Pin, RefreshCw, Save, Search } from "lucide-react";
import { stringify as stringifyYAML } from "yaml";
import { formatApiError, planValues, planWeightPath, type FleetApi } from "./api";
import { bindSingleBackend } from "./singleBackend";
import { saveDeploymentYaml } from "./deploymentYaml";
import { recipeVersions } from "./recipeVersions";
import { YamlEditor } from "./YamlEditor";
import { countRange, DeploymentReview, modelTagLabels, ReviewProperties, ReviewRecipeBadges, type SelectionRow } from "./DeploymentReview";
import {
  defaultAvailableRecipe, defaultServiceName, validateServiceName, executeCreation, isPdRecipe, matchingRecipes, namespaceRestartWarning, previewCreation, recipeCapacityError, recipeInfo, recipeLabel, recipeResourceLabel, recipeUnitCards, resourceRange, sortedGpuGroups, startExecution,
  type Execution, type GpuGroup, type MemberPreview,
  type OperationActor, type PdSpec, type Preview, type Recipe, type WizardData, type WizardModel, type WizardSiteData,
} from "./creation";

type Step = 0 | 1 | 2;
type GroupDraft = { recipe: Recipe; minCards: number; maxCards: number; autoscale?: boolean; manualVersion?: boolean; resolvingVersion?: boolean };
type SiteContext = Pick<WizardData, "targetId" | "clusterName" | "fleetNamespace" | "allowDeploy">;
const steps = ["选择模型", "选择部署配方", "检查并创建"] as const;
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

function ResourceStepSummary({ rows }: { rows: SelectionRow[] }) {
  const first = rows[0];
  if (!first) return null;
  const { group, recipe, selection, range } = first;
  const nodes = countRange(range.minReplicas * recipe.nodes, range.maxReplicas * recipe.nodes);
  const cards = countRange(selection.minCards, selection.maxCards);
  const moreProducts = [...new Set(rows.slice(1).map(({ group }) => group.product))].filter((product) => product !== group.product);
  return <span className="fleet:inline-flex fleet:items-center fleet:gap-1 fleet:font-normal">
    <Badge variant="outline" className={`${stepSummaryTagClassName} fleet:h-5 fleet:max-w-[210px] fleet:gap-1 fleet:px-1.5 fleet:text-[11px]`} title={`节点 × ${nodes} · ${group.product} × ${cards}`}>
      <span className="fleet:min-w-0 fleet:truncate">{group.product}</span>
      <span className="fleet:shrink-0 fleet:whitespace-nowrap">× <strong className="fleet:font-semibold fleet:tabular-nums">{cards}</strong></span>
    </Badge>
    {moreProducts.length > 0 && <Badge variant="outline" className={`fleet-resource-overflow ${stepSummaryTagClassName} fleet:h-5 fleet:px-1.5 fleet:text-[11px]`} title={`${moreProducts.join("、")}；在「推理实例预览」查看`} aria-label={`另有 ${moreProducts.length} 种卡型号：${moreProducts.join("、")}`}>+<strong className="fleet:font-semibold fleet:tabular-nums">{moreProducts.length}</strong></Badge>}
  </span>;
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
            {complete && index === 0 && model && <Badge variant="outline" className={`${stepSummaryTagClassName} fleet:h-5 fleet:max-w-[140px] fleet:px-1.5 fleet:text-[11px]`} title={model.label}><span className="fleet:truncate">{model.label}</span></Badge>}
            {complete && index === 1 && <ResourceStepSummary rows={rows} />}
          </button>
        </li>;
      })}
    </ol>
  </nav>;
}

type ModelPickerNavigation = { locateSelected: () => void };
const stepLoadingClassName = "fleet:min-h-24 fleet:flex-1 fleet:p-4 fleet:text-center";

function ModelPicker({ catalogs, catalog, models, error, selected, onCatalogChange, onRetry, onSelect, navigationRef }: {
  catalogs: WizardSiteData["catalogs"];
  catalog: string | undefined;
  models?: WizardModel[];
  error: string;
  selected?: WizardModel;
  onCatalogChange: (catalog: string) => void;
  onRetry: () => void;
  onSelect: (model: WizardModel) => void;
  navigationRef: Ref<ModelPickerNavigation>;
}) {
  const [search, setSearch] = useState("");
  const [tag, setTag] = useState("");
  const [locateRequest, setLocateRequest] = useState(0);
  const [scrolled, setScrolled] = useState(false);
  const selectedCard = useRef<HTMLButtonElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const tags = useMemo(() => [...new Set(models?.flatMap((model) => model.tags))].sort(), [models]);
  const visible = useMemo(() => {
    const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (models ?? []).filter((model) => (!tag || model.tags.includes(tag))
      && terms.every((term) => [model.label, model.name, model.catalog, model.source?.hf ?? "", ...model.tags].some((value) => value.toLowerCase().includes(term))))
      .sort((a, b) => Number(b.variants.length > 0) - Number(a.variants.length > 0));
  }, [models, search, tag]);

  useImperativeHandle(navigationRef, () => ({
    locateSelected() {
      if (!selected) return;
      setSearch("");
      setTag("");
      if (catalogs.some(({ name }) => name === selected.catalog) && selected.catalog !== catalog) onCatalogChange(selected.catalog);
      setLocateRequest((request) => request + 1);
    },
  }), [catalog, catalogs, onCatalogChange, selected]);

  useEffect(() => {
    if (locateRequest) selectedCard.current?.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
  }, [locateRequest]);

  return <div className="fleet-wizard-step0-grid">
    <div className="fleet-wizard-col">
      <SectionCard
        title="选择模型"
        className="fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col"
        contentClassName="fleet:relative fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col fleet:gap-3"
        actions={
          <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-2">
            <FilterSelect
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
            />
            {tags.length > 0 && <FilterSelect title="标签" options={tags.map((name) => ({ value: name, label: modelTagLabels[name] ?? name }))} value={tag} onValueChange={setTag} searchable={tags.length > 8} />}
            {models && <Badge variant="outline">{visible.length === models.length ? `${models.length} 个模型` : `${visible.length} / ${models.length}`}</Badge>}
          </div>
        }
      >
        <div className="fleet:shrink-0">
          <InputGroup>
            <InputGroupAddon><Search aria-hidden className="fleet:size-4" /></InputGroupAddon>
            <InputGroupInput type="search" aria-label="搜索模型" placeholder="搜索模型名称、来源、目录或标签…" value={search} onChange={(event) => setSearch(event.target.value)} />
          </InputGroup>
        </div>
        {error ? <ErrorNotice onRetry={onRetry}>{error}</ErrorNotice>
          : !models ? <Spinner text="正在读取模型目录…" wrapperClassName={stepLoadingClassName} />
          : !visible.length ? <Empty><EmptyHeader><EmptyTitle>{models.length ? "没有匹配的模型" : "当前目录没有模型"}</EmptyTitle></EmptyHeader></Empty>
          : <>
            <div
              ref={gridRef}
              onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 120)}
              className="fleet:grid fleet:min-h-0 fleet:flex-1 fleet:content-start fleet:gap-2.5 fleet:overflow-y-auto fleet:pr-1 fleet:sm:grid-cols-2"
            >
              {visible.map((model) => {
                const isSelected = selected?.id === model.id;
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

    <div className="fleet-wizard-col">
      <SectionCard
        title="模型详情"
        className="fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col"
        contentClassName="fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col fleet:overflow-y-auto"
      >
        {!selected ? (
          <div className="fleet:flex fleet:flex-1 fleet:flex-col fleet:items-center fleet:justify-center fleet:gap-2 fleet:py-10 fleet:text-center">
            <span className="fleet:flex fleet:size-10 fleet:items-center fleet:justify-center fleet:rounded-full fleet:bg-muted fleet:text-muted-foreground"><Box aria-hidden className="fleet:size-5" /></span>
            <p className="fleet:text-xs fleet:text-muted-foreground">从左侧选择一个模型查看详情与适用配方</p>
          </div>
        ) : (
          <div className="fleet:flex fleet:flex-col fleet:gap-4">
            <div className="fleet:flex fleet:flex-col fleet:gap-2 fleet:rounded-lg fleet:border fleet:border-border fleet:bg-muted/30 fleet:p-3.5">
              <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-1.5">
                {selected.catalog && <Badge variant="outline">{selected.catalog}</Badge>}
                <Badge variant="info">{selected.variants.length} 个配方</Badge>
                {[...new Set(selected.tags)].map((item) => (
                  <Badge key={item} variant="secondary" className="fleet:font-normal">{modelTagLabels[item] ?? item}</Badge>
                ))}
              </div>
              <div className="fleet:break-words fleet:text-base fleet:font-semibold">{selected.label}</div>
              {selected.description && <p className="fleet:text-xs fleet:leading-relaxed fleet:text-muted-foreground">{selected.description}</p>}
              {selected.source?.hf && (
                <a
                  href={`https://huggingface.co/${selected.source.hf.split("/").map(encodeURIComponent).join("/")}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="fleet:inline-flex fleet:min-w-0 fleet:items-center fleet:gap-1 fleet:break-all fleet:font-mono fleet:text-xs fleet:text-primary fleet:underline-offset-4 fleet:hover:underline"
                >
                  <span className="fleet:truncate">{selected.source.hf}</span>
                  <ExternalLink aria-hidden className="fleet:size-3 fleet:shrink-0" />
                </a>
              )}
            </div>

            <div className="fleet:flex fleet:flex-col fleet:gap-2.5 fleet:border-t fleet:border-border fleet:pt-3.5">
              <div className="fleet:flex fleet:items-center fleet:justify-between fleet:gap-2">
                <h4 className="fleet:text-xs fleet:font-medium fleet:text-muted-foreground">可用部署配方</h4>
                <span className="fleet:text-xs fleet:text-muted-foreground">下一步按显卡匹配</span>
              </div>
              {selected.variants.length === 0 ? (
                <p className="fleet:text-xs fleet:text-muted-foreground">当前模型暂无可用部署配方。</p>
              ) : (
                <ul className="fleet:flex fleet:flex-col fleet:gap-2">
                  {selected.variants.slice(0, 8).map((recipe) => (
                    <li key={recipe.id} className="fleet:flex fleet:flex-col fleet:gap-1 fleet:rounded-lg fleet:border fleet:border-border fleet:bg-card fleet:p-3 fleet:text-xs">
                      <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-1.5">
                        <span className="fleet:font-medium fleet:text-foreground">
                          {recipe.engine || "引擎未标注"} · {recipeResourceLabel(recipe)}
                        </span>
                        <ReviewRecipeBadges model={selected} recipe={recipe} />
                      </div>
                      <span className="fleet:break-all fleet:font-mono fleet:text-[11px] fleet:text-muted-foreground">{recipe.id}</span>
                      {recipe.gpuProducts.length > 0 && (
                        <span className="fleet:text-[11px] fleet:text-muted-foreground">适用显卡：{recipe.gpuProducts.join(" / ")}</span>
                      )}
                    </li>
                  ))}
                  {selected.variants.length > 8 && (
                    <li className="fleet:text-center fleet:text-xs fleet:text-muted-foreground">还有 {selected.variants.length - 8} 个配方可在下一步查看</li>
                  )}
                </ul>
              )}
            </div>
          </div>
        )}
      </SectionCard>
    </div>
  </div>;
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

function RecipeBadges({ model, recipe }: { model: WizardModel; recipe: Recipe }) {
  const { isDefault, optimized, baseline, uplift } = recipeInfo(model, recipe);
  return <span className="fleet:inline-flex fleet:flex-wrap fleet:gap-1">
    {optimized && <TuningBadge uplift={uplift} />}
    {isDefault && <Badge variant="outline">默认配方</Badge>}
    {baseline && <Badge variant="outline">基线配方</Badge>}
  </span>;
}

function RecipeSummary({ model, recipe, showName = true, capacityError }: {
  model: WizardModel; recipe: Recipe; showName?: boolean; capacityError?: string;
}) {
  return <span className="fleet:flex fleet:min-w-0 fleet:flex-1 fleet:flex-col fleet:gap-1 fleet:text-left">
    <span className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-x-2 fleet:gap-y-1 fleet:text-sm fleet:font-medium">
      <span>{recipe.engine || "引擎未标注"}</span>
      <span className="fleet:font-normal">{recipeResourceLabel(recipe)}</span>
      <RecipeBadges model={model} recipe={recipe} />
    </span>
    {showName && <span className="fleet:break-all fleet:text-xs fleet:font-normal fleet:text-muted-foreground">{recipe.id}</span>}
    {capacityError && <span className="fleet:text-xs fleet:font-normal">{capacityError}</span>}
  </span>;
}

function RecipeSetting({ title, label, checked, disabled, onChange, children, hint, expanded = true, surface }: {
  title: string; label: string; checked: boolean; disabled?: boolean; expanded?: boolean; surface?: ReactNode;
  onChange: (checked: boolean) => void; children?: ReactNode; hint?: string;
}) {
  const id = useId();
  return <div className="fleet:relative fleet:min-h-[4.25rem] fleet:min-w-0 fleet:rounded-lg fleet:border fleet:border-input fleet:bg-background fleet:p-3 fleet:focus-within:border-ring">
    {surface}
    <div className="fleet:relative fleet:z-10 fleet:pointer-events-none fleet:flex fleet:h-4 fleet:items-center fleet:justify-between fleet:gap-3 fleet:transition-transform fleet:duration-250 fleet:ease-in-out fleet:motion-reduce:transition-none"
      style={{ transform: expanded ? "translateY(0)" : "translateY(0.8125rem)" }}>
      <div className="fleet:flex fleet:items-center fleet:gap-1 fleet:text-xs fleet:font-normal fleet:leading-4 fleet:text-muted-foreground">{title}
        {hint && <Tooltip><TooltipTrigger render={<button type="button" aria-label={`${title}说明`} className="fleet:pointer-events-auto fleet:inline-flex" />}><CircleHelp className="fleet:size-3.5" /></TooltipTrigger><TooltipContent>{hint}</TooltipContent></Tooltip>}
      </div>
      <div className="fleet:pointer-events-auto fleet:flex fleet:shrink-0 fleet:items-center fleet:gap-2">
        <Label htmlFor={id} className="fleet:text-xs fleet:font-normal fleet:text-muted-foreground">{label}</Label>
        <Switch id={id} aria-label={`${title}：${label}`} checked={checked} disabled={disabled} onCheckedChange={onChange} />
      </div>
    </div>
    <div className="fleet:grid fleet:transition-[grid-template-rows,opacity,transform] fleet:duration-250 fleet:ease-in-out fleet:motion-reduce:transition-none"
      style={{ gridTemplateRows: expanded ? "1fr" : "0fr", opacity: expanded ? 1 : 0, transform: expanded ? "translateY(0)" : "translateY(-0.25rem)", pointerEvents: surface ? "none" : undefined }} inert={!expanded} aria-hidden={!expanded}>
      <div className="fleet:min-h-0 fleet:overflow-hidden"><div className="fleet:pt-1.5">{children}</div></div>
    </div>
  </div>;
}

function RecipeVersionField({ api, model, recipe, latestVersion, resolving, onChange, latest, onLatestChange }: {
  api: FleetApi;
  model: WizardModel;
  recipe: Recipe;
  latestVersion?: string;
  latest: boolean;
  onLatestChange: (latest: boolean) => void;
  resolving: boolean;
  onChange: (version: string) => void;
}) {
  const [versions, setVersions] = useState<string[]>();
  const [error, setError] = useState("");
  const selectId = useId();

  useEffect(() => {
    if (latest || versions !== undefined) return;
    const controller = new AbortController();
    setError("");
    api.recipeHistory(model.catalog, model.name, recipe.id, controller.signal).then((history) => {
      if (!controller.signal.aborted) setVersions(history.revisions.map(({ version }) => version));
    }, (reason: unknown) => {
      if (!controller.signal.aborted) setError(errorMessage(reason));
    });
    return () => controller.abort();
  }, [api, model.catalog, model.name, recipe.id, latest, versions]);

  const loading = !latest && versions === undefined && !error;
  const options = recipeVersions(versions ?? [], latestVersion, recipe.version).map((version) => ({ value: version, label: version === latestVersion ? `${version}（最新）` : version }));
  return <Select value={recipe.version ?? null} onValueChange={(value) => { if (value) onChange(value); }} disabled={loading || resolving}>
    <RecipeSetting title="配方版本" label="默认最新" expanded={!latest} checked={latest} disabled={resolving}
      hint="默认使用目录中的最新配方版本。关闭后可选择历史版本。" onChange={onLatestChange}
      surface={!latest && options.length > 0 ? <SelectTrigger id={selectId} aria-label="配方版本" className="fleet:absolute fleet:-inset-px fleet:w-auto fleet:opacity-0 fleet:data-[size=default]:h-auto">
        <span>{options.find(({ value }) => value === recipe.version)?.label ?? "选择版本"}</span>
      </SelectTrigger> : undefined}>
      <div aria-hidden className="fleet:flex fleet:h-5 fleet:items-center fleet:justify-between fleet:text-sm fleet:font-normal fleet:leading-5">
        <span>{options.find(({ value }) => value === recipe.version)?.label ?? recipe.version ?? "目录当前版本"}</span>
        {options.length > 0 && <ChevronDown className="fleet:size-4 fleet:text-muted-foreground" />}
      </div>
      {(loading || resolving || error) && <p role={error ? "alert" : "status"} className="fleet:mt-1 fleet:text-xs fleet:text-muted-foreground">{loading || resolving ? "正在读取配方版本…" : error}</p>}
    </RecipeSetting>
    <SelectContent>{options.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
  </Select>;

}

function GpuCardInput({ label, rangeLabel, value, min, max, step, disabled, onChange }: {
  label: string; rangeLabel?: string; value: number; min: number; max?: number; step: number;
  disabled?: boolean; onChange: (value: number) => void;
}) {
  const id = useId();
  return <div className="fleet:flex fleet:min-w-0 fleet:items-center fleet:gap-2">
    {rangeLabel && <Label htmlFor={id} className="fleet:shrink-0 fleet:text-xs fleet:font-normal fleet:text-muted-foreground">{rangeLabel}</Label>}
    <input id={id} type="number" aria-label={label} required min={min} max={max} step={step} value={value || ""} disabled={disabled}
      className="fleet:h-5 fleet:leading-5 fleet:font-normal fleet:w-full fleet:min-w-0 fleet:border-0 fleet:bg-transparent fleet:p-0 fleet:text-sm fleet:shadow-none fleet:outline-none fleet:disabled:opacity-50"
      onChange={(event) => onChange(Number.isFinite(event.target.valueAsNumber) ? event.target.valueAsNumber : 0)} />
  </div>;
}

function ResourcePicker({ api, data, model, groups, rows, onChange, onVersion, onRefresh }: {
  api: FleetApi;
  data: WizardData;
  model: WizardModel;
  groups: Record<string, GroupDraft>;
  rows: SelectionRow[];
  onChange: (groupId: string, value?: GroupDraft) => void;
  onVersion: (group: GpuGroup, choice: GroupDraft, version: string) => void;
  onRefresh: () => void;
}) {
  const [active, setActive] = useState<string>();
  const [requested, setRequested] = useState<string>();
  const requestedRef = useRef<string>(undefined);
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [phase, setPhase] = useState<"idle" | "collapsing" | "expanding">("idle");
  const [lockedHeight, setLockedHeight] = useState<number>();
  const previewFrameRef = useRef<HTMLDivElement>(null);
  const recipeSelectId = useId();
  const resourceRowId = useId();
  const pickerRef = useRef<HTMLDivElement>(null);
  const resourceListRef = useRef<HTMLDivElement>(null);
  const scrollTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [scrolling, setScrolling] = useState(false);
  const [scrollEdges, setScrollEdges] = useState({ above: false, below: false });
  const scrollHintId = useId();
  const sortedGroups = sortedGpuGroups(model, data.gpuGroups);
  const activeGroup = sortedGroups.find((group) => group.id === active) ?? sortedGroups.find((group) => groups[group.id]) ?? sortedGroups[0];
  const recipes = activeGroup ? matchingRecipes(model, activeGroup) : [];
  const selectedChoice = activeGroup ? groups[activeGroup.id] : undefined;
  const defaultRecipe = activeGroup && defaultAvailableRecipe(model, activeGroup);
  const choice = selectedChoice ?? (defaultRecipe ? recipeDefaults(defaultRecipe) : undefined);
  const row = rows.find(({ group }) => group.id === activeGroup?.id);

  function cancelHover() {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
  }

  function requestPreview(groupId: string) {
    cancelHover();
    requestedRef.current = groupId;
    setRequested(groupId);
  }

  function schedulePreview(groupId: string) {
    cancelHover();
    hoverTimer.current = setTimeout(() => requestPreview(groupId), 300);
  }

  useEffect(() => () => {
    clearTimeout(hoverTimer.current);
    clearTimeout(scrollTimer.current);
  }, []);

  function measureScrollEdges() {
    const list = resourceListRef.current;
    if (!list) return;
    const above = list.scrollTop > 1;
    const below = list.scrollTop + list.clientHeight < list.scrollHeight - 1;
    setScrollEdges((current) => current.above === above && current.below === below ? current : { above, below });
  }

  function onResourceScroll() {
    // Scrolling through rows should not enqueue a series of recipe previews.
    cancelHover();
    measureScrollEdges();
    setScrolling(true);
    clearTimeout(scrollTimer.current);
    scrollTimer.current = setTimeout(() => setScrolling(false), 800);
  }

  useLayoutEffect(() => {
    const list = resourceListRef.current;
    if (!list) return;
    const observer = new ResizeObserver(measureScrollEdges);
    observer.observe(list);
    Array.from(list.children).forEach((child) => observer.observe(child));
    measureScrollEdges();
    return () => observer.disconnect();
  }, [data.gpuGroups]);

  useLayoutEffect(() => {
    // Keep the previous form's height while showing an incompatible resource.
    if (phase === "idle" && recipes.length) setLockedHeight(undefined);
  }, [phase, recipes.length]);

  useLayoutEffect(() => {
    if (phase !== "idle" || !requested || requested === activeGroup?.id) return;
    setLockedHeight(previewFrameRef.current?.getBoundingClientRect().height);
    setPhase("collapsing");
  }, [requested, activeGroup?.id, phase]);

  useEffect(() => {
    if (phase === "idle") return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => {
      if (phase === "collapsing") {
        // Use the latest settled hover instead of replaying intermediate resources.
        setActive(requestedRef.current);
        setPhase("expanding");
      } else {
        setPhase("idle");
      }
    }, reducedMotion ? 0 : phase === "collapsing" ? 260 : 440);
    return () => clearTimeout(timer);
  }, [phase]);

  useLayoutEffect(() => {
    const picker = pickerRef.current;
    if (!picker) return;
    const elements = [...picker.querySelectorAll<HTMLElement>("[data-resource-row]")];
    const naturalHeight = (element: HTMLElement) => {
      const style = getComputedStyle(element);
      const contentHeight = Math.max(0, ...Array.from(element.children, (child) => {
        const childStyle = getComputedStyle(child);
        return child.getBoundingClientRect().height + parseFloat(childStyle.marginTop) + parseFloat(childStyle.marginBottom);
      }));
      return contentHeight + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
        + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    };
    const measure = () => {
      const height = Math.max(64, ...elements.map((element) => Math.ceil(naturalHeight(element))));
      picker.style.setProperty("--fleet-resource-row-height", `${height}px`);
      const list = resourceListRef.current;
      if (list) {
        let scrollArea = picker.parentElement;
        while (scrollArea && !/(auto|scroll)/.test(getComputedStyle(scrollArea).overflowY)) scrollArea = scrollArea.parentElement;
        const bottom = Math.min(window.innerHeight, scrollArea?.getBoundingClientRect().bottom ?? window.innerHeight);
        const top = list.getBoundingClientRect().top + (scrollArea?.scrollTop ?? 0);
        const footerHeight = picker.closest("form")?.querySelector("footer")?.getBoundingClientRect().height ?? 64;
        // Leave room for card padding, gaps and footer clearance.
        picker.style.setProperty("--fleet-resource-available-height", `${Math.max(240, bottom - top - footerHeight - 48)}px`);
      }
    };
    const observer = new ResizeObserver(measure);
    // Observe intrinsic content so the shared height can also shrink after a resize.
    elements.forEach((element) => Array.from(element.children).forEach((child) => observer.observe(child)));
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [data.gpuGroups]);

  const totalMinCards = rows.reduce((total, { selection }) => total + selection.minCards, 0);
  const totalMaxCards = rows.reduce((total, { selection }) => total + selection.maxCards, 0);

  return <div ref={pickerRef} className="fleet-resource-picker fleet:space-y-4">
    {!activeGroup ? (
      <SectionCard
        title="GPU 资源组"
        actions={<Button type="button" variant="ghost" size="sm" onClick={onRefresh}><RefreshCw aria-hidden className="fleet:size-3.5" />刷新 GPU 库存</Button>}
      >
        <p className="fleet:rounded-lg fleet:border fleet:border-dashed fleet:border-border fleet:px-4 fleet:py-8 fleet:text-center fleet:text-sm fleet:text-muted-foreground">当前站点未返回可用的 GPU 资源组。</p>
      </SectionCard>
    ) : <>
    <p id={scrollHintId} className="fleet:sr-only">显卡列表支持滚轮、触控板和键盘滚动，悬停显卡可预览推荐配方。</p>
    <div className="fleet-resource-columns fleet:grid fleet:items-start fleet:gap-5 fleet:lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
      <SectionCard
        title="GPU 资源组"
        actions={
          <div className="fleet:flex fleet:items-center fleet:gap-2">
            <Badge role="status" variant="outline">共 {sortedGroups.length} 种 · 已选 {rows.length} 种</Badge>
            <Button type="button" variant="ghost" size="sm" onClick={onRefresh}><RefreshCw aria-hidden className="fleet:size-3.5" />刷新 GPU 库存</Button>
          </div>
        }
      >
        <div className="fleet-resource-list-frame" data-above={scrollEdges.above} data-below={scrollEdges.below} data-scrolling={scrolling}>
          <div ref={resourceListRef} className="fleet-resource-list fleet:space-y-2.5" role="region" aria-label="GPU 资源组" aria-describedby={scrollHintId} tabIndex={0} onScroll={onResourceScroll}>
            {sortedGroups.map((group, index) => {
              const groupRecipes = matchingRecipes(model, group);
              const availableRecipe = groupRecipes.find((recipe) => !recipeCapacityError(recipe, group));
              const smallestRecipe = groupRecipes.reduce<Recipe | undefined>((smallest, recipe) =>
                !smallest || recipeUnitCards(recipe) < recipeUnitCards(smallest) ? recipe : smallest, undefined);
              const isActive = activeGroup.id === group.id;
              const problem = rows.find((item) => item.group.id === group.id)?.range.error;
              const selected = groups[group.id];
              const disabled = !selected && !availableRecipe;
              const reason = !selected && !availableRecipe && smallestRecipe ? recipeCapacityError(smallestRecipe, group) : undefined;
              const message = problem || reason;
              return <button key={group.id} type="button" data-resource-row
                data-active={isActive || undefined}
                aria-label={`选择 ${group.product}`} aria-pressed={!!selected} aria-disabled={disabled}
                aria-describedby={message ? `${resourceRowId}-${index}` : undefined}
                onMouseEnter={() => schedulePreview(group.id)} onMouseLeave={cancelHover}
                onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) requestPreview(group.id); }}
                onClick={() => {
                  requestPreview(group.id);
                  if (selected) onChange(group.id);
                  else if (availableRecipe) onChange(group.id, recipeDefaults(availableRecipe));
                }}
                className="fleet-wizard-choice-card fleet:w-full fleet:flex-row fleet:items-start fleet:gap-3 fleet:focus-visible:outline-2 fleet:focus-visible:outline-ring">
                <span aria-hidden className={`fleet:mt-0.5 fleet:flex fleet:size-4 fleet:shrink-0 fleet:items-center fleet:justify-center fleet:rounded fleet:border ${selected ? "fleet:border-primary fleet:bg-primary fleet:text-primary-foreground" : disabled ? "fleet:border-input fleet:bg-muted" : "fleet:border-input fleet:bg-background"}`}>
                  {selected && <Check className="fleet:size-3.5" />}
                </span>
                <span className="fleet:min-w-0 fleet:flex-1">
                  <span className="fleet:flex fleet:items-center fleet:justify-between fleet:gap-2">
                    <span className="fleet-resource-title fleet:truncate">{group.product}</span>
                    <Badge variant={selected ? "info" : "outline"} className="fleet:shrink-0 fleet:tabular-nums">
                      {group.freeCards === undefined ? `${group.totalCards} 卡` : `${group.freeCards} / ${group.totalCards} 卡空闲`}
                    </Badge>
                  </span>
                  <span className="fleet-resource-subtitle fleet:mt-1 fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-x-1.5 fleet:gap-y-1 fleet:text-muted-foreground">
                    {selected ? <>
                      <span>已选配方：{selected.recipe.engine || "引擎未标注"} · {recipeResourceLabel(selected.recipe)}</span>
                      <RecipeBadges model={model} recipe={selected.recipe} />
                    </> : <span>{groupRecipes.length ? `${groupRecipes.length} 个兼容配方` : "无兼容配方"}</span>}
                  </span>
                  {message && <span id={`${resourceRowId}-${index}`} className="fleet:mt-1.5 fleet:block fleet:text-xs fleet:text-destructive">{message}</span>}
                </span>
              </button>;
            })}
          </div>
          <div aria-hidden className="fleet-resource-scroll-edge fleet-resource-scroll-edge-top"><ChevronUp className="fleet:size-3.5" /></div>
          <div aria-hidden className="fleet-resource-scroll-edge fleet-resource-scroll-edge-bottom"><ChevronDown className="fleet:size-3.5" /></div>
        </div>
      </SectionCard>

      <div className="fleet:flex fleet:min-w-0 fleet:flex-col fleet:gap-4">
        <div ref={previewFrameRef} className="fleet-resource-preview fleet:min-w-0" data-phase={phase} data-empty={!recipes.length} style={{ height: lockedHeight }}>
          <SectionCard
            title="配方配置"
            actions={selectedChoice ? <Badge variant="info">已选择</Badge> : <Badge variant="outline">预览中</Badge>}
            className="fleet-resource-detail fleet:min-w-0"
          >
            <div className="fleet-resource-preview-motion fleet:space-y-4" data-phase={phase} inert={phase !== "idle"}>
              <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2 fleet:rounded-lg fleet:border fleet:border-border fleet:bg-muted/30 fleet:px-3 fleet:py-2.5 fleet:text-xs">
                <span className="fleet:min-w-0 fleet:truncate"><span className="fleet:text-muted-foreground">模型：</span><strong className="fleet:font-medium fleet:text-foreground">{model.label}</strong></span>
                <span className="fleet:min-w-0 fleet:truncate"><span className="fleet:text-muted-foreground">显卡：</span><strong className="fleet:font-medium fleet:text-foreground">{activeGroup.product}</strong></span>
              </div>
              {!recipes.length ? <p className="fleet:py-6 fleet:text-center fleet:text-sm fleet:text-muted-foreground">此模型在该资源组没有兼容配方。</p> : <div className="fleet:grid fleet:gap-4">
                <Select value={choice?.recipe.id ?? null} onValueChange={(value) => {
                  const recipe = recipes.find((item) => item.id === value);
                  if (recipe && !recipeCapacityError(recipe, activeGroup) && recipe.id !== choice?.recipe.id) onChange(activeGroup.id, recipeDefaults(recipe));
                }}>
                  <SelectTrigger id={recipeSelectId} aria-label="适用配方" aria-required="true" className="fleet:w-full fleet:whitespace-normal fleet:px-3 fleet:py-3 fleet:data-[size=default]:h-auto fleet:min-h-[4.25rem]">
                    <span className="fleet:flex fleet:min-w-0 fleet:flex-1 fleet:flex-col fleet:gap-1.5 fleet:text-left">
                      <span className="fleet:text-xs fleet:font-normal fleet:leading-4 fleet:text-muted-foreground">适用配方</span>
                      {choice ? <RecipeSummary model={model} recipe={choice.recipe} showName={false} /> : <span>暂无可部署配方</span>}
                    </span>
                  </SelectTrigger>
                  <SelectContent>
                    {recipes.map((recipe) => {
                      const displayed = recipe.id === choice?.recipe.id ? choice.recipe : recipe;
                      const capacityError = recipeCapacityError(displayed, activeGroup);
                      return <SelectItem key={recipe.id} value={recipe.id} disabled={!!capacityError}>
                        <RecipeSummary model={model} recipe={displayed} capacityError={capacityError} />
                      </SelectItem>;
                    })}
                  </SelectContent>
                </Select>
                {choice && (() => {
                  const unitCards = recipeUnitCards(choice.recipe);
                  const pdMode = isPdRecipe(choice.recipe);
                  return <>
                  <div className="fleet:grid fleet:gap-4">
                    <RecipeSetting title="GPU卡数" label="自动扩缩容" checked={!pdMode && !!choice.autoscale} disabled={choice.resolvingVersion || pdMode}
                      hint={pdMode
                        ? "PD 分离配方按配方内的 Prefill / Decode 角色拓扑分配 GPU 卡数，暂不支持单角色自动扩缩容；如需调整 xPyD 副本数，可在下一步编辑部署 YAML。"
                        : "默认按配方推荐卡数部署。开启自动扩缩容后，可设置最少和最多 GPU 卡数。"}
                      onChange={(autoscale) => {
                        if (pdMode) return;
                        onChange(activeGroup.id, { ...choice, autoscale, minCards: autoscale ? choice.minCards : unitCards,
                          maxCards: autoscale ? Math.max(choice.maxCards, choice.minCards + unitCards) : unitCards });
                      }}>
                      <div className="fleet:grid fleet:transition-[grid-template-columns] fleet:duration-300 fleet:ease-in-out fleet:motion-reduce:transition-none"
                        style={{ gridTemplateColumns: !pdMode && choice.autoscale ? "minmax(0, 1fr) minmax(0, 1fr)" : "minmax(0, 1fr) minmax(0, 0fr)" }}>
                        <GpuCardInput label={!pdMode && choice.autoscale ? "最少 GPU 卡数" : "GPU 卡数"} rangeLabel={!pdMode && choice.autoscale ? "最少" : undefined} min={unitCards} max={!pdMode && choice.autoscale ? choice.maxCards - unitCards : undefined} step={unitCards} value={pdMode ? unitCards : choice.minCards} disabled={choice.resolvingVersion || pdMode} onChange={(minCards) => onChange(activeGroup.id, { ...choice, minCards, maxCards: choice.autoscale ? choice.maxCards : minCards })} />
                        <div className="fleet:min-w-0 fleet:overflow-hidden fleet:transition-opacity fleet:duration-300 fleet:motion-reduce:transition-none" style={{ opacity: !pdMode && choice.autoscale ? 1 : 0 }} inert={pdMode || !choice.autoscale} aria-hidden={pdMode || !choice.autoscale}>
                          <div className="fleet:border-l fleet:border-border fleet:pl-3"><GpuCardInput label="最多 GPU 卡数" rangeLabel="最多" min={choice.minCards + unitCards} step={unitCards} value={choice.maxCards} disabled={choice.resolvingVersion || pdMode || !choice.autoscale} onChange={(maxCards) => onChange(activeGroup.id, { ...choice, maxCards })} /></div>
                        </div>
                      </div>
                      {pdMode && choice.recipe.pd && (
                        <p className="fleet:mt-2 fleet:text-xs fleet:text-muted-foreground">
                          {choice.recipe.pd.colocate
                            ? `同机 PD：Prefill ${choice.recipe.pd.prefillReplicas}×${choice.recipe.pd.prefillGpus} 卡 + Decode ${choice.recipe.pd.decodeReplicas}×${choice.recipe.pd.decodeGpus} 卡（单节点共 ${choice.recipe.pd.totalGpus} 卡）`
                            : `PD 分离：Prefill ${choice.recipe.pd.prefillReplicas} 副本×${choice.recipe.pd.prefillSize * choice.recipe.pd.prefillGpus} 卡 + Decode ${choice.recipe.pd.decodeReplicas} 副本×${choice.recipe.pd.decodeSize * choice.recipe.pd.decodeGpus} 卡（共 ${choice.recipe.pd.totalNodes} 节点 · ${choice.recipe.pd.totalGpus} 卡）`}
                        </p>
                      )}
                    </RecipeSetting>
                    <RecipeVersionField key={`${activeGroup.id}:${choice.recipe.id}`} api={api} model={model} recipe={choice.recipe} latestVersion={recipes.find(({ id }) => id === choice.recipe.id)?.version} resolving={!!choice.resolvingVersion}
                      latest={!choice.manualVersion} onChange={(version) => onVersion(activeGroup, choice, version)}
                      onLatestChange={(latest) => {
                        const recipe = recipes.find(({ id }) => id === choice.recipe.id);
                        if (latest && recipe?.version && recipe.version !== choice.recipe.version) {
                          onVersion(activeGroup, { ...choice, manualVersion: false }, recipe.version);
                        } else {
                          onChange(activeGroup.id, { ...choice, manualVersion: !latest });
                        }
                      }} />
                  </div>
                  {row?.range.error && <p role="alert" className="fleet:text-xs fleet:text-destructive">{row.range.error}</p>}
                </>;
                })()}
              </div>}
            </div>
          </SectionCard>
        </div>

        {rows.length > 0 && (
          <SectionCard
            title="已选部署组合"
            actions={<Badge variant="outline">共 {countRange(totalMinCards, totalMaxCards)} 卡</Badge>}
          >
            <dl className="fleet:flex fleet:flex-col fleet:gap-2.5 fleet:text-xs">
              {rows.map(({ group, recipe, selection, range }) => (
                <div key={group.id} className="fleet:flex fleet:items-baseline fleet:justify-between fleet:gap-3 fleet:border-b fleet:border-border fleet:pb-2 fleet:last:border-b-0 fleet:last:pb-0">
                  <dt className="fleet:min-w-0 fleet:truncate fleet:font-medium fleet:text-foreground" title={group.product}>{group.product}</dt>
                  <dd className="fleet:shrink-0 fleet:text-right fleet:text-muted-foreground fleet:tabular-nums">
                    {recipe.engine || "引擎"} · {countRange(range.minReplicas, range.maxReplicas)} 实例 · {countRange(selection.minCards, selection.maxCards)} 卡
                  </dd>
                </div>
              ))}
            </dl>
          </SectionCard>
        )}
      </div>
    </div>
    </>}
  </div>;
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

function DeploymentPreview({ preview, rows, model, loading, error, onRetry, onEditResources, onSave }: {
  preview?: Preview;
  rows: SelectionRow[];
  model?: WizardModel;
  loading: boolean;
  error: string;
  onRetry: () => void;
  onEditResources: () => void;
  onSave: (member: MemberPreview, text: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [tab, setTab] = useState("yaml");
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saved, setSaved] = useState(false);
  const selectedIndex = Math.max(0, preview?.members.findIndex(({ id }) => id === selectedId) ?? 0);
  const member = preview?.members[selectedIndex];
  const minCards = rows.reduce((total, { selection }) => total + selection.minCards, 0);
  const maxCards = rows.reduce((total, { selection }) => total + selection.maxCards, 0);
  const cardRange = (min: number, max: number) => min === max ? String(min) : `${min} ～ ${max}`;
  const yamlText = member ? stringifyYAML(planValues(member.plan), { lineWidth: 0 }) : "";
  const savingRef = useRef(false);

  const cancelEdit = () => { setDraft(undefined); setSaveError(""); };
  const save = async () => {
    if (!member || draft === undefined || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError("");
    try {
      await onSave(member, draft);
      setDraft(undefined);
      setSaved(true);
    } catch (error) {
      setSaveError(errorMessage(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return <Sheet open={open} onOpenChange={(next) => {
    if (savingRef.current) return;
    if (!next) cancelEdit();
    setOpen(next);
  }} dirty={draft !== undefined && draft !== yamlText} onDiscard={cancelEdit}>
    <SectionCard
      aria-label="推理实例预览"
      aria-busy={loading}
      className="fleet-resource-review fleet:min-w-0"
      title={
        <span className="fleet:inline-flex fleet:items-center fleet:gap-2">
          <span>推理实例预览</span>
          {loading && <Spinner className="fleet:size-4" />}
        </span>
      }
      actions={
        <div className="fleet:flex fleet:items-center fleet:gap-2">
          <Badge role="status" variant="outline">{loading ? "正在生成…" : `${rows.length} 个成员 · 共计 ${cardRange(minCards, maxCards)} 卡`}</Badge>
          <Button type="button" size="sm" variant="ghost" onClick={onEditResources}><Pencil aria-hidden className="fleet:size-3.5" />调整部署配方</Button>
        </div>
      }
    >
      <div className="fleet:space-y-3">
        {error && <ErrorNotice onRetry={onRetry}>{error}</ErrorNotice>}
        <ul className="fleet:space-y-2.5">{rows.map(({ selection, group, recipe, range }, index) => {
          const item = preview?.members[index];
          const minReplicas = item?.minReplicas ?? range.minReplicas;
          const maxReplicas = item?.maxReplicas ?? range.maxReplicas;
          const scaling = minReplicas !== maxReplicas;
          return <li key={group.id} className="fleet:flex fleet:min-w-0 fleet:flex-col fleet:gap-2 fleet:rounded-lg fleet:border fleet:border-border fleet:bg-muted/20 fleet:p-3.5">
            <div className="fleet:flex fleet:items-center fleet:justify-between fleet:gap-3">
              <h4 className="fleet:min-w-0 fleet:break-words fleet:font-mono fleet:text-sm fleet:font-semibold fleet:[overflow-wrap:anywhere]">{item?.release ?? (loading ? "正在生成推理实例名称…" : "等待生成推理实例名称")}</h4>
              {item && <SheetTrigger render={<Button type="button" size="sm" variant="outline" className="fleet:shrink-0" title="查看 / 编辑 YAML" aria-label={`查看 ${item.release} 的 YAML`} />} onClick={() => {
                setSelectedId(item.id);
                setTab("yaml");
                setExpanded(false);
                setSaved(false);
              }}><Eye aria-hidden className="fleet:size-3.5" />查看 YAML</SheetTrigger>}
            </div>
            <ReviewProperties compact items={[
              { label: "显卡型号", value: item?.device ?? group.product },
              { label: "配方", value: <span className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-1.5">
                <span className="fleet:font-mono fleet:text-xs">{recipe.id}</span>
                <ReviewRecipeBadges model={model} recipe={recipe} />
              </span> },
              { label: "实例数量", value: `${cardRange(minReplicas, maxReplicas)}${scaling ? "（自动扩缩）" : ""}` },
              { label: "显卡数量", value: `${cardRange(selection.minCards, selection.maxCards)} 卡` },
            ]} />
          </li>;
        })}</ul>
        {preview?.members.some((item) => item.warnings.length > 0) && <Alert variant="warning"><AlertDescription className="fleet:space-y-1">{preview.members.flatMap((item) => item.warnings.map((warning, index) => <p key={`${item.id}-${index}`}>{preview.members.length > 1 ? `${item.release}：` : ""}{warning}</p>))}</AlertDescription></Alert>}
      </div>
    </SectionCard>
    {/* Plan / Diff need room for unwrapped code; allow widening without leaving the preview. */}
    <SheetContent side="right" size="auto" className="fleet:gap-0" style={{ width: expanded ? "min(100vw, max(900px, 75vw))" : "min(100vw, max(600px, 40vw))", maxWidth: "100vw" }} aria-describedby={undefined}>
      {member && preview && <>
        <SheetHeader className="fleet:shrink-0 fleet:border-b fleet:border-border">
          <SheetTitle>部署详情</SheetTitle>
          <p className="fleet:mt-1 fleet:break-all fleet:text-sm fleet:font-medium">{member.namespace}/{member.release}</p>
          <p className="fleet:mt-1 fleet:text-xs fleet:text-muted-foreground">{member.device} · {countRange(member.minReplicas, member.maxReplicas)} 个推理实例</p>
          <div className="fleet:mt-3 fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
            <div className="fleet:flex fleet:items-center fleet:gap-2">
              <Button type="button" size="icon-sm" variant="ghost" title="上一个成员" aria-label="上一个成员" disabled={selectedIndex === 0 || draft !== undefined || saving} onClick={() => { setSelectedId(preview.members[selectedIndex - 1].id); setSaved(false); }}><ChevronLeft aria-hidden className="fleet:size-4" /></Button>
              <span className="fleet:text-xs fleet:tabular-nums fleet:text-muted-foreground">{selectedIndex + 1} / {preview.members.length}</span>
              <Button type="button" size="icon-sm" variant="ghost" title="下一个成员" aria-label="下一个成员" disabled={selectedIndex === preview.members.length - 1 || draft !== undefined || saving} onClick={() => { setSelectedId(preview.members[selectedIndex + 1].id); setSaved(false); }}><ChevronRight aria-hidden className="fleet:size-4" /></Button>
            </div>
            <Button type="button" size="icon-sm" variant="ghost" title={expanded ? "还原宽度" : "放大查看"} aria-label={expanded ? "还原抽屉宽度" : "放大抽屉"} onClick={() => setExpanded((value) => !value)}>{expanded ? <Minimize2 aria-hidden className="fleet:size-4" /> : <Maximize2 aria-hidden className="fleet:size-4" />}</Button>
          </div>
        </SheetHeader>
        <Tabs value={tab} onValueChange={setTab} className="fleet:min-h-0 fleet:flex-1 fleet:flex-col fleet:gap-0 fleet:overflow-hidden">
          <div className="fleet:shrink-0 fleet:border-b fleet:border-border fleet:px-4 fleet:pt-2"><PanelTabs items={[{ value: "config", label: "部署配置" }, { value: "yaml", label: "YAML" }, { value: "diff", label: "Diff" }]} /></div>
          <SheetBody key={member.id} className={tab === "yaml" ? "fleet:flex fleet:min-h-0 fleet:flex-col fleet:gap-3 fleet:overflow-hidden fleet:p-4" : "fleet:space-y-4 fleet:p-4"}>
            <MemberWarnings member={member} />
            <TabsContent value="config"><ReviewProperties items={memberProperties(member)} /></TabsContent>
            <TabsContent value="yaml" className="fleet-deployment-yaml fleet:flex fleet:min-h-0 fleet:flex-col fleet:gap-3 fleet:overflow-hidden">
              {saveError && <ErrorNotice>{saveError}</ErrorNotice>}
              {saved && <p role="status" className="fleet:text-xs fleet:text-success">已保存，部署配置和 Diff 已更新。</p>}
              <YamlEditor value={draft ?? yamlText} readOnly={draft === undefined} onChange={setDraft} onSave={() => void save()} disabled={saving} />
            </TabsContent>
            <TabsContent value="diff">{member.diff.output ? <CodeBlock language="plaintext" value={member.diff.output} maxHeight="none" lineNumbers /> : <p className="fleet:text-sm fleet:text-muted-foreground">Swiss 返回的 Diff 为空。</p>}</TabsContent>
          </SheetBody>
          {tab === "yaml" && <SheetFooter className="fleet:shrink-0 fleet:flex-row fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2 fleet:border-t fleet:border-border fleet:bg-background">
            <p className="fleet:text-xs fleet:text-muted-foreground">{draft !== undefined ? "保存后更新部署预览，创建时使用修改后的配置。" : "此成员创建时使用的部署配置。"}</p>
            <div className="fleet:flex fleet:items-center fleet:gap-2">
              {draft === undefined ? <Button type="button" size="sm" variant="outline" onClick={() => { setDraft(yamlText); setSaved(false); }}><Pencil aria-hidden className="fleet:size-3.5" />编辑 YAML</Button> : <>
                <Button type="button" size="sm" variant="outline" disabled={saving} onClick={cancelEdit}>取消</Button>
                <Button type="button" size="sm" disabled={saving} onClick={() => void save()}>{saving ? <Spinner className="fleet:size-3.5" /> : <Save aria-hidden className="fleet:size-3.5" />}{saving ? "正在保存…" : "保存并提交"}</Button>
              </>}
            </div>
          </SheetFooter>}
        </Tabs>
      </>}
    </SheetContent>
  </Sheet>;
}

function ExecutionProgress({ execution, running, cleaning, onRetry, onRestart, onAbortAndCleanup, onBack, persistenceError, canRun, reading }: {
  execution: Execution;
  running: boolean;
  cleaning: boolean;
  onRetry: () => void;
  onRestart: () => void;
  onAbortAndCleanup?: () => void;
  onBack: () => void;
  persistenceError: string;
  canRun: boolean;
  reading: boolean;
}) {
  const completed = execution.phase === "complete";
  const publishing = execution.phase === "publishing";
  const hasAllocatedResources = Boolean(
    execution.request.managedNamespaceUID
    || execution.namespacePreparation === "preparing"
    || execution.namespacePreparation === "ready"
    || execution.members.some((member) => member.submitted || member.phase === "ready" || member.phase === "installing" || member.phase === "waiting-route"),
  );
  const busy = running || cleaning;
  return <div className="fleet:mx-auto fleet:w-full fleet:max-w-5xl fleet:space-y-4 fleet:p-4 fleet:md:p-6">
    <section className="fleet:rounded-lg fleet:border fleet:border-border fleet:bg-card fleet:p-5" aria-live="polite">
      <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
        <div>
          <h2 className="fleet:break-words fleet:text-base fleet:font-semibold">{execution.preview.input.modelName}</h2>
        </div>
        {completed ? <Badge variant="success">Fleet 已创建</Badge> : <Badge variant={execution.phase === "failed" ? "warning" : "info"}>{publishing ? "正在创建 Fleet" : execution.phase === "failed" ? "创建待继续" : running ? "正在安装成员" : "可以继续安装"}</Badge>}
      </div>
      <ul className="fleet:mt-4 fleet:divide-y fleet:divide-border fleet:border-t fleet:border-border">
        {execution.preview.members.map((member) => {
          const status = execution.members.find(({ id }) => id === member.id);
          const phase = status?.phase ?? "pending";
          return <li key={member.id} className="fleet:flex fleet:flex-wrap fleet:items-start fleet:justify-between fleet:gap-2 fleet:py-3">
            <div className="fleet:min-w-0">
              <p className="fleet:break-words fleet:text-sm fleet:font-medium">{member.release}</p>
              <p className="fleet:mt-1 fleet:break-words fleet:text-xs fleet:text-muted-foreground">{member.namespace} · {member.device} · {member.variant}{member.version && ` ${member.version}`}</p>
              {status?.error && <p className="fleet:mt-1 fleet:break-words fleet:text-xs fleet:text-destructive">{status.error}</p>}
            </div>
            <Badge variant={phase === "ready" ? "success" : phase === "failed" ? "destructive" : "outline"}>{messages[phase]}</Badge>
          </li>;
        })}
      </ul>
      {completed && <p className="fleet:border-t fleet:border-border fleet:pt-3 fleet:text-sm fleet:text-muted-foreground">返回列表查看网关同步情况，并通过“调用示例”获取访问地址和请求示例。</p>}
    </section>
    {execution.error && <ErrorNotice>{execution.error}</ErrorNotice>}
    {persistenceError && <ErrorNotice>{persistenceError}</ErrorNotice>}
    {execution.recovery && <FormSection title="确认成员恢复">
      <div className="fleet:space-y-3">
        <p className="fleet:text-sm fleet:text-muted-foreground">{execution.recovery.reason}</p>
        <MemberPlan key={`${execution.recovery.member.planHash}:${execution.recovery.member.diff.revision}`} member={execution.recovery.member} />
      </div>
    </FormSection>}
    <div className="fleet:flex fleet:flex-wrap fleet:justify-end fleet:gap-2">
      {completed ? <p role="status" className="fleet:text-sm fleet:text-muted-foreground">正在返回聚合列表…</p> : <>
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
        <Button type="button" disabled={reading || busy || !canRun} onClick={onRetry}>{reading ? "正在核对站点…" : running ? "正在核对创建状态…" : execution.recovery
          ? execution.recovery.action === "apply" ? "确认差异并恢复成员" : "确认差异并安装成员"
          : execution.members.every((member) => member.phase === "ready") ? "重试 Fleet 发布" : "检查状态并继续"}</Button>
      </>}
    </div>
  </div>;
}

type QuickCreateProps = {
  api: FleetApi;
  actor: OperationActor;
  canCreate: boolean;
  onBack: (targetId?: string) => void;
  onComplete: (targetId?: string) => void;
  recoveryKey: string;
};

export function QuickCreate(props: QuickCreateProps) {
  const [attempt, setAttempt] = useState(0);
  return <QuickCreateWizard key={attempt} {...props} onRestart={() => setAttempt((value) => value + 1)} />;
}

function QuickCreateWizard({ api, actor, canCreate, onBack, onComplete, recoveryKey, onRestart }: QuickCreateProps & { onRestart: () => void }) {
  const [site, setSite] = useState<WizardSiteData>();
  const [catalog, setCatalog] = useState<string>();
  const [catalogsLoaded, setCatalogsLoaded] = useState(() => new Map<string, WizardModel[]>());
  const [catalogError, setCatalogError] = useState<{ catalog: string; message: string }>();
  const [catalogReload, setCatalogReload] = useState(0);
  const [inventory, setInventory] = useState<GpuGroup[]>();
  const [inventoryError, setInventoryError] = useState("");
  const [inventoryReload, setInventoryReload] = useState(0);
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
  const [fields, setFields] = useState({ modelName: "", localPath: "" });
  const [showMoreConfig, setShowMoreConfig] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [previewReload, setPreviewReload] = useState(0);
  const previewActive = useRef(false);
  const previewRequest = useRef(0);
  const [saved] = useState(() => recoverExecution(recoveryKey, actor));
  const [execution, setExecution] = useState(saved.execution);
  const [working, setWorking] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [touched, setTouched] = useState(false);
  const [problem, setProblem] = useState("");
  const [persistenceError, setPersistenceError] = useState("");
  const inFlight = useRef(false);
  const operation = useRef<AbortController>(null);
  const mounted = useRef(false);
  const completedId = useRef<string>(undefined);
  const modelNameEdited = useRef(false);
  const versionRequests = useRef(new Map<string, symbol>());
  const heading = useRef<HTMLHeadingElement>(null);
  const modelPicker = useRef<ModelPickerNavigation>(null);
  const previousStep = useRef(step);
  const initializedResources = useRef<string>(undefined);
  const selectedApi = site ? api : undefined;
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
  const resolvingVersion = Object.values(groups).some((group) => group.resolvingVersion);
  const context = saved.execution ? recoveryContext : site;
  const contextError = context && execution ? executionContextError(execution, actor, context) : undefined;
  const executionApi = saved.execution ? recoveryApi : selectedApi;
  const canRun = canCreate && !!actor.username && !!executionApi && context?.allowDeploy === true && !contextError && !loadError && !reading;

  const weightRecipes = JSON.stringify(rows.map(({ recipe: { id, version } }) => ({ id, version })));
  const defaultPaths = weightDefaults?.recipeKey === weightRecipes ? weightDefaults.paths : [];

  useEffect(() => {
    if (!canCreate || !actor.username || saved.error) return;
    const controller = new AbortController();
    setReading(true);
    setLoadError("");
    const load = (async () => {
      if (saved.execution) {
        const result = await api.loadRecoveryContext(controller.signal);
        if (controller.signal.aborted) return;
        const defaultTargetId = saved.execution.preview.targetId === undefined ? undefined
          : (await api.loadTargets(controller.signal)).defaultTarget;
        if (controller.signal.aborted) return;
        const migrated = bindSingleBackend(saved.execution, actor, result, defaultTargetId);
        setExecution(migrated);
        setRecoveryApi(api);
        setRecoveryContext(result);
        return;
      }
      const result = await api.loadWizard(controller.signal);
      if (controller.signal.aborted) return;
      setSite(result);
      setCatalog((result.catalogs.find((entry) => entry.default) ?? result.catalogs[0])?.name);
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
    const first = models.find((model) => model.variants.length > 0) ?? models[0];
    if (first) chooseModel(first, false);
  }, [pickingModel, selected, models]);

  const needsInventory = step > 0 && !reading && !execution;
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
    if (step !== 1 || !data || !targetModel || initializedResources.current === targetModel.id) return;
    for (const group of data.gpuGroups) {
      const recipe = defaultAvailableRecipe(targetModel, group);
      if (!recipe) continue;
      initializedResources.current = targetModel.id;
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
    completedId.current = execution.id;
    try {
      if (executionRecord(recoveryKey)?.id === execution.id) localStorage.removeItem(recoveryKey);
    } catch { /* The persisted completion can be safely ignored on the next visit. */ }
    onComplete(execution.preview.targetId);
  }, [execution, onComplete, recoveryKey]);

  const serviceNameError = validateServiceName(fields.modelName, site?.fleetNamespace);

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
          const result = await previewCreation(selectedApi, data, {
            fleetName, modelName, localPath: fields.localPath.trim(),
            catalog: targetModel.catalog, model: targetModel.name,
            members: rows.map(({ selection }) => selection),
          });
          if (isCurrent()) setPreview(result);
        } catch (error) {
          if (isCurrent()) setPreviewError(errorMessage(error));
        } finally {
          if (isCurrent()) setPreviewing(false);
        }
      })();
    }, delay);
    return () => {
      clearTimeout(timer);
      ++previewRequest.current;
    };
  }, [step, execution, canCreate, actor.username, data, selectedApi, targetModel, resolvingVersion, rows, fields.modelName, fields.localPath, previewReload, serviceNameError]);

  function goTo(next: Step) {
    setProblem("");
    if (next > 0) setTouched(true);
    setStep(next);
  }

  function chooseModel(model: WizardModel, userInitiated = true) {
    if (selected?.id === model.id) return;
    if (userInitiated) setTouched(true);
    modelNameEdited.current = false;
    versionRequests.current.clear();
    initializedResources.current = undefined;
    setSelected(model);
    setWeightDefaults(undefined);
    setGroups({});
    setFields({ modelName: defaultServiceName(model.name, site ? [site.fleetNamespace] : undefined), localPath: "" });
    setShowMoreConfig(false);
    setPreview(undefined);
    setProblem("");
  }

  function editGroup(groupId: string, value?: GroupDraft) {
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
    if (field === "modelName") modelNameEdited.current = true;
    setFields((previous) => ({ ...previous, [field]: value }));
    setProblem("");
    setPreview(undefined);
  }

  async function saveMemberYaml(member: MemberPreview, text: string) {
    if (!selectedApi || inFlight.current) throw new Error("当前操作尚未完成，请稍后保存。");
    inFlight.current = true;
    setWorking(true);
    try {
      const updated = await saveDeploymentYaml(selectedApi, member, text);
      if (mounted.current) setPreview((current) => current && ({
        ...current, members: current.members.map((item) => item.id === member.id ? updated : item),
      }));
    } finally {
      inFlight.current = false;
      if (mounted.current) setWorking(false);
    }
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

  async function abortAndCleanup() {
    if (inFlight.current || !execution || !executionApi?.cleanupFailedCreation) return;
    const targetName = execution.request.name;
    const confirmed = window.confirm(
      `将卸载本次创建在命名空间 ${targetName} 中已安装的推理服务并回收该专用命名空间。确认放弃并清理？`,
    );
    if (!confirmed) return;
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

  async function restart() {
    if (inFlight.current || !execution) return;
    inFlight.current = true;
    setWorking(true);
    setPersistenceError("");
    const clear = () => {
      const stored = executionRecord(recoveryKey);
      if (stored && stored.id !== execution.id) {
        throw new Error("本地创建记录已被其他操作更新，请重新打开向导。");
      }
      const warning = namespaceRestartWarning(stored ?? execution);
      if (warning && !window.confirm(warning)) return;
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

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || !canCreate || resolvingVersion) return;
    if (step === 0) {
      if (selected) goTo(1);
      return;
    }
    if (!data?.allowDeploy || !selectedApi || !targetModel) return;
    if (!rows.length) { setProblem("请为至少一个 GPU 资源组选择配方。"); return; }
    const invalid = rows.find(({ range }) => range.error);
    if (invalid) { setProblem(`${invalid.group.product} · ${invalid.range.error}`); return; }
    if (step === 1) {
      const servedNames = [...new Set(rows.map(({ recipe }) => recipe.servedName).filter(Boolean))];
      if (!modelNameEdited.current && servedNames.length === 1 && servedNames[0]) {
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
  const loadingInventory = step === 1 && !data && !inventoryError;
  const loadingStep = loadingModels || loadingInventory;
  const fillStep = !execution && (step === 0 || loadingInventory);
  const selectedMinCards = rows.reduce((total, { selection }) => total + selection.minCards, 0);
  const selectedMaxCards = rows.reduce((total, { selection }) => total + selection.maxCards, 0);
  const backTarget = execution?.preview.targetId ?? site?.targetId;

  return <Sheet
    open
    onOpenChange={(next) => { if (!next && !working) onBack(backTarget); }}
    dirty={touched && !working && execution?.phase !== "complete"}
    onDiscard={() => onBack(backTarget)}
  >
    <SheetContent side="right" size="full" showCloseButton={!working} className="fleet-wizard-sheet fleet:gap-0 fleet:p-0">
      <header className="fleet-wizard-header">
        <div className="fleet-wizard-header-title">
          <SheetTitle className="fleet:truncate fleet:text-lg fleet:font-semibold">创建模型服务</SheetTitle>
          <SheetDescription className="fleet:sr-only">选择模型、部署配方并创建模型服务</SheetDescription>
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
          <ExecutionProgress execution={execution} running={working && !cleaning} cleaning={cleaning} reading={reading} canRun={canRun} persistenceError={persistenceError} onBack={() => onBack(execution.preview.targetId)} onRetry={() => void run(execution, !!execution.recovery)} onRestart={() => void restart()} onAbortAndCleanup={executionApi?.cleanupFailedCreation ? () => void abortAndCleanup() : undefined} />
        </div>
        : reading ? <div className="fleet-wizard-body" data-fill="true"><Spinner size="lg" className="fleet:size-12 fleet:shrink-0" wrapperClassName="fleet:min-h-0 fleet:flex-1 fleet:gap-4 fleet:p-5 fleet:text-center" text="正在读取站点配置…" /></div>
        : loadError || !site?.allowDeploy ? <div className="fleet-wizard-body"><ErrorNotice onRetry={() => setReload((value) => value + 1)}>
          {loadError || "当前站点未开放推理部署。"}
        </ErrorNotice></div>
        : <form className="fleet-creation-form fleet:flex fleet:min-h-0 fleet:w-full fleet:flex-1 fleet:flex-col" noValidate onSubmit={(event) => void submit(event)}>
          <Stepper step={step} model={targetModel} rows={rows} onChange={(next) => { if (!working) goTo(next); }} />
          <div className="fleet-wizard-body" data-fill={fillStep || undefined}>
            <section className={`fleet:mx-auto fleet:w-full fleet:max-w-[1440px] fleet:min-w-0 ${fillStep ? "fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col fleet:gap-4" : "fleet:space-y-4"}`}>
              <h2 ref={heading} tabIndex={-1} className="fleet:sr-only">{steps[step]}</h2>
              <fieldset disabled={working} className={`fleet:min-w-0 ${fillStep || loadingStep ? "fleet:flex fleet:min-h-0 fleet:flex-1 fleet:flex-col" : "fleet:space-y-4"}`}>
                {step === 0 && <ModelPicker catalogs={site.catalogs} catalog={catalog} models={models} error={catalogMessage} selected={resolvedSelected}
                  onCatalogChange={(name) => { setCatalog(name); setCatalogError(undefined); }}
                  onRetry={() => { setCatalogError(undefined); setCatalogReload((value) => value + 1); }}
                  onSelect={(model) => chooseModel(model, true)} navigationRef={modelPicker} />}
                {step === 1 && <>
                  {inventoryError ? <ErrorNotice onRetry={() => {
                    setInventoryError("");
                    setInventoryReload((value) => value + 1);
                  }}>{inventoryError}</ErrorNotice>
                    : data && targetModel && selectedApi ? <ResourcePicker api={selectedApi} data={data} model={targetModel} groups={groups} rows={rows} onChange={editGroup} onVersion={selectVersion} onRefresh={() => {
                      setInventory(undefined);
                      setPreview(undefined);
                      setProblem("");
                    }} />
                    : <Spinner text="正在读取 GPU 资源…" wrapperClassName={stepLoadingClassName} />}
                </>}
                {step === 2 && (
                  <DeploymentReview model={targetModel} site={site} rows={rows} fields={fields} onFieldChange={setField}
                    showMoreConfig={showMoreConfig} onMoreConfigChange={setShowMoreConfig} defaultPaths={defaultPaths}
                    previewReady={!!preview} previewLoading={previewing} previewError={previewError} serviceNameError={serviceNameError}
                    onEditModel={() => goTo(0)}>
                    {serviceNameError ? <SectionCard title="推理实例预览"><p className="fleet:text-sm fleet:text-muted-foreground">请先修正服务名称后自动生成预览</p></SectionCard> : <DeploymentPreview preview={preview} rows={rows} model={targetModel} loading={previewing} error={previewError}
                      onRetry={() => setPreviewReload((value) => value + 1)} onEditResources={() => goTo(1)} onSave={saveMemberYaml} />}
                  </DeploymentReview>
                )}
              </fieldset>
              {(problem || persistenceError) && <ErrorNotice>{problem || persistenceError}</ErrorNotice>}
            </section>
          </div>
          <footer className="fleet-wizard-footer">
            <div className="fleet:flex fleet:min-w-0 fleet:flex-1 fleet:items-center fleet:gap-3">
              <SheetCancelButton disabled={working}>取消</SheetCancelButton>
              {step === 0 && (
                <div className="fleet:flex fleet:min-w-0 fleet:items-center fleet:gap-1 fleet:text-xs fleet:text-muted-foreground">
                  <span aria-live="polite" className="fleet:truncate" title={resolvedSelected?.label}>
                    已选模型：<strong className="fleet:font-medium fleet:text-foreground">{resolvedSelected?.label ?? "未选择"}</strong>
                  </span>
                  <Button type="button" variant="ghost" size="icon-sm" title="定位已选模型" aria-label="定位已选模型" disabled={!resolvedSelected || working}
                    onClick={() => modelPicker.current?.locateSelected()}><Pin aria-hidden className="fleet:size-3.5" /></Button>
                </div>
              )}
              {step === 1 && (
                <p role="status" className="fleet:min-w-0 fleet:truncate fleet:text-xs fleet:text-muted-foreground">
                  {rows.length > 0 ? <>已选 <strong className="fleet:font-medium fleet:text-foreground fleet:tabular-nums">{rows.length}</strong> 种显卡 · 共 <strong className="fleet:font-medium fleet:text-foreground fleet:tabular-nums">{countRange(selectedMinCards, selectedMaxCards)}</strong> 卡</> : "请选择至少一个可用 GPU 资源组"}
                </p>
              )}
              {step === 2 && (
                <p role="status" className="fleet:min-w-0 fleet:truncate fleet:text-xs fleet:text-muted-foreground">
                  {serviceNameError ? "请先修正服务名称后自动生成预览。" : preview ? `已生成 ${preview.members.length} 个成员的部署预览，可确认创建。` : previewError ? "请处理预览中的问题后继续。" : "预览就绪后即可确认创建。"}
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
              <Button type="submit" disabled={working || resolvingVersion || (step === 0 && !selected) || (step === 1 && (!rows.length || rows.some(({ range }) => range.error))) || (step === 2 && (!!serviceNameError || previewing || !preview))}>
                {working ? <><Spinner className="fleet:size-4" />正在处理…</> : step < 2 ? <>下一步<ChevronRight aria-hidden className="fleet:size-4" /></> : "创建模型服务"}
              </Button>
            </div>
          </footer>
        </form>}
    </SheetContent>
  </Sheet>;
}
