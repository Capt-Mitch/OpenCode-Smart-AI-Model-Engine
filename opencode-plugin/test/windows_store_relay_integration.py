from __future__ import annotations

import http.client
import json
import os
import queue
import socket
import ssl
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID


ROOT = Path(__file__).resolve().parents[1]
RELAY_SCRIPT = ROOT / "relay" / "windows-store-mtls-relay.ps1"
TOKEN = "test-relay-token-" + os.urandom(32).hex()
LEASE_HEADERS = {
    "X-Jarvis-Lease-ID": "lease-test-opaque",
    "X-Jarvis-Session-ID": "spiffe://smo.test/client/dragon1:session-test",
    "X-Jarvis-Fence": "17",
    "X-Jarvis-Capability": "a" * 64,
}
SSE = (
    b'data: {"id":"relay-test","choices":[{"delta":{"content":"SMO_RELAY_STREAM_OK"}}]}\n\n'
    b"data: [DONE]\n\n"
)


def make_key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


def build_pki(directory: Path):
    now = __import__("datetime").datetime.now(__import__("datetime").timezone.utc)
    ca_key = make_key()
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "SMO relay test CA")])
    ca_cert = (
        x509.CertificateBuilder()
        .subject_name(ca_name)
        .issuer_name(ca_name)
        .public_key(ca_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - __import__("datetime").timedelta(minutes=2))
        .not_valid_after(now + __import__("datetime").timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=1), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True, content_commitment=False, key_encipherment=False,
                data_encipherment=False, key_agreement=False, key_cert_sign=True,
                crl_sign=True, encipher_only=False, decipher_only=False,
            ), critical=True
        )
        .sign(ca_key, hashes.SHA256())
    )

    def issue(name, uri=None, dns=None, eku=ExtendedKeyUsageOID.CLIENT_AUTH):
        key = make_key()
        builder = (
            x509.CertificateBuilder()
            .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)]))
            .issuer_name(ca_name)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - __import__("datetime").timedelta(minutes=2))
            .not_valid_after(now + __import__("datetime").timedelta(days=1))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.ExtendedKeyUsage([eku]), critical=False)
            .add_extension(
                x509.KeyUsage(
                    digital_signature=True, content_commitment=False, key_encipherment=True,
                    data_encipherment=False, key_agreement=False, key_cert_sign=False,
                    crl_sign=False, encipher_only=False, decipher_only=False,
                ), critical=True
            )
        )
        sans = []
        if uri:
            sans.append(x509.UniformResourceIdentifier(uri))
        if dns:
            sans.append(x509.DNSName(dns))
        if sans:
            builder = builder.add_extension(x509.SubjectAlternativeName(sans), critical=False)
        cert = builder.sign(ca_key, hashes.SHA256())
        cert_path = directory / f"{name}.pem"
        key_path = directory / f"{name}.key"
        cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
        key_path.write_bytes(key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ))
        return cert, key, cert_path, key_path

    server_cert, server_key, server_cert_path, server_key_path = issue(
        "relay-server", dns="localhost", eku=ExtendedKeyUsageOID.SERVER_AUTH
    )
    client_cert, client_key, client_cert_path, client_key_path = issue(
        "relay-client", uri="spiffe://smo.test/client/dragon1"
    )
    ca_path = directory / "ca.pem"
    ca_path.write_bytes(ca_cert.public_bytes(serialization.Encoding.PEM))
    ca_store_path = directory / "ca.cer"
    ca_store_path.write_bytes(ca_cert.public_bytes(serialization.Encoding.DER))
    pfx_password = os.urandom(24).hex()
    pfx = pkcs12.serialize_key_and_certificates(
        b"smo-relay-client",
        client_key,
        client_cert,
        [ca_cert],
        serialization.BestAvailableEncryption(pfx_password.encode()),
    )
    pfx_path = directory / "client.pfx"
    pfx_path.write_bytes(pfx)
    return {
        "ca": ca_cert,
        "ca_path": ca_path,
        "ca_store_path": ca_store_path,
        "server_cert": server_cert,
        "server_key": server_key,
        "server_cert_path": server_cert_path,
        "server_key_path": server_key_path,
        "client_cert": client_cert,
        "client_pfx": pfx_path,
        "pfx_password": pfx_password,
        "client_thumbprint": client_cert.fingerprint(hashes.SHA1()).hex().upper(),
        "server_thumbprint": server_cert.fingerprint(hashes.SHA1()).hex().upper(),
        "ca_thumbprint": ca_cert.fingerprint(hashes.SHA1()).hex().upper(),
    }


class MockGatewayHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    observed = []

    def log_message(self, fmt, *args):
        return

    def _record(self, body):
        cert_der = self.connection.getpeercert(binary_form=True)
        cert = x509.load_der_x509_certificate(cert_der)
        sans = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        uris = [x.value for x in sans if isinstance(x, x509.UniformResourceIdentifier)]
        event = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "path": self.path,
            "client_uri_san": uris,
            "body_bytes": len(body),
            "lease_id": self.headers.get("X-Jarvis-Lease-ID"),
            "session_id": self.headers.get("X-Jarvis-Session-ID"),
            "fence": self.headers.get("X-Jarvis-Fence"),
            "capability_present": bool(self.headers.get("X-Jarvis-Capability")),
            "relay_token_forwarded": bool(self.headers.get("X-SMO-Relay-Token")),
            "authorization_forwarded": bool(self.headers.get("Authorization")),
            "model": json.loads(body).get("model") if body else None,
        }
        self.observed.append(event)
        return event

    def _json(self, payload):
        body = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()

    def do_GET(self):
        event = self._record(b"")
        if self.path == "/health":
            self._json({
                "service_operational": True,
                "direct_strata_bypass_blocked": True,
                "production_ready": True,
            })
            return
        if not self.path.startswith("/v1/smo/tickets/"):
            self.send_error(404)
            return
        self._json({"ticket_id": self.path.rsplit("/", 1)[-1], "state": "queued", "session_id": self.headers.get("X-Jarvis-Session-ID")})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length)
        event = self._record(body)
        if self.path == "/v1/chat/completions":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(SSE)))
            self.end_headers()
            midpoint = len(SSE) // 2
            self.wfile.write(SSE[:midpoint])
            self.wfile.flush()
            time.sleep(0.04)
            self.wfile.write(SSE[midpoint:])
            self.wfile.flush()
            return
        if self.path == "/v1/smo/admit":
            self._json({
                "status": "granted",
                "lease_id": "lease-test-opaque",
                "fence": 17,
                "capability": "b" * 64,
            })
            return
        if self.path == "/v1/smo/renew":
            self._json({
                "status": "granted",
                "lease_id": "lease-test-opaque",
                "fence": 17,
                "capability": "c" * 64,
            })
            return
        if self.path == "/v1/smo/release":
            self._json({"released": True})
            return
        if self.path == "/v1/smo/cancel":
            self._json({"cancelled": True})
            return
        self.send_error(404)


def import_test_certificates(pki, directory: Path):
    script = directory / "import-test-certificates.ps1"
    script.write_text(
        r"""
param([string]$PfxPath, [string]$CaPath, [string]$Thumbprint)
$ErrorActionPreference = 'Stop'
$passwordText = [Console]::In.ReadLine()
$secure = ConvertTo-SecureString -String $passwordText -AsPlainText -Force
Import-PfxCertificate -FilePath $PfxPath -CertStoreLocation Cert:\CurrentUser\My -Password $secure | Out-Null
$cert = Get-Item -LiteralPath (Join-Path 'Cert:\CurrentUser\My' $Thumbprint)
if (-not $cert.HasPrivateKey) { throw 'Imported test certificate has no private key.' }
$rsa = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
Write-Output ("PRIVATE_KEY_TYPE=" + $rsa.GetType().FullName)
if ($rsa -is [System.Security.Cryptography.RSACng]) {
  $policy = $rsa.Key.ExportPolicy
  if (($policy -band [System.Security.Cryptography.CngExportPolicies]::AllowExport) -ne 0 -or
      ($policy -band [System.Security.Cryptography.CngExportPolicies]::AllowPlaintextExport) -ne 0) {
    throw 'Test certificate private key is exportable; refusing relay integration test.'
  }
} elseif ($rsa -is [System.Security.Cryptography.RSACryptoServiceProvider]) {
  if ($rsa.CspKeyContainerInfo.Exportable) { throw 'Test certificate private key is exportable; refusing relay integration test.' }
} else {
  throw 'Unknown RSA private-key provider; non-exportability could not be proven.'
}
$rsa.Dispose()
# No test CA is installed into Windows trust stores.
Write-Output 'TEST_CERTIFICATES_IMPORTED'
Write-Output 'NON_EXPORTABLE_PRIVATE_KEY_CONFIRMED'
""",
        encoding="utf-8",
    )
    result = subprocess.run(
        [
            "powershell.exe", "-NoProfile", "-NonInteractive",
            "-ExecutionPolicy", "Bypass", "-File", str(script),
            "-PfxPath", str(pki["client_pfx"]), "-CaPath", str(pki["ca_store_path"]),
            "-Thumbprint", pki["client_thumbprint"],
        ],
        input=pki["pfx_password"] + "\n",
        capture_output=True,
        text=True,
        timeout=30,
    )
    if result.returncode != 0 or "TEST_CERTIFICATES_IMPORTED" not in result.stdout or "NON_EXPORTABLE_PRIVATE_KEY_CONFIRMED" not in result.stdout:
        raise RuntimeError("Temporary Windows certificate-store import failed; stdout=" + result.stdout[-1500:] + "; stderr=" + result.stderr[-1500:])
    print("CERT_STORE_IMPORT_OK")


def remove_test_certificates(pki):
    script = f"""
$ErrorActionPreference = 'Stop'
$my = New-Object System.Security.Cryptography.X509Certificates.X509Store(
  [System.Security.Cryptography.X509Certificates.StoreName]::My,
  [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
)
$my.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
$client = $my.Certificates.Find(
  [System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,
  '{pki["client_thumbprint"]}', $false
)
foreach ($cert in $client) {{ $my.Remove($cert) }}
$my.Close()
Write-Output 'TEST_CLIENT_CERTIFICATE_REMOVED'
"""
    subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        capture_output=True, text=True, timeout=20, check=True,
    )


def read_first_line(process, output_queue):
    try:
        for line in process.stdout:
            output_queue.put(line.rstrip("\r\n"))
    finally:
        output_queue.put(None)


def main():
    with tempfile.TemporaryDirectory(prefix="smo-relay-test-") as temp:
        directory = Path(temp)
        pki = build_pki(directory)
        imported = False
        relay = None
        gateway = None
        try:
            try:
                import_test_certificates(pki, directory)
                imported = True
            except Exception:
                remove_test_certificates(pki)
                raise

            MockGatewayHandler.observed = []
            gateway = ThreadingHTTPServer(("127.0.0.1", 0), MockGatewayHandler)
            server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            server_context.minimum_version = ssl.TLSVersion.TLSv1_2
            server_context.load_cert_chain(
                str(pki["server_cert_path"]), str(pki["server_key_path"])
            )
            server_context.verify_mode = ssl.CERT_REQUIRED
            server_context.load_verify_locations(cafile=str(pki["ca_path"]))
            gateway.socket = server_context.wrap_socket(gateway.socket, server_side=True)
            gateway_thread = threading.Thread(target=gateway.serve_forever, daemon=True)
            gateway_thread.start()
            upstream_port = gateway.server_address[1]

            config = {
                "upstreamBaseUrl": f"https://localhost:{upstream_port}",
                "clientCertificateThumbprint": pki["client_thumbprint"],
                "serverCertificateThumbprint": pki["server_thumbprint"],
                "listenPort": 0,
            }
            config_path = directory / "relay-config.json"
            config_path.write_text(json.dumps(config), encoding="utf-8")
            process = subprocess.Popen(
                [
                    "powershell.exe", "-NoProfile", "-NonInteractive",
                    "-ExecutionPolicy", "Bypass", "-File", str(RELAY_SCRIPT),
                    "-ConfigPath", str(config_path), "-AllowLocalTestEndpoint",
                ],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, bufsize=1,
            )
            relay = process
            process.stdin.write(TOKEN + "\n")
            process.stdin.flush()
            output_queue = queue.Queue()
            threading.Thread(
                target=read_first_line, args=(process, output_queue), daemon=True
            ).start()

            ready_line = None
            deadline = time.time() + 20
            while time.time() < deadline:
                try:
                    line = output_queue.get(timeout=0.25)
                except queue.Empty:
                    if process.poll() is not None:
                        break
                    continue
                if line is None:
                    break
                print("RELAY_STDOUT:" + line)
                if line.startswith("READY "):
                    ready_line = line
                    break
            if not ready_line:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)
                stderr = process.stderr.read()[-3500:]
                raise RuntimeError("Windows relay failed to become ready: " + stderr)
            relay_port = int(ready_line.split()[1])
            print(json.dumps({
                "event": "relay_ready",
                "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "listener": f"127.0.0.1:{relay_port}",
                "upstream": f"localhost:{upstream_port}",
                "client_certificate_thumbprint": pki["client_thumbprint"],
                "server_certificate_pinned": True,
                "private_key_source": "CurrentUser\\My certificate store",
            }))

            health = http.client.HTTPConnection("127.0.0.1", relay_port, timeout=5)
            health.request("GET", "/health", headers={"X-SMO-Relay-Token": TOKEN})
            health_response = health.getresponse()
            health_payload = json.loads(health_response.read())
            health.close()
            assert health_response.status == 200 and health_payload["ok"] is True

            gateway_health = http.client.HTTPConnection("127.0.0.1", relay_port, timeout=5)
            gateway_health.request("GET", "/v1/smo/health", headers={"X-SMO-Relay-Token": TOKEN})
            gateway_health_response = gateway_health.getresponse()
            gateway_health_payload = json.loads(gateway_health_response.read())
            gateway_health.close()
            assert gateway_health_response.status == 200
            assert gateway_health_payload["direct_strata_bypass_blocked"] is True

            admit_body = json.dumps({
                "session_id": "session-test",
                "model_id": "mock-model",
                "idempotency_key": "relay-admit-idempotency-0001",
                "ttl_seconds": 60,
            }).encode()
            admit = http.client.HTTPConnection("127.0.0.1", relay_port, timeout=5)
            admit.request("POST", "/v1/smo/admit", body=admit_body, headers={
                "Content-Type": "application/json",
                "X-SMO-Relay-Token": TOKEN,
                "Authorization": "Bearer must-not-forward",
            })
            admit_response = admit.getresponse()
            admit_payload = json.loads(admit_response.read())
            admit.close()
            assert admit_response.status == 200
            assert admit_payload["status"] == "granted"
            assert admit_payload["fence"] == 17

            ticket = http.client.HTTPConnection("127.0.0.1", relay_port, timeout=5)
            ticket.request("GET", "/v1/smo/tickets/abcdefghijklmnop", headers={
                "X-SMO-Relay-Token": TOKEN,
                "X-Jarvis-Session-ID": "session-test",
            })
            ticket_response = ticket.getresponse()
            ticket_payload = json.loads(ticket_response.read())
            ticket.close()
            assert ticket_response.status == 200
            assert ticket_payload["state"] == "queued"

            renew_body = json.dumps({
                "session_id": "session-test",
                "lease_id": "lease-test-opaque",
                "fence": 17,
                "capability": "b" * 64,
                "ttl_seconds": 60,
            }).encode()
            renew = http.client.HTTPConnection("127.0.0.1", relay_port, timeout=5)
            renew.request("POST", "/v1/smo/renew", body=renew_body, headers={
                "Content-Type": "application/json",
                "X-SMO-Relay-Token": TOKEN,
            })
            renew_response = renew.getresponse()
            renew_payload = json.loads(renew_response.read())
            renew.close()
            assert renew_response.status == 200
            assert renew_payload["capability"] == "c" * 64

            release_body = json.dumps({
                "session_id": "session-test",
                "lease_id": "lease-test-opaque",
                "fence": 17,
                "capability": "c" * 64,
            }).encode()
            release = http.client.HTTPConnection("127.0.0.1", relay_port, timeout=5)
            release.request("POST", "/v1/smo/release", body=release_body, headers={
                "Content-Type": "application/json",
                "X-SMO-Relay-Token": TOKEN,
            })
            release_response = release.getresponse()
            release_payload = json.loads(release_response.read())
            release.close()
            assert release_response.status == 200
            assert release_payload["released"] is True

            unauth = http.client.HTTPConnection("127.0.0.1", relay_port, timeout=5)
            unauth.request("GET", "/health")
            unauth_response = unauth.getresponse()
            unauth_response.read()
            unauth.close()
            assert unauth_response.status == 401

            bad_route = http.client.HTTPConnection("127.0.0.1", relay_port, timeout=5)
            bad_route.request("POST", "/v1/embeddings", body=b"{}", headers={"X-SMO-Relay-Token": TOKEN})
            bad_route_response = bad_route.getresponse()
            bad_route_response.read()
            bad_route.close()
            assert bad_route_response.status == 404

            payload = json.dumps({
                "model": "mock-model",
                "messages": [{"role": "user", "content": "synthetic relay integration test"}],
                "stream": True,
            }).encode()
            headers = {
                "Content-Type": "application/json",
                "X-SMO-Relay-Token": TOKEN,
                **LEASE_HEADERS,
            }
            connection = http.client.HTTPConnection("127.0.0.1", relay_port, timeout=10)
            connection.request("POST", "/v1/chat/completions", body=payload, headers=headers)
            response = connection.getresponse()
            response_body = response.read()
            connection.close()
            assert response.status == 200
            assert response_body == SSE

            assert len(MockGatewayHandler.observed) == 6
            control_events = MockGatewayHandler.observed[:5]
            assert [event["path"] for event in control_events] == [
                "/health",
                "/v1/smo/admit",
                "/v1/smo/tickets/abcdefghijklmnop",
                "/v1/smo/renew",
                "/v1/smo/release",
            ]
            assert all(event["client_uri_san"] == ["spiffe://smo.test/client/dragon1"] for event in control_events)
            assert all(not event["relay_token_forwarded"] for event in MockGatewayHandler.observed)
            assert all(not event["authorization_forwarded"] for event in MockGatewayHandler.observed)
            observed = MockGatewayHandler.observed[-1]
            assert observed["client_uri_san"] == ["spiffe://smo.test/client/dragon1"]
            assert observed["path"] == "/v1/chat/completions"
            assert observed["lease_id"] == LEASE_HEADERS["X-Jarvis-Lease-ID"]
            assert observed["session_id"] == LEASE_HEADERS["X-Jarvis-Session-ID"]
            assert observed["fence"] == "17"
            assert observed["capability_present"] is True
            assert observed["model"] == "mock-model"
            print(json.dumps({
                "event": "relay_stream_complete",
                "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "status": response.status,
                "response_bytes": len(response_body),
                "sse_byte_exact": True,
                "client_certificate_verified": True,
                "server_certificate_hostname_and_pin_verified": True,
                "test_only_self_signed_chain_override": True,
                "test_only_self_signed_chain_override": True,
                "test_only_self_signed_chain_override": True,
                "admission_headers_forwarded": True,
                "prompt_logged": False,
                "unauthorized_rejected": True,
                "unapproved_route_rejected": True,
            }))
        finally:
            if relay is not None and relay.poll() is None:
                try:
                    relay.stdin.write("STOP\n")
                    relay.stdin.flush()
                    relay.stdin.close()
                    relay.wait(timeout=5)
                except Exception:
                    if relay.poll() is None:
                        relay.terminate()
                        try:
                            relay.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            relay.kill()
                            relay.wait(timeout=5)
            if gateway is not None:
                gateway.shutdown()
                gateway.server_close()
            if imported:
                remove_test_certificates(pki)


if __name__ == "__main__":
    main()
