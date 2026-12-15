import { useState } from "react";
import { ExternalLink, FlaskConical, KeyRound, Wrench } from "lucide-react";
import { useNavigate } from "react-router";
import {
  Alert, AlertDescription, Button, CodeBlock, CopyButton,
  Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle,
} from "@modelsphere/ui";
import type { Fleet } from "./api";

type CodeLang = "curl" | "python" | "node";

function shellQuote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function consoleOpenAIEndpoint(fallback?: string): string | undefined {
  if (typeof window !== "undefined" && /^https?:\/\//i.test(window.location.origin)) {
    return `${window.location.origin.replace(/\/+$/, "")}/v1`;
  }
  const clean = fallback?.trim().replace(/\/+$/, "");
  return clean || undefined;
}

function buildSnippet(lang: CodeLang, endpoint: string, model: string): { code: string; language: string } {
  const sampleMessage = "你好，请介绍一下你自己。";
  if (lang === "python") {
    return {
      language: "python",
      code: [
        "from openai import OpenAI",
        "",
        "client = OpenAI(",
        `    base_url=${JSON.stringify(endpoint)},`,
        '    api_key="<API_KEY>",',
        ")",
        "",
        "resp = client.chat.completions.create(",
        `    model=${JSON.stringify(model)},`,
        `    messages=[{"role": "user", "content": ${JSON.stringify(sampleMessage)}}],`,
        ")",
        "print(resp.choices[0].message.content)",
      ].join("\n"),
    };
  }
  if (lang === "node") {
    return {
      language: "javascript",
      code: [
        'import OpenAI from "openai";',
        "",
        "const client = new OpenAI({",
        `  baseURL: ${JSON.stringify(endpoint)},`,
        '  apiKey: "<API_KEY>",',
        "});",
        "",
        "const resp = await client.chat.completions.create({",
        `  model: ${JSON.stringify(model)},`,
        `  messages: [{ role: "user", content: ${JSON.stringify(sampleMessage)} }],`,
        "});",
        "console.log(resp.choices[0].message.content);",
      ].join("\n"),
    };
  }
  return {
    language: "shell",
    code: [
      `curl ${shellQuote(`${endpoint}/chat/completions`)} \\`,
      `  -H 'Content-Type: application/json' \\`,
      `  -H 'Authorization: Bearer <API_KEY>' \\`,
      `  -d ${shellQuote(JSON.stringify({ model, messages: [{ role: "user", content: sampleMessage }] }, null, 2))}`,
    ].join("\n"),
  };
}

export interface FleetInvocationSheetProps {
  fleet: Fleet;
  withdrawn: boolean;
  ready?: boolean;
  playgroundUrl?: string;
  detailPath?: string;
  apiKeysPath?: string;
  onClose: () => void;
}

export function FleetInvocationSheet({
  fleet,
  withdrawn,
  ready = true,
  playgroundUrl,
  detailPath,
  apiKeysPath = "/api-keys",
  onClose,
}: FleetInvocationSheetProps) {
  const navigate = useNavigate();
  const [lang, setLang] = useState<CodeLang>("curl");
  const internalEndpoint = withdrawn ? undefined : fleet.status?.endpoint?.trim().replace(/\/+$/, "");
  const endpoint = withdrawn ? undefined : consoleOpenAIEndpoint(internalEndpoint);
  const model = fleet.spec.modelName?.trim() || fleet.metadata.name;
  const snippet = endpoint ? buildSnippet(lang, endpoint, model) : undefined;
  const showInternalGateway = Boolean(internalEndpoint && endpoint && internalEndpoint !== endpoint);

  const go = (path: string) => {
    onClose();
    navigate(path);
  };

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }} dismissible>
      <SheetContent side="right" size="md" className="fleet:gap-0">
        <SheetHeader className="fleet:border-b fleet:border-border">
          <SheetTitle>调用示例</SheetTitle>
        </SheetHeader>
        <SheetBody className="fleet:space-y-5 fleet:p-4">
          {withdrawn ? (
            <Alert>
              <AlertDescription className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
                <span>模型服务已关闭，恢复后可正常调用。</span>
                {detailPath && (
                  <Button type="button" variant="outline" size="sm" onClick={() => go(detailPath)}>
                    <Wrench className="fleet:size-3.5" aria-hidden />
                    查看部署详情
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          ) : !ready ? (
            <Alert variant="warning">
              <AlertDescription className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
                <span>该模型服务当前尚未就绪，直接调用会失败（503）。请先检查实例调度与运行事件。</span>
                {detailPath && (
                  <Button type="button" variant="outline" size="sm" onClick={() => go(detailPath)}>
                    <Wrench className="fleet:size-3.5" aria-hidden />
                    查看部署与排障
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          ) : null}

          {endpoint && snippet ? (
            <>
              <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => go(apiKeysPath)}>
                  <KeyRound className="fleet:size-3.5" aria-hidden />
                  获取 / 管理 API 密钥
                  <ExternalLink className="fleet:size-3 fleet:text-muted-foreground" aria-hidden />
                </Button>
                {playgroundUrl && ready && (
                  <Button type="button" variant="default" size="sm" onClick={() => go(playgroundUrl)}>
                    <FlaskConical className="fleet:size-3.5" aria-hidden />
                    去 Playground 试跑
                  </Button>
                )}
              </div>

              <div className="fleet:space-y-2">
                <p className="fleet:text-sm fleet:font-medium">API Base URL（OpenAI 兼容）</p>
                <div className="fleet:flex fleet:items-center fleet:gap-2 fleet:rounded-md fleet:border fleet:border-border fleet:bg-muted/30 fleet:p-3">
                  <code className="fleet:min-w-0 fleet:flex-1 fleet:break-all fleet:text-xs">{endpoint}</code>
                  <CopyButton text={endpoint} aria-label="复制访问地址" />
                </div>
              </div>

              <div className="fleet:space-y-2">
                <p className="fleet:text-sm fleet:font-medium">模型名称（model 参数）</p>
                <div className="fleet:flex fleet:items-center fleet:gap-2 fleet:rounded-md fleet:border fleet:border-border fleet:bg-muted/30 fleet:p-3">
                  <code className="fleet:min-w-0 fleet:flex-1 fleet:break-all fleet:text-xs">{model}</code>
                  <CopyButton text={model} aria-label="复制模型名称" />
                </div>
              </div>

              <div className="fleet:space-y-2">
                <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
                  <div
                    role="tablist"
                    aria-label="代码示例语言"
                    className="fleet:inline-flex fleet:items-center fleet:gap-1 fleet:rounded-md fleet:border fleet:border-border fleet:bg-muted/40 fleet:p-0.5"
                  >
                    {([
                      ["curl", "cURL"],
                      ["python", "Python"],
                      ["node", "Node.js"],
                    ] as const).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={lang === key}
                        onClick={() => setLang(key)}
                        className={`fleet:rounded fleet:px-2.5 fleet:py-1 fleet:text-xs fleet:font-medium fleet:transition-colors ${
                          lang === key
                            ? "fleet:bg-background fleet:text-foreground fleet:shadow-xs"
                            : "fleet:text-muted-foreground fleet:hover:text-foreground"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <CopyButton text={snippet.code} aria-label="复制调用示例" />
                </div>
                <CodeBlock value={snippet.code} language={snippet.language} toolbar={false} maxHeight="none" />
                <p className="fleet:text-xs fleet:text-muted-foreground">
                  将 <code>&lt;API_KEY&gt;</code> 替换为在「访问控制 → API 密钥」创建的平台密钥（<code>ms_...</code>）。
                </p>
              </div>

              {showInternalGateway && (
                <details className="fleet:rounded-md fleet:border fleet:border-border fleet:bg-muted/20 fleet:p-3 fleet:text-xs">
                  <summary className="fleet:cursor-pointer fleet:font-medium fleet:text-muted-foreground">
                    高级：集群内推理网关直连地址（需 APIConsumer 密钥）
                  </summary>
                  <div className="fleet:mt-2 fleet:space-y-2">
                    <div className="fleet:flex fleet:items-center fleet:gap-2 fleet:rounded fleet:border fleet:border-border fleet:bg-background fleet:p-2">
                      <code className="fleet:min-w-0 fleet:flex-1 fleet:break-all">{internalEndpoint}</code>
                      <CopyButton text={internalEndpoint!} aria-label="复制集群网关地址" />
                    </div>
                    <p className="fleet:text-muted-foreground">
                      此地址直连底层推理网关，仅接受通过 Secret 和 APIConsumer 签发的网关密钥，与 Console 的 <code>ms_...</code> API 密钥不通用。
                    </p>
                  </div>
                </details>
              )}
            </>
          ) : !withdrawn ? (
            <Alert>
              <AlertDescription>暂未获取到模型服务的访问地址。</AlertDescription>
            </Alert>
          ) : null}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
