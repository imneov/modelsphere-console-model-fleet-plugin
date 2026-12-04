import importlib.util
import json
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch


script = Path(__file__).resolve().parents[1] / "scripts" / "test-fleet-distribution.py"
spec = importlib.util.spec_from_file_location("fleet_distribution", script)
distribution = importlib.util.module_from_spec(spec)
spec.loader.exec_module(distribution)


def fleet(resource, service=None):
    return {"metadata": {"name": resource}, "spec": {"modelName": service}}


class FleetResolutionTests(unittest.TestCase):
    def test_user_service_name_resolves_generated_resource(self):
        target = fleet("qwen3-6-35b-a3b-d371aa31", "qwen3.6-35b-a3b")
        self.assertIs(distribution.resolve_fleet([target], "qwen3.6-35b-a3b"), target)
        self.assertEqual(distribution.service_name(target), "qwen3.6-35b-a3b")

    def test_existing_resource_name_remains_supported(self):
        target = fleet("internal-id", "public-service")
        self.assertIs(distribution.resolve_fleet([target], "internal-id"), target)
        self.assertEqual(distribution.service_name(target), "public-service")

    def test_legacy_fleet_uses_resource_name_as_invocation_name(self):
        target = fleet("legacy")
        self.assertIs(distribution.resolve_fleet([target], "legacy"), target)
        self.assertEqual(distribution.service_name(target), "legacy")

    def test_service_name_is_an_exact_match(self):
        with self.assertRaisesRegex(RuntimeError, "找不到服务"):
            distribution.resolve_fleet([fleet("internal-id", "Public.Service")], "public.service")

    def test_duplicate_service_names_require_explicit_resource(self):
        targets = [fleet("gateway-a", "shared"), fleet("gateway-b", "shared")]
        with self.assertRaisesRegex(RuntimeError, "匹配多个 Fleet"):
            distribution.resolve_fleet(targets, "shared")
        self.assertIs(distribution.resolve_fleet(targets, "gateway-b"), targets[1])

    def test_alias_resource_collision_does_not_select_wrong_service(self):
        with self.assertRaisesRegex(RuntimeError, "匹配多个 Fleet"):
            distribution.resolve_fleet([fleet("public", "other"), fleet("internal", "public")], "public")

    def test_missing_service_lists_available_user_names(self):
        with self.assertRaisesRegex(RuntimeError, "当前命名空间的服务名称：public"):
            distribution.resolve_fleet([fleet("internal", "public")], "missing")

    def test_empty_namespace_reports_no_services(self):
        with self.assertRaisesRegex(RuntimeError, "服务名称：无"):
            distribution.resolve_fleet([], "missing")


class SmokeTestTests(unittest.TestCase):
    def test_main_resolves_service_and_sends_original_invocation_name(self):
        target = fleet("qwen3-6-35b-a3b-d371aa31", "qwen3.6-35b-a3b")
        target["metadata"]["generation"] = 1
        target["spec"].update({
            "gateway": {"namespace": "higress-system", "authConsumers": ["tenant-a"]},
            "members": [{"name": "member-01"}],
        })
        target["status"] = {
            "endpoint": "http://gateway.example:32446/v1",
            "conditions": [
                {"type": name, "status": "True", "observedGeneration": 1}
                for name in ("GatewaySynced", "Ready")
            ],
        }
        consumer = {
            "metadata": {"generation": 1},
            "spec": {"gateway": {"namespace": "higress-system"}, "credentialsSecretRef": "test-key"},
            "status": {"conditions": [{"type": "Programmed", "status": "True", "observedGeneration": 1}]},
        }
        outputs = [json.dumps(obj) for obj in (
            {"items": [target]}, consumer, {"data": {"key": "dGVzdC1rZXk="}},
        )]
        connection = MagicMock()
        response = connection.getresponse.return_value.__enter__.return_value
        response.status = 200
        response.read.return_value = b'{"choices":[{"message":{"content":"OK"}}]}'
        argv = [
            str(script), "--fleet", "qwen3.6-35b-a3b", "--consumer", "tenant-a",
            "--cilium-port", "18191", "--requests", "1", "--smoke-test",
        ]
        with (
            patch("sys.argv", argv),
            patch.object(distribution.socket, "create_connection"),
            patch.object(distribution.subprocess, "check_output", side_effect=outputs) as kube,
            patch.object(distribution.http.client, "HTTPConnection", return_value=connection),
            patch("builtins.print"),
        ):
            self.assertEqual(distribution.main(), 0)
        self.assertEqual(kube.call_count, 3)
        request = connection.request.call_args
        self.assertEqual(request.args, ("POST", "/v1/chat/completions"))
        self.assertEqual(json.loads(request.kwargs["body"])["model"], "qwen3.6-35b-a3b")
        self.assertEqual(request.kwargs["headers"]["Host"], "gateway.example:32446")
        connection.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
