import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@modelsphere/plugin-sdk";
import { createConsoleApi } from "../../api";
import { creationMemberships, loadInferenceFleetMemberships } from "../../inferenceFleetMembership";
import { ConfirmDialog } from "@modelsphere/ui";
import { api, deployApi } from "@swiss/lib/api";
import { serviceRelationship } from "../service-relationship";
import { useT } from "@inferences/i18n";

const fleetApi = createConsoleApi(apiFetch);

async function currentMemberships(key: string) {
  const signal = AbortSignal.timeout(15_000);
  const { items } = await fleetApi.listFleets(signal);
  const recorded = creationMemberships(items);
  if (recorded.complete || recorded.byRelease.has(key)) return recorded;
  return loadInferenceFleetMemberships(items, fleetApi, signal);
}

export interface UninstallTarget {
  namespace: string;
  release: string;
}

export function UninstallDialog({
  target,
  onClose,
  onDone,
}: {
  target: UninstallTarget | null;
  onClose: () => void;
  onDone?: () => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  // The uninstall succeeded but left its plan ConfigMap behind.
  const [planError, setPlanError] = useState("");
  const [warnedTarget, setWarnedTarget] = useState<string>();
  const run = useMutation({
    mutationFn: async (x: UninstallTarget) => {
      const key = `${x.namespace}/${x.release}`;
      setWarnedTarget(undefined);
      const relationship = serviceRelationship(await api.status(x.namespace, x.release));
      if (relationship.owned || relationship.uninstallLocked) {
        throw new Error(t(relationship.owned ? "disabled.serviceManaged" : "disabled.serviceAssigned"));
      }
      // Also covers deep links to instance details and stale list data.
      const memberships = await currentMemberships(key).catch(() => undefined);
      const members = memberships?.byRelease.get(key);
      if (members?.length) {
        throw new Error(t("uninstall.fleetMember", { names: members.map(({ fleet }) => fleet.metadata.name).join(", ") }));
      }
      if (!memberships?.complete && warnedTarget !== key) {
        setWarnedTarget(key);
        throw new Error(t("uninstall.fleetUnknown"));
      }
      return deployApi.uninstall(x.namespace, x.release);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["deployments"] }),
  });

  return (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={(o) => {
        if (o) return;
        onClose();
        run.reset();
        setWarnedTarget(undefined);
        setPlanError("");
      }}
      title={t("uninstall.title")}
      description={t("uninstall.description")}
      action={t("actions.uninstall")}
      tone="destructive"
      items={target ? [{ name: target.release, id: target.release }] : []}
      error={run.error?.message ?? (planError || undefined)}
      loading={run.isPending}
      onConfirm={async () => {
        if (!target) return;
        const r = await run.mutateAsync(target);
        if (r.planError) {
          setPlanError(t("uninstall.planError", { error: r.planError }));
          throw new Error(r.planError);
        }
        onDone?.();
      }}
    />
  );
}
