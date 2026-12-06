#!/usr/bin/env python3
"""Check a Cloudflare Tunnel config export against this deployment's narrow policy.

Offline only: accepts JSON config, {config: ...}, or the GET API response on stdin.
Never accepts credentials or makes account changes. Unknown options fail closed.
"""

import argparse
import json
import sys


class InvalidConfig(ValueError):
    pass


def object_pairs(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise InvalidConfig("Duplicate JSON key; configuration must be unambiguous")
        value[key] = item
    return value


def check_config(document, mode):
    if not isinstance(document, dict):
        raise InvalidConfig("Expected a JSON object")
    if "result" in document:
        if document.get("success") is not True:
            raise InvalidConfig("Cloudflare response did not report success")
        document = document["result"]
        if not isinstance(document, dict) or "config" not in document:
            raise InvalidConfig("Cloudflare response has no configuration")
    config = document.get("config", document)
    if not isinstance(config, dict):
        raise InvalidConfig("Expected a configuration object")
    if set(config) - {"ingress", "originRequest", "warp-routing"}:
        raise InvalidConfig("Unreviewed configuration options; inspect before allowing")
    if config.get("originRequest", {}) != {}:
        raise InvalidConfig("Global origin overrides are not allowed")
    warp = config.get("warp-routing", {})
    if not isinstance(warp, dict) or set(warp) - {"enabled"}:
        raise InvalidConfig("Unreviewed private routing options")
    if warp.get("enabled", False) is not False:
        raise InvalidConfig("Private network routing must be disabled")
    ingress = config.get("ingress")
    expected_count = 1 if mode == "staging" else 2
    if not isinstance(ingress, list) or len(ingress) != expected_count:
        raise InvalidConfig("Unexpected number of ingress rules")
    if ingress[-1] != {"service": "http_status:404"}:
        raise InvalidConfig("Final rule must be an unconditional HTTP 404")
    if mode == "staging":
        return
    route = ingress[0]
    if not isinstance(route, dict) or set(route) != {"hostname", "service", "originRequest"}:
        raise InvalidConfig("Origin rule must contain only hostname, service and originRequest")
    if route["hostname"] != "worldjigsaw.com":
        raise InvalidConfig("Only the exact worldjigsaw.com hostname is allowed")
    if route["service"] != "unix+tls:/run/wj-origin/gateway.sock":
        raise InvalidConfig("Origin must use the reviewed TLS Unix socket")
    origin = route["originRequest"]
    if not isinstance(origin, dict) or set(origin) != {"originServerName", "caPool", "noTLSVerify"}:
        raise InvalidConfig("Unexpected origin settings; review Host, TLS and proxy changes")
    if origin["originServerName"] != "worldjigsaw.com":
        raise InvalidConfig("Origin certificate name must be worldjigsaw.com")
    if origin["caPool"] != "/run/wj-trust/origin.pem":
        raise InvalidConfig("Origin must use the mounted, verified trust bundle")
    if origin["noTLSVerify"] is not False:
        raise InvalidConfig("TLS certificate verification must remain enabled")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("staging", "origin"), default="staging")
    args = parser.parse_args()
    try:
        raw = sys.stdin.buffer.read(262145)
        if len(raw) > 262144:
            raise InvalidConfig("Configuration exceeds 256 KiB")
        check_config(json.loads(raw, object_pairs_hook=object_pairs), args.mode)
    except (InvalidConfig, ValueError, RecursionError):
        # Avoid echoing arbitrary input, which may contain misplaced credentials.
        print("FAIL: configuration does not match the reviewed policy; see README.md", file=sys.stderr)
        return 1
    print(f"PASS: {args.mode} ingress policy (offline). DNS, cache rules and running services are not checked.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
