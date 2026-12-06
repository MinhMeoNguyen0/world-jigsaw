import http.server
import importlib.util
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import unittest


spec = importlib.util.spec_from_file_location(
    "gateway_security", Path(__file__).with_name("gateway-security.py")
)
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"verified gateway fixture"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


class GatewayTlsTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="gateway-tls-", dir=Path(__file__).parent)
        self.addCleanup(directory.cleanup)
        fixture = Path(directory.name)
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt",
             "ec_paramgen_curve:P-256", "-noenc", "-days", "1", "-subj",
             f"/CN={gateway.HOST}", "-addext", f"subjectAltName=DNS:{gateway.HOST}",
             "-keyout", str(fixture / "key"), "-out", str(fixture / "cert")],
            check=True, capture_output=True,
        )
        server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server_context.load_cert_chain(fixture / "cert", fixture / "key")
        self.server_names = []
        server_context.sni_callback = lambda _socket, name, _context: self.server_names.append(name)
        self.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(self.server.server_close)
        self.server.socket = server_context.wrap_socket(self.server.socket, server_side=True)
        worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(self.server.shutdown)
        self.context = ssl.create_default_context(cafile=str(fixture / "cert"))

    def connection(self, hostname):
        connection = gateway.loopback_https_connection(
            hostname, self.server.server_port, self.context
        )
        self.addCleanup(connection.close)
        return connection

    def test_loopback_request_sends_the_configured_sni(self):
        connection = self.connection(gateway.HOST)
        connection.request("GET", "/", headers={"Host": gateway.HOST})
        response = connection.getresponse()
        self.assertEqual(response.status, 200)
        self.assertEqual(response.read(), b"verified gateway fixture")
        self.assertEqual(self.server_names, [gateway.HOST])

    def test_trusted_certificate_for_a_different_hostname_is_rejected(self):
        connection = self.connection("attacker.invalid")
        with self.assertRaises(ssl.SSLCertVerificationError):
            connection.request("GET", "/", headers={"Host": gateway.HOST})
        self.assertEqual(self.server_names, ["attacker.invalid"])


if __name__ == "__main__":
    unittest.main()
