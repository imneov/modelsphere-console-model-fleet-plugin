#!/usr/bin/env python3
"""Verify a persisted Fleet creation receipt before adopting its namespace."""
import argparse
import json
import re
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name")
    parser.add_argument("--fleet-namespace", default="llm-route")
    parser.add_argument("--owner", required=True, help="plugin namespace/fleetd ServiceAccount")
    parser.add_argument("--kubeconfig")
    parser.add_argument("--server")
    parser.add_argument("--tls-server-name")
    parser.add_argument("--apply", action="store_true", help="apply the verified ownership marker; default is dry-run")
    args = parser.parse_args()
    k = ["kubectl", "--request-timeout=20s"]
    for flag in ("kubeconfig", "server", "tls-server-name"):
        value = getattr(args, flag.replace("-", "_"))
        if value:
            k += ["--" + flag, value]

    def read(*cmd):
        return json.loads(subprocess.check_output(k + list(cmd), text=True))

    fleet = read("get", "modelfleet", args.name, "-n", args.fleet_namespace, "-o", "json")
    ns = read("get", "namespace", args.name, "-o", "json")
    fm, nm = fleet["metadata"], ns["metadata"]
    receipt = json.loads(fm["annotations"]["console.modelsphere.dev/fleet-creation"])
    request = receipt["request"]
    claim_key = "console.modelsphere.dev/fleet-namespace-claim"
    owner_key = "console.modelsphere.dev/fleet-access-owner"
    claim = receipt["namespaceClaim"]
    assert re.fullmatch(r"[a-f0-9]{64}", claim), "invalid creation claim"
    assert len(args.owner.split("/")) == 2 and all(args.owner.split("/")), "owner must be namespace/ServiceAccount"
    assert not nm.get("deletionTimestamp") and not fm.get("deletionTimestamp"), "object is terminating"
    assert args.name not in ("default", "kube-system", "llm-route", args.fleet_namespace, args.owner.split("/")[0]) and not args.name.startswith("kube-"), "protected namespace"
    assert request["name"] == args.name and request["members"] and receipt["operationId"], "invalid creation receipt"
    assert all(m["namespace"] == args.name for m in request["members"]), "shared/external member namespace"
    assert receipt["managedNamespaceUID"] == nm["uid"], "namespace UID changed"
    assert nm["annotations"][claim_key] == claim, "creation claim changed"
    assert nm["labels"]["app.kubernetes.io/managed-by"] == "console-inference-fleets", "namespace not managed by Fleet"
    assert nm["annotations"].get(owner_key) in (None, args.owner), "namespace belongs to another plugin"
    expected = {args.name + "/" + m["release"] for m in request["members"]}
    actual = {m["backend"]["modelRouteRef"] for m in fleet["spec"]["members"]}
    assert expected == actual, "Fleet member routes differ from creation receipt"
    patch = [
        {"op": "test", "path": "/metadata/uid", "value": nm["uid"]},
        {"op": "test", "path": "/metadata/resourceVersion", "value": nm["resourceVersion"]},
        {"op": "test", "path": "/metadata/annotations/console.modelsphere.dev~1fleet-namespace-claim", "value": claim},
        {"op": "add", "path": "/metadata/annotations/console.modelsphere.dev~1fleet-access-owner", "value": args.owner},
    ]
    if args.apply:
        subprocess.run(k + ["patch", "namespace", args.name, "--type=json", "-p", json.dumps(patch)], check=True)
    print(json.dumps({"namespace": args.name, "uid": nm["uid"], "owner": args.owner, "applied": args.apply}))


if __name__ == "__main__":
    main()
