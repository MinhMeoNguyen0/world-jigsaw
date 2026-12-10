#!/usr/bin/env python3
"""Exercise the real gateway with disposable certificates, files and a Docker image.

Usage: python3 deploy/public-beta/tests/gateway-security.py [--docker /path/to/docker]
No application, existing container, database, DNS or real credential is used.
"""

import argparse
import base64
import gzip
import http.client
import io
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import tarfile
import tempfile
import time
import uuid


ROOT = Path(__file__).resolve().parents[3]
HOST = "gateway-test.invalid"
AUTH = "Basic " + base64.b64encode(b"rehearsal:fixture-only").decode()


def loopback_https_connection(host, port, context):
    connection = http.client.HTTPSConnection(host, port, context=context, timeout=5)

    def connect(address, timeout, source_address=None):
        return socket.create_connection(("127.0.0.1", address[1]), timeout, source_address)

    connection._create_connection = connect
    return connection


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--docker", default="docker")
    args = parser.parse_args()
    docker = [args.docker, "--context", "default"]
    image = "wj-gateway-security:" + uuid.uuid4().hex
    container = None

    def run(*arguments, **kwargs):
        return subprocess.run(docker + list(arguments), check=True, capture_output=True, **kwargs)

    with tempfile.TemporaryDirectory(prefix="wj-gateway-security-") as directory:
        fixture = Path(directory)
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt",
             "ec_paramgen_curve:P-256", "-noenc", "-days", "1", "-subj", f"/CN={HOST}",
             "-addext", f"subjectAltName=DNS:{HOST}", "-keyout", str(fixture / "key"),
             "-out", str(fixture / "cert")],
            check=True, capture_output=True,
        )
        password = subprocess.run(
            ["openssl", "passwd", "-apr1", "-stdin"], input=b"fixture-only\n",
            check=True, capture_output=True,
        ).stdout.strip()
        template = (ROOT / "deploy/public-beta/nginx.conf.template").read_bytes()
        script = b"console.log('fixture');\n"
        files = {
            "Dockerfile": (
                b"FROM nginx:stable-alpine\n"
                b"RUN rm -rf /usr/share/nginx/html && rm /etc/nginx/conf.d/default.conf\n"
                b"COPY root/ /\n"
            ),
            "root/etc/nginx/templates/default.conf.template": template,
            "root/run/secrets/cert": (fixture / "cert").read_bytes(),
            "root/run/secrets/key": (fixture / "key").read_bytes(),
            "root/run/secrets/internal_ca": (fixture / "cert").read_bytes(),
            "root/run/secrets/invites": b"rehearsal:" + password + b"\n",
            "root/usr/share/nginx/html/index.html": b"<!doctype html><title>Fixture</title>",
            "root/usr/share/nginx/html/original-landscape.svg": b"<svg></svg>",
            "root/usr/share/nginx/html/assets/index-12345678.js": script,
            "root/usr/share/nginx/html/assets/index-12345678.js.gz": gzip.compress(script),
        }
        # The files really exist: a 404 must come from the allowlist, not a missing file.
        denied = ["/.env", "/.git/config", "/services/backend/secret.txt",
                  "/assets/index-12345678.js.map", "/private-daily-art/catalog.json"]
        for path in denied:
            files["root/usr/share/nginx/html" + path] = b"MUST NOT BE SERVED"
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w") as tar:
            for name, data in files.items():
                info = tarfile.TarInfo(name)
                info.size, info.mode = len(data), 0o644
                tar.addfile(info, io.BytesIO(data))
        try:
            run("build", "-q", "-t", image, "-", input=archive.getvalue())
            container = run(
                "run", "-d", "--read-only", "--security-opt", "no-new-privileges:true",
                "--tmpfs", "/etc/nginx/conf.d:rw,noexec,nosuid,nodev,size=1m,mode=0755",
                "--tmpfs", "/var/cache/nginx:rw,noexec,nosuid,nodev,size=8m,mode=0755",
                "--tmpfs", "/var/run:rw,noexec,nosuid,nodev,size=1m,mode=0755",
                "--pids-limit", "64", "--ulimit", "core=0",
                "-p", "127.0.0.1::443", "-e", f"WJ_PUBLIC_HOST={HOST}",
                "-e", "NGINX_ENVSUBST_FILTER=^WJ_PUBLIC_HOST$", image,
            ).stdout.decode().strip()
            details = json.loads(run("inspect", container).stdout)[0]
            assert details["HostConfig"]["ReadonlyRootfs"]
            port = int(details["NetworkSettings"]["Ports"]["443/tcp"][0]["HostPort"])
            context = ssl.create_default_context(cafile=str(fixture / "cert"))

            def request(path="/", method="GET", headers=None, body=None, authenticated=True,
                        hostname=HOST):
                connection = loopback_https_connection(hostname, port, context)
                values = {"Host": HOST}
                if authenticated:
                    values["Authorization"] = AUTH
                values.update(headers or {})
                try:
                    connection.request(method, path, body=body, headers=values)
                    response = connection.getresponse()
                    return response.status, dict(response.getheaders()), response.read()
                finally:
                    connection.close()

            for attempt in range(40):
                try:
                    status, headers, body = request()
                    break
                except (OSError, http.client.HTTPException):
                    if attempt == 39:
                        raise
                    time.sleep(0.25)
            assert status == 200, (status, body)
            try:
                request(hostname="attacker.invalid")
            except ssl.SSLError:
                pass
            else:
                raise AssertionError("Gateway accepted an incorrect TLS hostname")
            assert headers["Cache-Control"] == "private, no-store"
            policy = headers["Content-Security-Policy"]
            directives = dict(
                (parts[0], parts[1:]) for directive in policy.split(";")
                if (parts := directive.split())
            )
            assert directives["style-src"] == ["'self'"]
            assert directives.get("font-src", directives["default-src"]) == ["'none'"]
            assert "script-src 'self'" in policy and "'unsafe-inline'" not in policy
            assert f"wss://{HOST}" in policy and "frame-ancestors 'none'" in policy
            assert headers["X-Content-Type-Options"] == "nosniff"
            assert headers["X-Frame-Options"] == "DENY"
            assert "camera=()" in headers["Permissions-Policy"]
            assert request(authenticated=False)[0] == 401
            assert request(headers={"Host": "attacker.invalid"})[0] == 421
            for path in denied + ["/actuator/health", "/api/v1/session/identity",
                                   "/api/v1/game/admin", "/api/v1/chat/identity", "/assets/"]:
                status, headers, body = request(path)
                assert status == 404, (path, status)
                assert b"MUST NOT BE SERVED" not in body
                assert headers["Cache-Control"] == "private, no-store"
            for path in ["/.%65nv", "/assets/../.env", "/assets/%2e%2e/.env"]:
                assert request(path)[0] in (400, 404), path
            status, headers, body = request("/assets/index-12345678.js", headers={"Accept-Encoding": "gzip"})
            assert status == 200 and gzip.decompress(body) == script
            assert headers["Cache-Control"] == "public, max-age=31536000, immutable"
            assert headers["Content-Security-Policy"] == policy
            assert request("/assets/missing-12345678.js")[1]["Cache-Control"] == "private, no-store"
            assert request("/assets/index-12345678.js", method="POST")[0] == 405
            assert request("/api/v1/game/current", method="POST")[0] == 404
            # Allowed API requests reach the missing upstream; no response may be cached.
            status, headers, _ = request("/api/v1/game/current")
            assert status == 502 and headers["Cache-Control"] == "private, no-store"
            assert request("/api/v1/session", method="POST", body=b"x" * 65537)[0] == 413
            print("PASS: readonly gateway boot, auth, Host, sensitive paths, traversal, methods, CSP, cache, gzip, body limit")
        except Exception:
            if container:
                print(run("logs", container).stderr.decode(), end="")
            raise
        finally:
            if container:
                run("rm", "-f", container)
            run("image", "rm", image)


if __name__ == "__main__":
    main()
