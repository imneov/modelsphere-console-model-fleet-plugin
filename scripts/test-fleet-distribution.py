#!/usr/bin/env python3
"""Send requests through a local Cilium SSH tunnel; optionally compare SGLang member counters."""

import argparse
import base64
import concurrent.futures
import http.client
import json
import socket
import subprocess
import uuid
from collections import Counter
from contextlib import closing
from urllib.parse import urlsplit


def conditions_current(obj, *types):
    generation = obj["metadata"]["generation"]
    ready = {
        condition["type"]
        for condition in obj.get("status", {}).get("conditions", [])
        if condition["status"] == "True" and condition.get("observedGeneration") == generation
    }
    return all(condition_type in ready for condition_type in types)


def service_name(fleet):
    return fleet.get("spec", {}).get("modelName") or fleet["metadata"]["name"]


def resolve_fleet(fleets, name):
    matches = [
        fleet for fleet in fleets
        if service_name(fleet) == name or fleet["metadata"]["name"] == name
    ]
    if not matches:
        available = "、".join(sorted({service_name(fleet) for fleet in fleets})) or "无"
        raise RuntimeError(f"找不到服务 {name}。当前命名空间的服务名称：{available}。")
    if len(matches) > 1:
        resources = "、".join(sorted(fleet["metadata"]["name"] for fleet in matches))
        raise RuntimeError(f"服务名称 {name} 匹配多个 Fleet：{resources}。请用唯一的 Fleet 资源名指定测试对象。")
    return matches[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kubeconfig")
    parser.add_argument("--context")
    parser.add_argument("--server")
    parser.add_argument("--tls-server-name")
    parser.add_argument("--namespace", default="llm-route")
    parser.add_argument("--fleet", required=True, help="用户输入的服务名称（兼容 Fleet 资源名）")
    parser.add_argument("--consumer", required=True)
    parser.add_argument("--cilium-port", type=int, required=True, help="本机 SSH 转发到 Cilium 的端口")
    parser.add_argument("--requests", type=int, default=20)
    parser.add_argument("--max-tokens", type=int, default=96)
    parser.add_argument(
        "--smoke-test", action="store_true",
        help="仅验证网关请求与文本响应，适用于单成员或非 SGLang 服务",
    )
    args = parser.parse_args()
    if args.requests < 1 or args.max_tokens < 1:
        parser.error("--requests 和 --max-tokens 必须是正整数")
    if not 1 <= args.cilium_port <= 65535:
        parser.error("--cilium-port 必须在 1 到 65535 之间")
    try:
        with socket.create_connection(("127.0.0.1", args.cilium_port), timeout=3):
            pass
    except OSError as error:
        raise RuntimeError(f"连不上 127.0.0.1:{args.cilium_port}。请先启动 Cilium 的 SSH 隧道。") from error

    kubectl = ["kubectl"]
    for name in ("kubeconfig", "context", "server", "tls_server_name"):
        value = getattr(args, name)
        if value:
            kubectl.append(f"--{name.replace('_', '-')}={value}")

    def kube_output(*command):
        return subprocess.check_output(
            [*kubectl, "--request-timeout=8s", *command], text=True,
        )

    def get_object(namespace, kind, name):
        return json.loads(kube_output("-n", namespace, "get", kind, name, "-o", "json"))

    fleets = json.loads(kube_output("-n", args.namespace, "get", "modelfleets", "-o", "json"))
    fleet = resolve_fleet(fleets["items"], args.fleet)
    if not conditions_current(fleet, "GatewaySynced", "Ready"):
        raise RuntimeError("等 Fleet 的 GatewaySynced 和 Ready 都为 True 后再测试。")
    endpoint = urlsplit(fleet["status"].get("endpoint", ""))
    if (
        endpoint.scheme != "http" or not endpoint.hostname or endpoint.username is not None
        or endpoint.path.rstrip("/") != "/v1" or endpoint.query or endpoint.fragment
    ):
        raise RuntimeError("Fleet 需要一个 HTTP /v1 入口，才能通过 Cilium SSH 隧道测试。")
    gateway = fleet["spec"]["gateway"]
    consumer = get_object(args.namespace, "apiconsumer", args.consumer)
    consumer_spec = consumer["spec"]
    consumer_name = consumer_spec.get("consumerName", args.consumer)
    if consumer_name not in gateway["authConsumers"] and "*" not in gateway["authConsumers"]:
        raise RuntimeError(f"Fleet 的允许名单缺少消费者 {consumer_name}。")
    if consumer_spec["gateway"]["namespace"] != gateway["namespace"] or not conditions_current(consumer, "Programmed"):
        raise RuntimeError("测试消费者尚未同步到这个 Fleet 使用的 Higress。")

    members = {}
    for member in ([] if args.smoke_test else fleet["spec"]["members"]):
        if member.get("disabled"):
            continue
        route_ref = member["backend"]["modelRouteRef"]
        route_ns, route_name = route_ref.split("/", 1) if "/" in route_ref else (args.namespace, route_ref)
        route = get_object(route_ns, "modelroute", route_name)
        if not route["status"].get("ready") or route["status"].get("backends") != 1:
            raise RuntimeError(f"{route_ref} 需要一个就绪后端，才能通过 Service 读取可比计数。")
        discovery = route["spec"]["discovery"]
        service_ref = discovery.get("service", "")
        port = discovery.get("port")
        if not service_ref or not port:
            raise RuntimeError(f"{route_ref} 需要配置 discovery.service 和 discovery.port 才能读取成员计数。")
        service_ns, service_resource = service_ref.split("/", 1) if "/" in service_ref else (route_ns, service_ref)
        members[member["name"]] = (
            route_ref, member["hardware"]["model"],
            f"/api/v1/namespaces/{service_ns}/services/http:{service_resource}:{port}/proxy/metrics",
        )
    if not args.smoke_test and len(members) < 2:
        raise RuntimeError("验证跨成员分发至少需要两个启用成员。单成员请求验证请加 --smoke-test。")

    def member_counter(metric_path):
        metrics = kube_output("get", "--raw", metric_path)
        if "# TYPE sglang:http_requests_total counter" not in metrics:
            raise RuntimeError(f"SGLang 请求计数不可用。\n{metric_path}")
        return int(sum(
            float(line.rsplit("}", 1)[1].split()[0])
            for line in metrics.splitlines()
            if line.startswith("sglang:http_requests_total{")
            and 'endpoint="/v1/chat/completions"' in line
            and 'method="POST"' in line
        ))

    def read_counters():
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(members)) as pool:
            return dict(zip(members, pool.map(member_counter, (m[2] for m in members.values()))))

    secret = get_object(args.namespace, "secret", consumer_spec["credentialsSecretRef"])
    credentials = secret.get("data", {})
    if len(credentials) != 1:
        raise RuntimeError("测试消费者的 Secret 应包含一把 Key。")
    key = base64.b64decode(next(iter(credentials.values())), validate=True).decode().strip()
    if not key or any(character.isspace() for character in key):
        raise RuntimeError("测试 Key 为空或格式无效。")

    model = service_name(fleet)
    body = json.dumps({
        "model": model,
        "messages": [{"role": "user", "content": "Reply with OK only. /no_think"}],
        "max_tokens": args.max_tokens,
        "temperature": 0,
        "stream": False,
    }).encode()
    statuses = Counter()
    replies = 0
    response_diagnosed = False
    before = {} if args.smoke_test else read_counters()
    if args.smoke_test:
        print("请求验证模式：检查 HTTP 状态和最终文本响应。", flush=True)
    print(
        f"通过 SSH 隧道 127.0.0.1:{args.cilium_port} 测试 Cilium 入口 {endpoint.geturl()}，"
        f"服务名称 {model}，共 {args.requests} 条请求", flush=True,
    )
    for index in range(1, args.requests + 1):
        try:
            with closing(http.client.HTTPConnection("127.0.0.1", args.cilium_port, timeout=40)) as connection:
                connection.request("POST", "/v1/chat/completions", body=body, headers={
                    "Host": endpoint.netloc,
                    "Authorization": "Bearer " + key,
                    "Content-Type": "application/json",
                    "X-Session-Id": "fleet-check-" + uuid.uuid4().hex,
                })
                with connection.getresponse() as response:
                    code = str(response.status)
                    if code == "200":
                        payload = json.load(response)
                        choices = payload.get("choices") or []
                        message = (choices[0].get("message") or {}) if choices else {}
                        content = message.get("content")
                        if isinstance(content, str) and content.strip():
                            replies += 1
                        elif not response_diagnosed:
                            reasoning = message.get("reasoning_content") or message.get("reasoning")
                            diagnostic = {
                                "response_fields": list(payload),
                                "choices_count": len(choices),
                                "finish_reason": choices[0].get("finish_reason") if choices else None,
                                "message_fields": list(message),
                                "content_type": type(content).__name__,
                                "content_chars": len(content) if isinstance(content, str) else None,
                                "reasoning_chars": len(reasoning) if isinstance(reasoning, str) else None,
                                "usage": payload.get("usage"),
                                "error": payload.get("error"),
                            }
                            detail = json.dumps(diagnostic, ensure_ascii=False).replace(key, "[REDACTED]")
                            print(f"首条缺少最终文本的响应诊断：{detail[:2048]}", flush=True)
                            response_diagnosed = True
                    else:
                        detail = response.read(4096).decode("utf-8", errors="replace")
                        detail = detail.replace(key, "[REDACTED]")[:2048]
                        authentication = response.getheader("WWW-Authenticate")
                        print(
                            f"失败响应诊断：HTTP {code}，WWW-Authenticate={authentication!r}，"
                            f"body={detail!r}", flush=True,
                        )
        except (OSError, http.client.HTTPException) as error:
            code = type(error).__name__
        except (ValueError, TypeError, AttributeError):
            code = "响应格式错误"
        statuses[code] += 1
        print(f"请求 {index}/{args.requests}  {code}", flush=True)
        if code in ("401", "403") or not code.isdecimal():
            break
    if args.smoke_test:
        print(f"HTTP/错误计数 {dict(statuses)}，含最终文本的响应 {replies} 条")
        if statuses["200"] == args.requests and replies == args.requests:
            print("请求验证通过，所有请求均成功并返回最终文本。")
            return 0
        print("请求验证未通过，请核对响应状态和最终文本响应。")
        return 1
    after = read_counters()

    deltas = {name: after[name] - before[name] for name in members}
    print("\n成员\tGPU\t路由\t测试前\t测试后\t增量")
    for name, (route, hardware, _) in members.items():
        print(f"{name}\t{hardware}\t{route}\t{before[name]}\t{after[name]}\t{deltas[name]:+d}")
    print(f"HTTP/错误计数 {dict(statuses)}，含最终文本的响应 {replies} 条")
    if statuses["200"] == args.requests and sum(deltas.values()) == args.requests and all(n > 0 for n in deltas.values()):
        print("分流验证通过，所有成员的计数都增加，增量之和与请求数一致。")
        return 0
    print("分流验证未通过，请核对响应状态、成员计数和同一时间内的其他请求。")
    return 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (RuntimeError, OSError, ValueError, subprocess.CalledProcessError) as error:
        raise SystemExit(f"测试失败。{error}")
