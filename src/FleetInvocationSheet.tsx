import { useEffect, useState } from "react";
import { ExternalLink, FlaskConical, KeyRound, Wrench } from "lucide-react";
import { Link, useNavigate } from "react-router";
import {
  Alert, AlertDescription, Button, CodeBlock, CopyButton, LoadingBlock,
  Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle,
} from "@modelsphere/ui";
import { ApiError, formatApiError, type Fleet } from "./api";
import { invocationCurl } from "./invocationExample";
import type { FleetRef, InvocationAccess, InvocationInfo, InvocationScope } from "./modelAccess";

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

function buildSnippet(
  lang: CodeLang,
  endpoint: string,
  model: string,
  opts?: { apiKeyExpr?: { python: string; node: string }; curlOverride?: string },
): { code: string; language: string } {
  const sampleMessage = "你好，请介绍一下你自己。";
  if (lang === "python") {
    return {
      language: "python",
      code: [
        ...(opts?.apiKeyExpr ? ["import os"] : []),
        "from openai import OpenAI",
        "",
        "client = OpenAI(",
        `    base_url=${JSON.stringify(endpoint)},`,
        `    api_key=${opts?.apiKeyExpr ? opts.apiKeyExpr.python : '"<API_KEY>"'},`,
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
        `  apiKey: ${opts?.apiKeyExpr ? opts.apiKeyExpr.node : '"<API_KEY>"'},`,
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
  if (opts?.curlOverride !== undefined) {
    return { language: "shell", code: opts.curlOverride };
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
  scope?: InvocationScope;
  withdrawn?: boolean;
  ready?: boolean;
  playgroundUrl?: string;
  detailPath?: string;
  apiKeysPath?: string;
  onClose: () => void;
}

export function FleetInvocationSheet({
  fleet,
  scope,
  withdrawn = false,
  ready = true,
  playgroundUrl,
  detailPath,
  apiKeysPath = "/api-keys",
  onClose,
}: FleetInvocationSheetProps) {
  const navigate = useNavigate();
  const go = (path: string) => {
    onClose();
    navigate(path);
  };

  const ref: FleetRef | undefined = scope
    ? { site: scope.site, namespace: fleet.metadata.namespace, name: fleet.metadata.name, uid: fleet.metadata.uid }
    : undefined;

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }} dismissible>
      <SheetContent side="right" size="md" className="fleet:gap-0">
        <SheetHeader className="fleet:border-b fleet:border-border">
          <SheetTitle>调用示例</SheetTitle>
        </SheetHeader>
        <SheetBody className="fleet:space-y-5 fleet:p-4">
          <StatusBanner withdrawn={withdrawn} ready={ready} detailPath={detailPath} onNavigate={go} />
          {scope && ref ? (
            // Discard the previous account's key list when the host or Fleet changes.
            <ScopedInvocationBody
              key={JSON.stringify([scope.account, ref])}
              api={scope.api}
              fleet={ref}
              ready={ready}
              playgroundUrl={playgroundUrl}
              onNavigate={go}
            />
          ) : (
            <FallbackInvocationBody
              fleet={fleet}
              withdrawn={withdrawn}
              ready={ready}
              playgroundUrl={playgroundUrl}
              apiKeysPath={apiKeysPath}
              onNavigate={go}
            />
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

function StatusBanner({
  withdrawn,
  ready,
  detailPath,
  onNavigate,
}: {
  withdrawn: boolean;
  ready: boolean;
  detailPath?: string;
  onNavigate: (path: string) => void;
}) {
  if (withdrawn) {
    return (
      <Alert>
        <AlertDescription className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
          <span>模型服务已关闭，恢复后可正常调用。</span>
          {detailPath && (
            <Button type="button" variant="outline" size="sm" onClick={() => onNavigate(detailPath)}>
              <Wrench className="fleet:size-3.5" aria-hidden />
              查看部署详情
            </Button>
          )}
        </AlertDescription>
      </Alert>
    );
  }
  if (!ready) {
    return (
      <Alert variant="warning">
        <AlertDescription className="fleet:flex fleet:flex-wrap fleet:items-center fleet:justify-between fleet:gap-2">
          <span>该模型服务当前尚未就绪，直接调用会失败（503）。请先检查实例调度与运行事件。</span>
          {detailPath && (
            <Button type="button" variant="outline" size="sm" onClick={() => onNavigate(detailPath)}>
              <Wrench className="fleet:size-3.5" aria-hidden />
              查看部署与排障
            </Button>
          )}
        </AlertDescription>
      </Alert>
    );
  }
  return null;
}

function ScopedInvocationBody({
  api,
  fleet: { site, namespace, name, uid },
  ready,
  playgroundUrl,
  onNavigate,
}: {
  api: InvocationAccess;
  fleet: FleetRef;
  ready: boolean;
  playgroundUrl?: string;
  onNavigate: (path: string) => void;
}) {
  const [data, setData] = useState<InvocationInfo>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [lang, setLang] = useState<CodeLang>("curl");

  useEffect(() => {
    const request = new AbortController();
    setData(undefined);
    setError("");
    api.getInvocation({ site, namespace, name, uid }, request.signal).then((result) => {
      if (!request.signal.aborted) setData(result);
    }, (reason: unknown) => {
      if (!request.signal.aborted) {
        setError(reason instanceof ApiError && reason.status === 404
          ? "当前账号无法为此模型池选择 API Key。"
          : formatApiError(reason, "无法读取调用信息。"));
      }
    });
    return () => request.abort();
  }, [api, site, namespace, name, uid, reload]);

  if (error) {
    return (
      <>
        <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
        <Button variant="outline" onClick={() => setReload((value) => value + 1)}>重试</Button>
      </>
    );
  }
  if (!data) return <LoadingBlock />;

  const curl = invocationCurl(data);
  const snippet = curl
    ? buildSnippet(lang, data.baseURL, data.defaultName, {
        curlOverride: curl,
        apiKeyExpr: { python: 'os.environ["MODELSPHERE_API_KEY"]', node: "process.env.MODELSPHERE_API_KEY" },
      })
    : undefined;

  return (
    <>
      {playgroundUrl && ready && (
        <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-2">
          <Button type="button" variant="default" size="sm" onClick={() => onNavigate(playgroundUrl)}>
            <FlaskConical className="fleet:size-3.5" aria-hidden />
            去 Playground 试跑
          </Button>
        </div>
      )}
      <CopyField label="Console API 地址" value={data.baseURL} />
      <CopyField label="默认调用名" value={data.defaultName} />
      {data.keys.length ? (
        <div className="fleet:space-y-2">
          <p className="fleet:text-sm fleet:font-medium">可调用此模型池的 API Key</p>
          <ul className="fleet:space-y-1">
            {data.keys.map((key) => (
              <li key={key.id}>{key.name} <code>{key.masked}</code></li>
            ))}
          </ul>
        </div>
      ) : (
        <Alert><AlertDescription>尚无可调用此模型池的 API Key。请新建 Key 或修改已有 Key 的范围。</AlertDescription></Alert>
      )}
      {snippet && <SnippetTabs lang={lang} setLang={setLang} snippet={snippet} />}
      <p className="fleet:text-xs fleet:text-muted-foreground">
        {data.keys.length > 0 && "将其中一把 Key 的密钥值设为环境变量 MODELSPHERE_API_KEY。"}{" "}
        {data.managementPath && <Link className="fleet:text-primary fleet:hover:underline" to={data.managementPath}>管理 API Key</Link>}
      </p>
    </>
  );
}

function FallbackInvocationBody({
  fleet,
  withdrawn,
  ready,
  playgroundUrl,
  apiKeysPath,
  onNavigate,
}: {
  fleet: Fleet;
  withdrawn: boolean;
  ready: boolean;
  playgroundUrl?: string;
  apiKeysPath: string;
  onNavigate: (path: string) => void;
}) {
  const [lang, setLang] = useState<CodeLang>("curl");
  const internalEndpoint = withdrawn ? undefined : fleet.status?.endpoint?.trim().replace(/\/+$/, "");
  const endpoint = withdrawn ? undefined : consoleOpenAIEndpoint(internalEndpoint);
  const model = fleet.spec.modelName?.trim() || fleet.metadata.name;
  const snippet = endpoint ? buildSnippet(lang, endpoint, model) : undefined;
  const showInternalGateway = Boolean(internalEndpoint && endpoint && internalEndpoint !== endpoint);

  if (!endpoint || !snippet) {
    return withdrawn ? null : (
      <Alert><AlertDescription>暂未获取到模型服务的访问地址。</AlertDescription></Alert>
    );
  }

  return (
    <>
      <div className="fleet:flex fleet:flex-wrap fleet:items-center fleet:gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => onNavigate(apiKeysPath)}>
          <KeyRound className="fleet:size-3.5" aria-hidden />
          获取 / 管理 API 密钥
          <ExternalLink className="fleet:size-3 fleet:text-muted-foreground" aria-hidden />
        </Button>
        {playgroundUrl && ready && (
          <Button type="button" variant="default" size="sm" onClick={() => onNavigate(playgroundUrl)}>
            <FlaskConical className="fleet:size-3.5" aria-hidden />
            去 Playground 试跑
          </Button>
        )}
      </div>
      <CopyField label="API Base URL（OpenAI 兼容）" value={endpoint} copyLabel="复制访问地址" />
      <CopyField label="模型名称（model 参数）" value={model} copyLabel="复制模型名称" />
      <div className="fleet:space-y-2">
        <SnippetTabs lang={lang} setLang={setLang} snippet={snippet} />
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
  );
}

function SnippetTabs({
  lang,
  setLang,
  snippet,
}: {
  lang: CodeLang;
  setLang: (lang: CodeLang) => void;
  snippet: { code: string; language: string };
}) {
  return (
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
    </div>
  );
}

function CopyField({ label, value, copyLabel }: { label: string; value: string; copyLabel?: string }) {
  return (
    <div className="fleet:space-y-2">
      <p className="fleet:text-sm fleet:font-medium">{label}</p>
      <div className="fleet:flex fleet:items-center fleet:gap-2 fleet:rounded-md fleet:border fleet:border-border fleet:bg-muted/30 fleet:p-3">
        <code className="fleet:min-w-0 fleet:flex-1 fleet:break-all fleet:text-xs">{value}</code>
        <CopyButton text={value} aria-label={copyLabel ?? `复制${label}`} />
      </div>
    </div>
  );
}
