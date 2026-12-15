import { parse, stringify } from "yaml";
import { planValues, type FleetApi } from "./api";
import { projectMemberConfig } from "./memberConfig";
import { stableJSON, type GpuGroup, type MemberPreview, type Recipe } from "./creation";

type Values = Record<string, unknown>;
const isMap = (value: unknown): value is Values => value !== null && typeof value === "object" && !Array.isArray(value);

function changes(previous: Values, next: Values): Values {
  return Object.fromEntries([...new Set([...Object.keys(previous), ...Object.keys(next)])].flatMap((key) => {
    if (!Object.hasOwn(next, key)) return [[key, null]];
    if (stableJSON(previous[key]) === stableJSON(next[key])) return [];
    return [[key, isMap(previous[key]) && isMap(next[key]) ? changes(previous[key], next[key]) : next[key]]];
  }));
}

function merge(previous: Values, next: Values): Values {
  return Object.fromEntries([...new Set([...Object.keys(previous), ...Object.keys(next)])].map((key) => [key,
    !Object.hasOwn(next, key) ? previous[key] : isMap(previous[key]) && isMap(next[key]) ? merge(previous[key], next[key]) : next[key],
  ]));
}

export async function saveDeploymentYaml(api: FleetApi, member: MemberPreview, text: string, context?: { group: GpuGroup; recipe: Recipe; modelName: string }): Promise<MemberPreview> {
  const values: unknown = parse(text);
  if (!isMap(values)) throw new Error("部署 YAML 需要是键值配置。");
  const patch = changes(planValues(member.plan), values);
  if (!Object.keys(patch).length) return member;
  const planRequest = {
    ...member.planRequest,
    version: member.plan.source.version,
    chartVersion: member.plan.chart.version,
    editsYAML: stringify(merge(member.plan.layers?.edit ?? {}, patch), { lineWidth: 0 }),
  };
  const plan = await api.compose(planRequest);
  const diff = await api.diff(plan.hash);
  const recipe = context?.recipe ?? await api.recipeVersion(planRequest.catalog || "", planRequest.model, planRequest.variant, planRequest.version);
  const site = context ? undefined : await api.loadWizard();
  const group = context?.group ?? (await api.loadGpuGroups(site!.clusterName)).find((item) => item.id === member.groupId || (!member.groupId && item.product === member.device));
  if (!group) throw new Error("成员的 GPU 资源组已失效，请重新生成预览。");
  const modelName = context?.modelName ?? String((planValues(member.plan).model as Values | undefined)?.name || member.plan.source.model);
  return projectMemberConfig(member, planRequest, plan, diff, modelName, group, recipe);
}
