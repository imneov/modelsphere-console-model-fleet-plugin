import type { WizardStep } from "./inferences/inference-wizard-lib";

/** Navigation and summaries share the exact values projected by the member form. */
export function MemberRuntimeDiagram({ values, engine, chart, product, cards, replicas, onNavigate }: { values: Record<string, unknown>; engine: string; chart: string; product: string; cards: number; replicas: number; onNavigate(step: WizardStep): void }) {
  const route = values.modelRoute as { enabled?: boolean; nginx?: { route?: string } } | undefined;
  const scaler = values.scaler as { enabled?: boolean; minReplicas?: number; maxReplicas?: number } | undefined;
  const cache = values.cache as { enabled?: boolean; hostPath?: string } | undefined;
  const pd = values.pd as { enabled?: boolean } | undefined;
  const lws = values.lws as { enabled?: boolean; size?: number } | undefined;
  const cart = values.cart as { enabled?: boolean } | undefined;
  const recovery = values.continuationGateway as { enabled?: boolean } | undefined;
  const slo = values.sloRequirement as { enabled?: boolean } | undefined;
  const hostKv = values.localKVOffload as { enabled?: boolean } | undefined;
  const sharedKv = values.storageKVOffload as { enabled?: boolean } | undefined;
  const model = values.model as { localPath?: string } | undefined;
  const items = [
    { step: "operations" as const, title: "访问与运行保障", detail: `网关路由 · ModelRoute${route?.nginx?.route ? ` · ${route.nginx.route}` : route?.enabled ? " · 已启用" : " · 未启用"}`, className: "" },
    { step: "operations" as const, title: "并发控制与队列", detail: `${cart?.enabled ? "CART 智能路由" : "CART 未启用"} · ${recovery?.enabled ? "生成中断恢复已启用" : "生成中断恢复未启用"}`, className: "" },
    { step: "runtime" as const, title: `运行与资源（核心引擎） · ${engine}`, detail: `${chart} · ${product} · ${cards} 卡 / ${replicas} 实例${pd?.enabled ? " · PD 分离" : lws?.enabled ? ` · ${lws.size} 节点` : ""}`, className: "border-primary" },
    { step: "cache" as const, title: "KV 缓存加速", detail: sharedKv?.enabled ? "共享存储" : hostKv?.enabled ? "本机内存" : "仅显存", className: "" },
    { step: "scale" as const, title: "弹性与 SLO（LLMScaler）", detail: `${scaler?.enabled ? `自动扩缩容 · ${scaler.minReplicas}–${scaler.maxReplicas} 副本` : `固定 ${replicas} 副本`} · ${slo?.enabled ? "SLO 要求已启用" : "默认 SLO 策略"}`, className: "xl:col-start-2" },
    { step: "runtime" as const, title: "底层算力与编译缓存", detail: `${product}${model?.localPath ? ` · ${model.localPath}` : ""} · ${cache?.enabled ? `编译缓存 ${cache.hostPath || "已启用"}` : "编译缓存未启用"}`, className: "xl:col-span-2" },
  ];
  return <section className="fleet-runtime-diagram rounded-lg border bg-muted/30 p-5" aria-label="推理服务运行时拓扑与参数概览"><p className="mb-4 text-xs text-muted-foreground">推理服务运行时拓扑与参数概览（点击模块编辑）</p><div className="relative"><svg viewBox="0 0 1000 300" preserveAspectRatio="none" className="pointer-events-none absolute inset-0 hidden h-full w-full text-muted-foreground xl:block" aria-hidden="true"><defs><marker id="runtime-arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6" fill="currentColor" /></marker></defs><path d="M220 70 H265 M470 70 H515 M720 70 H770 M375 110 V200 M630 110 V200" stroke="currentColor" strokeWidth="2" strokeDasharray="5 4" fill="none" markerEnd="url(#runtime-arrow)" /></svg><div className="relative grid gap-x-8 gap-y-10 sm:grid-cols-2 xl:grid-cols-4">{items.map(({ step, title, detail, className }) => <button key={title} type="button" className={`rounded-lg border bg-background p-4 text-left hover:border-primary focus-visible:outline-primary ${className}`} onClick={() => onNavigate(step)}><strong className="block text-sm text-primary">{title}</strong><span className="mt-2 block break-words text-xs text-muted-foreground">{detail}</span><span className="mt-3 block text-xs text-primary">点击配置 →</span></button>)}</div></div></section>;
}
