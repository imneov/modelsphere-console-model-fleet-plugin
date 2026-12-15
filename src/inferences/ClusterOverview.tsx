import { inferencePath } from "./path";
import type { UseQueryResult } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowRight, Server } from "lucide-react";
import { Badge, PropertyList, SectionCard } from "@modelsphere/ui";
import type { ClusterInfo, NodesResponse } from "@swiss/lib/api";
import { useT } from "@inferences/i18n";
import {
  summarizeModelFiles,
  type ApiAccessSnapshot,
  type ModelFilesSnapshot,
} from "@inferences/dashboard-lib";

export function ClusterOverview({
  cluster,
  nodes,
  modelFiles,
  apiAccess,
}: {
  cluster: UseQueryResult<ClusterInfo>;
  nodes: UseQueryResult<NodesResponse>;
  modelFiles?: UseQueryResult<ModelFilesSnapshot | null>;
  apiAccess?: UseQueryResult<ApiAccessSnapshot | null>;
}) {
  const t = useT();
  const p = inferencePath;
  const data = cluster.data;
  const inventory = nodes.error ? undefined : nodes.data;
  const versions = [...new Set((inventory?.nodes ?? []).map((n) => n.Kubelet).filter((v): v is string => !!v))].sort(
    (a, b) => a.localeCompare(b, undefined, { numeric: true }),
  );
  const ready = inventory?.nodes.filter((n) => n.Ready).length;
  const schedulable = inventory?.nodes.filter((n) => n.Ready && n.Schedulable).length;
  const nodeCount = inventory?.summary.nodes;
  const storeSummary = modelFiles?.data ? summarizeModelFiles(modelFiles.data) : null;
  const label = (key: string) => t(`dashboard.cluster.${key}`);
  const count = (n?: number) => (n === undefined || nodeCount === undefined ? "-" : `${n} / ${nodeCount}`);

  const items = [
    { label: label("name"), value: data?.name || "-" },
    {
      label: label("kubernetes"),
      value: versions.length ? (
        <span className="fleet:flex fleet:flex-wrap fleet:gap-1">
          {versions.map((version) => (
            <Badge key={version} variant="outline">
              {version}
            </Badge>
          ))}
        </span>
      ) : (
        "-"
      ),
    },
    { label: label("ready"), value: count(ready) },
    { label: label("schedulable"), value: count(schedulable) },
    ...(storeSummary
      ? [
          {
            label: label("storeAgents"),
            value: (
              <Badge variant={storeSummary.offlineNodes.length > 0 ? "destructive" : "success"}>
                {`${storeSummary.agentReadyCount} / ${storeSummary.nodeCount}`}
              </Badge>
            ),
          },
          ...(storeSummary.rootDir
            ? [{ label: label("modelRoot"), value: <span className="fleet:font-mono fleet:text-xs">{storeSummary.rootDir}</span> }]
            : []),
        ]
      : [{ label: label("namespace"), value: data?.namespace || "-" }]),
    ...(apiAccess?.data
      ? [
          {
            label: label("apiGateway"),
            value: (
              <Badge variant={apiAccess.data.gatewayHealthy ? "success" : "secondary"}>
                {label(apiAccess.data.gatewayHealthy ? "apiHealthy" : "apiUnavailable")}
              </Badge>
            ),
          },
        ]
      : [{ label: label("backend"), value: data?.version || "-" }]),
    {
      label: label("mode"),
      value: data ? (
        <Badge variant={data.allowDeploy ? "success" : "secondary"}>
          {label(data.allowDeploy ? "deployEnabled" : "readOnly")}
        </Badge>
      ) : (
        "-"
      ),
    },
  ];

  return (
    <section aria-label={label("title")}>
      <SectionCard
        title={label("title")}
        icon={<Server className="fleet:size-4" />}
        actions={
          <Link
            to={p("site-profile")}
            className="fleet:inline-flex fleet:items-center fleet:gap-1 fleet:whitespace-nowrap fleet:text-sm fleet:text-primary fleet:hover:underline"
          >
            {label("config")} <ArrowRight className="fleet:size-4" />
          </Link>
        }
        loading={cluster.isPending}
        error={cluster.error}
        onRetry={() => void cluster.refetch()}
      >
        <PropertyList
          columns={1}
          className="fleet:gap-y-4"
          labelClassName="fleet:w-24"
          valueClassName="fleet:min-w-0 fleet:flex-1 fleet:whitespace-normal fleet:break-words"
          items={items}
        />
      </SectionCard>
    </section>
  );
}
