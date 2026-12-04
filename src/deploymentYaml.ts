import { parse, stringify } from "yaml";
import { planValues, type FleetApi } from "./api";
import { stableJSON, type MemberPreview } from "./creation";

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

export async function saveDeploymentYaml(api: FleetApi, member: MemberPreview, text: string): Promise<MemberPreview> {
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
  if (diff.planHash !== plan.hash) throw new Error("部署 Diff 与修改后的计划不匹配，请重新保存。");
  if (diff.exists) throw new Error(`部署 ${member.namespace}/${member.release} 已存在，请重新生成部署预览。`);
  if (!diff.changed) throw new Error("修改后的部署计划未生成可安装的资源。");
  return {
    ...member, planRequest, plan, diff, planHash: plan.hash,
    chart: `${plan.chart.name} ${plan.chart.version}`, variant: plan.source.variant,
    version: plan.source.version, warnings: plan.warnings ?? [],
  };
}
