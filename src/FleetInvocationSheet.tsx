import {
  Alert, AlertDescription, CodeBlock, CopyButton,
  Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle,
} from "@modelsphere/ui";
import type { Fleet } from "./api";

function shellQuote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function FleetInvocationSheet({ fleet, withdrawn, onClose }: { fleet: Fleet; withdrawn: boolean; onClose: () => void }) {
  const endpoint = withdrawn ? undefined : fleet.status?.endpoint?.trim().replace(/\/+$/, "");
  const model = fleet.spec.modelName?.trim() || fleet.metadata.name;
  // Fleet endpoints already include /v1.
  const curl = endpoint ? [
    `curl ${shellQuote(`${endpoint}/chat/completions`)} \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -H 'Authorization: Bearer <API_KEY>' \\`,
    `  -d ${shellQuote(JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] }, null, 2))}`,
  ].join("\n") : "";

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }} dismissible>
      <SheetContent side="right" size="md" className="fleet:gap-0">
        <SheetHeader className="fleet:border-b fleet:border-border">
          <SheetTitle>调用示例</SheetTitle>
        </SheetHeader>
        <SheetBody className="fleet:space-y-5 fleet:p-4">
          {endpoint ? <>
            <div className="fleet:space-y-2">
              <p className="fleet:text-sm fleet:font-medium">访问地址</p>
              <div className="fleet:flex fleet:items-center fleet:gap-2 fleet:rounded-md fleet:border fleet:border-border fleet:bg-muted/30 fleet:p-3">
                <code className="fleet:min-w-0 fleet:flex-1 fleet:break-all fleet:text-xs">{endpoint}</code>
                <CopyButton text={endpoint} aria-label="复制访问地址" />
              </div>
            </div>
            <div className="fleet:space-y-2">
              <p className="fleet:text-sm fleet:font-medium">模型名称</p>
              <div className="fleet:flex fleet:items-center fleet:gap-2 fleet:rounded-md fleet:border fleet:border-border fleet:bg-muted/30 fleet:p-3">
                <code className="fleet:min-w-0 fleet:flex-1 fleet:break-all fleet:text-xs">{model}</code>
                <CopyButton text={model} aria-label="复制模型名称" />
              </div>
            </div>
            <div className="fleet:space-y-2">
              <div className="fleet:flex fleet:items-center fleet:justify-between fleet:gap-2">
                <p className="fleet:text-sm fleet:font-medium">cURL 示例</p>
                <CopyButton text={curl} aria-label="复制调用示例" />
              </div>
              <CodeBlock value={curl} language="shell" toolbar={false} maxHeight="none" />
              <p className="fleet:text-xs fleet:text-muted-foreground">将 &lt;API_KEY&gt; 替换为通过 Secret 和 APIConsumer 签发的密钥。</p>
            </div>
          </> : <Alert>
            <AlertDescription>{withdrawn ? "服务入口已撤回，开机并发布入口后可查看调用示例。" : "暂未获取到访问地址，入口发布后可查看调用示例。"}</AlertDescription>
          </Alert>}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
