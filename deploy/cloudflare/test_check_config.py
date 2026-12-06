import copy
import json
from pathlib import Path
import subprocess
import sys
import unittest

from check_config import InvalidConfig, check_config


ROOT = Path(__file__).resolve().parent
ORIGIN = json.loads((ROOT / "origin-config.example.json").read_text())
STAGING = json.loads((ROOT / "staging-config.json").read_text())


class ConfigPolicyTest(unittest.TestCase):
    def test_staging_has_no_origin(self):
        check_config(STAGING, "staging")
        with self.assertRaises(InvalidConfig):
            check_config(ORIGIN, "staging")

    def test_supported_exports(self):
        for value in (ORIGIN, ORIGIN["config"], {"success": True, "result": ORIGIN}):
            check_config(value, "origin")

    def test_rejects_broadened_or_unverified_origin(self):
        mutations = [
            lambda c: c["ingress"][0].update(hostname="*.worldjigsaw.com"),
            lambda c: c["ingress"][0].update(service="http://127.0.0.1:8080"),
            lambda c: c["ingress"][0].update(path="/api/.*"),
            lambda c: c["ingress"].append({"service": "http_status:404"}),
            lambda c: c["ingress"][-1].update(service="http://localhost:8080"),
            lambda c: c["ingress"][-1].update(hostname="other.example"),
            lambda c: c["ingress"][0]["originRequest"].update(noTLSVerify=True),
            lambda c: c["ingress"][0]["originRequest"].update(noTLSVerify=0),
            lambda c: c["ingress"][0]["originRequest"].update(originServerName="other.example"),
            lambda c: c["ingress"][0]["originRequest"].update(caPool="/tmp/untrusted.pem"),
            lambda c: c["ingress"][0]["originRequest"].update(httpHostHeader="worldjigsaw.com"),
            lambda c: c.update(originRequest={"noTLSVerify": True}),
            lambda c: c.update(**{"warp-routing": {"enabled": True}}),
            lambda c: c.update(**{"warp-routing": {"enabled": "false"}}),
            lambda c: c.update(**{"warp-routing": {"enabled": 0}}),
            lambda c: c.update(unknown={}),
        ]
        for mutation in mutations:
            with self.subTest(mutation=mutations.index(mutation)):
                value = copy.deepcopy(ORIGIN["config"])
                mutation(value)
                with self.assertRaises(InvalidConfig):
                    check_config(value, "origin")

    def test_malformed_shapes_and_api_errors(self):
        for value in ([], None, {"config": []}, {"ingress": None},
                      {"success": False, "result": ORIGIN},
                      {"success": True, "result": None}):
            with self.subTest(value=value), self.assertRaises(InvalidConfig):
                check_config(value, "origin")

    def test_cli_rejects_duplicate_keys_and_never_echoes_input(self):
        for raw in ('{"ingress":[],"ingress":[]}', 'private-token-not-json', 'x' * 262145):
            result = subprocess.run([sys.executable, str(ROOT / "check_config.py")],
                                    input=raw, capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 1)
            self.assertNotIn(raw[:100], result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
