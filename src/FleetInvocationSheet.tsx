import { useEffect, useState } from "react";
import { Link } from "react-router";
import {
  Alert, AlertDescription, Button, CodeBlock, CopyButton, LoadingBlock,
  Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle,
} from "@modelsphere/ui";
import { ApiError, formatApiError, type Fleet } from "./api";
import { invocationCurl } from "./invocationExample";
import type { FleetRef, InvocationAccess, InvocationInfo, InvocationScope } from "./modelAccess";

export function FleetInvocationSheet({ fleet, scope, onClose }: {
  fleet: Fleet["metadata"];
  scope: InvocationScope;
  onClose: () => void;
}) {
  const { namespace, name, uid } = fleet;
  const ref = { site: scope.site, namespace, name, uid };
  // Discard the previous account’s key list when the host or Fleet changes.
  return <InvocationSheet key={JSON.stringify([scope.account, ref])} api={scope.api} fleet={ref} onClose={onClose} />;
}

function InvocationSheet({ api, fleet: { site, namespace, name, uid }, onClose }: {
  api: InvocationAccess;
  fleet: FleetRef;
  onClose: () => void;
}) {
  const [data, setData] = useState<InvocationInfo>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const request = new AbortController();
    setData(undefined);
    setError("");
    api.getInvocation({ site, namespace, name, uid }, request.signal).then((result) => {
      if (!request.signal.aborted) setData(result);
    }, (reason: unknown) => {
      if (!request.signal.aborted) setError(reason instanceof ApiError && reason.status === 404
        ? "当前账号无法为此模型池选择 API Key。" : formatApiError(reason, "无法读取调用信息。"));
    });
    return () => request.abort();
  }, [api, site, namespace, name, uid, reload]);

  const curl = data ? invocationCurl(data) : "";

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }} dismissible>
      <SheetContent side="right" size="md" className="fleet:gap-0">
        <SheetHeader className="fleet:border-b fleet:border-border">
          <SheetTitle>调用示例</SheetTitle>
        </SheetHeader>
        <SheetBody className="fleet:space-y-5 fleet:p-4">
          {error ? <>
            <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
            <Button variant="outline" onClick={() => setReload((value) => value + 1)}>重试</Button>
          </> : !data ? <LoadingBlock /> : <>
            <CopyField label="Console API 地址" value={data.baseURL} />
            <CopyField label="默认调用名" value={data.defaultName} />
            {data.keys.length ? (
              <div className="fleet:space-y-2">
                <p className="fleet:text-sm fleet:font-medium">可调用此模型池的 API Key</p>
                <ul className="fleet:space-y-1">{data.keys.map((key) => (
                  <li key={key.id}>{key.name} <code>{key.masked}</code></li>
                ))}</ul>
              </div>
            ) : <Alert><AlertDescription>尚无可调用此模型池的 API Key。请新建 Key 或修改已有 Key 的范围。</AlertDescription></Alert>}
            {curl && <div className="fleet:space-y-2">
              <div className="fleet:flex fleet:items-center fleet:justify-between fleet:gap-2">
                <p className="fleet:text-sm fleet:font-medium">cURL 示例</p>
                <CopyButton text={curl} aria-label="复制调用示例" />
              </div>
              <CodeBlock value={curl} language="shell" toolbar={false} maxHeight="none" />
            </div>}
            <p className="fleet:text-xs fleet:text-muted-foreground">
              {data.keys.length > 0 && "将其中一把 Key 的密钥值设为环境变量 MODELSPHERE_API_KEY。"}{" "}
              {data.managementPath && <Link className="fleet:text-primary fleet:hover:underline" to={data.managementPath}>管理 API Key</Link>}
            </p>
          </>}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  return <div className="fleet:space-y-2">
    <p className="fleet:text-sm fleet:font-medium">{label}</p>
    <div className="fleet:flex fleet:items-center fleet:gap-2 fleet:rounded-md fleet:border fleet:border-border fleet:bg-muted/30 fleet:p-3">
      <code className="fleet:min-w-0 fleet:flex-1 fleet:break-all fleet:text-xs">{value}</code>
      <CopyButton text={value} aria-label={`复制${label}`} />
    </div>
  </div>;
}
