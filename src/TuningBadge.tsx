import { Badge } from "@modelsphere/ui";

export function TuningBadge({ uplift, className }: { uplift?: number; className?: string }) {
  const negative = uplift !== undefined && uplift < 0;
  return <Badge variant={negative ? "warning" : "success"} className={className}>
    {uplift === undefined ? "调优" : `调优 ${negative ? "" : "+"}${Math.round(uplift * 10) / 10}%`}
  </Badge>;
}
