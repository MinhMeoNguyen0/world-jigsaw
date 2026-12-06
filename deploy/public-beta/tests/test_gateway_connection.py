from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import runpy
import ssl
import subprocess
import tempfile
from threading import Thread
import unittest


GatewayConnection = runpy.run_path(
    str(Path(__file__).with_name("gateway-security.py"))
)["GatewayConnection"]


class EchoHost(BaseHTTPRequestHandler):
    def do_GET(self):
        body = self.headers["Host"].encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


@contextmanager
def gateway():
    with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as directory:
        fixture = Path(directory)
        cert, key = fixture / "cert", fixture / "key"
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt",
             "ec_paramgen_curve:P-256", "-noenc", "-days", "1",
             "-subj", "/CN=gateway-test.invalid",
             "-addext", "subjectAltName=DNS:gateway-test.invalid",
             "-keyout", str(key), "-out", str(cert)],
            check=True, capture_output=True,
        )
        server_names = []
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        context.set_servername_callback(
            lambda _socket, name, _context: server_names.append(name)
        )
        with HTTPServer(("127.0.0.1", 0), EchoHost) as server:
            server.socket = context.wrap_socket(server.socket, server_side=True)
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                yield server.server_port, cert, server_names
            finally:
                server.shutdown()
                thread.join()


class GatewayConnectionTest(unittest.TestCase):
    def test_loopback_sni_and_independent_http_host(self):
        with gateway() as (port, cert, server_names):
            context = ssl.create_default_context(cafile=str(cert))
            for http_host in ("gateway-test.invalid", "attacker.invalid"):
                connection = GatewayConnection(
                    "gateway-test.invalid", port, context=context, timeout=5
                )
                try:
                    connection.request("GET", "/", headers={"Host": http_host})
                    response = connection.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.read(), http_host.encode())
                finally:
                    connection.close()
            self.assertEqual(server_names, ["gateway-test.invalid"] * 2)

    def test_rejects_mismatched_certificate_hostname(self):
        with gateway() as (port, cert, _server_names):
            connection = GatewayConnection(
                "attacker.invalid", port,
                context=ssl.create_default_context(cafile=str(cert)), timeout=5,
            )
            try:
                with self.assertRaises(ssl.SSLCertVerificationError):
                    connection.request("GET", "/", headers={"Host": "gateway-test.invalid"})
            finally:
                connection.close()

    def test_rejects_untrusted_certificate(self):
        with gateway() as (port, _cert, _server_names):
            connection = GatewayConnection(
                "gateway-test.invalid", port, context=ssl.create_default_context(), timeout=5
            )
            try:
                with self.assertRaises(ssl.SSLCertVerificationError):
                    connection.request("GET", "/", headers={"Host": "gateway-test.invalid"})
            finally:
                connection.close()


if __name__ == "__main__":
    unittest.main()
