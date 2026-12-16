import { Badge, FieldSelect, FloatingField } from "@modelsphere/ui";
import type { ApplyWith, LLMServiceInfo } from "@swiss/lib/api";
import { installMethod, type LLMSVCBlock } from "@swiss/lib/applyWith";
import { useT } from "@inferences/i18n";

export function LegacyBadge() {
  const t = useT();
  return <Badge variant="secondary">{t("deploy.fields.applyWithLegacy")}</Badge>;
}

export function InstallMethodLabel({ method }: { method: ApplyWith }) {
  const t = useT();
  return (
    <span className="inline-flex items-center gap-1.5">
      {t(`deploy.fields.applyWithMethod.${method}`)}
      {method === "helm" && <LegacyBadge />}
    </span>
  );
}

export function InstallMethodField({ method, llm, block, onChange }: {
  method: ApplyWith;
  llm?: LLMServiceInfo;
  block?: LLMSVCBlock;
  onChange: (method: ApplyWith) => void;
}) {
  const t = useT();
  const siteDefault = installMethod(undefined, llm, "v2");
  const defaultLabel = t("deploy.fields.applyWithDefault");
  return (
    <FloatingField label={t("deploy.fields.applyWith")} hint={block ? t(`deploy.fields.applyWithBlocked.${block}`) : t("deploy.fields.applyWithHint")}>
      <FieldSelect
        value={method}
        onValueChange={(x) => x && onChange(x as ApplyWith)}
        options={(["llmsvc", "helm"] as const).map((m) => ({
          value: m,
          label: t(`deploy.fields.applyWithMethod.${m}`),
          description: t(`deploy.fields.applyWithDesc.${m}`),
          badge: m === "helm" ? (
            <span className="inline-flex items-center gap-1.5">
              <LegacyBadge />
              {siteDefault === m && defaultLabel}
            </span>
          ) : siteDefault === m ? defaultLabel : undefined,
          disabled: m === "llmsvc" && !!block,
        }))}
      />
    </FloatingField>
  );
}
