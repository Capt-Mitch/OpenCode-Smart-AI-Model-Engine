from __future__ import annotations

import datetime as dt
import http.client
import json
import ssl
import threading
from pathlib import Path

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from jarvis.smo import service as service_module
from jarvis.smo.service import (
    SMOServer,
    SMOService,
    ServiceConfig,
    build_tls_context,
)


CLIENT_URI = "spiffe://smo.test/client/dragon1"
ADMIN_URI = "spiffe://smo.test/admin/test"
UNKNOWN_URI = "spiffe://smo.test/client/unknown"


def _key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


def _write_key(path: Path, key) -> None:
    path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )


def _build_pki(root: Path) -> dict[str, Path]:
    now = dt.datetime.now(dt.timezone.utc)
    ca_key = _key()
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "SMO ephemeral test CA")])
    ca_cert = (
        x509.CertificateBuilder()
        .subject_name(ca_name)
        .issuer_name(ca_name)
        .public_key(ca_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=2))
        .not_valid_after(now + dt.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=1), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True, content_commitment=False, key_encipherment=False,
                data_encipherment=False, key_agreement=False, key_cert_sign=True,
                crl_sign=True, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .sign(ca_key, hashes.SHA256())
    )
    ca_path = root / "test-ca.pem"
    ca_path.write_bytes(ca_cert.public_bytes(serialization.Encoding.PEM))

    def issue(name: str, uri: str | None, eku: x509.ObjectIdentifier, dns: str | None = None):
        key = _key()
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
        builder = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(ca_name)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - dt.timedelta(minutes=2))
            .not_valid_after(now + dt.timedelta(days=1))
            .add_extension(
                x509.BasicConstraints(ca=False, path_length=None),
                critical=True,
            )
            .add_extension(
                x509.ExtendedKeyUsage([eku]),
                critical=False,
            )
            .add_extension(
                x509.KeyUsage(
                    digital_signature=True, content_commitment=False, key_encipherment=True,
                    data_encipherment=False, key_agreement=False, key_cert_sign=False,
                    crl_sign=False, encipher_only=False, decipher_only=False,
                ),
                critical=True,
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
        cert_path = root / f"{name}.pem"
        key_path = root / f"{name}.key"
        cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
        _write_key(key_path, key)
        return cert_path, key_path

    server_cert, server_key = issue(
        "server", None, ExtendedKeyUsageOID.SERVER_AUTH, dns="localhost"
    )
    client_cert, client_key = issue(
        "client", CLIENT_URI, ExtendedKeyUsageOID.CLIENT_AUTH
    )
    admin_cert, admin_key = issue(
        "admin", ADMIN_URI, ExtendedKeyUsageOID.CLIENT_AUTH
    )
    unknown_cert, unknown_key = issue(
        "unknown", UNKNOWN_URI, ExtendedKeyUsageOID.CLIENT_AUTH
    )
    server_auth_client_cert, server_auth_client_key = issue(
        "wrong-eku", CLIENT_URI, ExtendedKeyUsageOID.SERVER_AUTH
    )
    return {
        "ca": ca_path,
        "server_cert": server_cert,
        "server_key": server_key,
        "client_cert": client_cert,
        "client_key": client_key,
        "admin_cert": admin_cert,
        "admin_key": admin_key,
        "unknown_cert": unknown_cert,
        "unknown_key": unknown_key,
        "wrong_eku_cert": server_auth_client_cert,
        "wrong_eku_key": server_auth_client_key,
    }


def _https_request(
    port: int,
    pki: dict[str, Path],
    cert_name: str | None,
    method: str,
    path: str,
    payload: dict | None = None,
):
    context = ssl.create_default_context(cafile=str(pki["ca"]))
    if cert_name:
        context.load_cert_chain(
            str(pki[f"{cert_name}_cert"]),
            str(pki[f"{cert_name}_key"]),
        )
    connection = http.client.HTTPSConnection(
        "localhost", port, context=context, timeout=5
    )
    body = None if payload is None else json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json"} if body is not None else {}
    try:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        raw = response.read()
        try:
            parsed = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            parsed = {"raw": raw.decode("utf-8", "replace")}
        return response.status, parsed
    finally:
        connection.close()


@pytest.fixture
def live_mtls_service(tmp_path, monkeypatch):
    # Never query the real Windows Credential Manager in tests. Use ephemeral
    # in-memory test credentials only.
    monkeypatch.setattr(service_module, "load_service_secrets", lambda: (None, None))
    pki = _build_pki(tmp_path)
    config = ServiceConfig(
        bind_address="127.0.0.1",
        port=0,
        server_cert=pki["server_cert"],
        server_key=pki["server_key"],
        client_ca=pki["ca"],
        database=tmp_path / "coordinator.sqlite3",
        allowed_models=frozenset({"mock-model"}),
        client_principals=frozenset({CLIENT_URI}),
        admin_principals=frozenset({ADMIN_URI}),
    )
    service = SMOService(config)
    service.coordinator.configure(b"H" * 32, b"A" * 32)
    server = SMOServer(config, service, build_tls_context(config))
    thread = threading.Thread(
        target=server.serve_forever,
        kwargs={"poll_interval": 0.02},
        daemon=True,
    )
    thread.start()
    try:
        yield server.server_address[1], service, pki
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)
        service.close()


def test_live_mtls_control_plane_admit_renew_release_and_identity(live_mtls_service):
    port, service, pki = live_mtls_service

    status, health = _https_request(port, pki, "client", "GET", "/health")
    assert status == 503
    assert health["service_operational"] is True
    assert health["direct_strata_bypass_blocked"] is False
    assert health["production_ready"] is False

    status, denied = _https_request(
        port, pki, "client", "GET", "/v1/smo/status"
    )
    assert status == 401
    assert denied == {"error": "unauthorized"}

    status, grant = _https_request(
        port,
        pki,
        "client",
        "POST",
        "/v1/smo/admit",
        {
            "session_id": "session-live-mtls-001",
            "model_id": "mock-model",
            "idempotency_key": "live-mtls-admit-0000000001",
            "ttl_seconds": 60,
        },
    )
    assert status == 200
    assert grant["status"] == "granted"
    assert grant["lease_id"]
    assert grant["fence"] >= 1
    assert grant["capability"]

    status, rejected = _https_request(
        port,
        pki,
        "client",
        "POST",
        "/v1/smo/admit",
        {
            "session_id": "session-live-mtls-002",
            "model_id": "not-allowlisted",
            "idempotency_key": "live-mtls-admit-0000000002",
        },
    )
    assert status == 403
    assert rejected == {"error": "model_not_allowlisted"}

    renew_payload = {
        "session_id": "session-live-mtls-001",
        "lease_id": grant["lease_id"],
        "fence": grant["fence"],
        "capability": grant["capability"],
        "ttl_seconds": 60,
    }
    status, renewed = _https_request(
        port, pki, "client", "POST", "/v1/smo/renew", renew_payload
    )
    assert status == 200
    assert renewed["status"] == "granted"
    assert renewed["fence"] == grant["fence"]
    assert renewed["capability"] != grant["capability"]

    release_payload = {
        "session_id": "session-live-mtls-001",
        "lease_id": renewed["lease_id"],
        "fence": renewed["fence"],
        "capability": renewed["capability"],
    }
    status, released = _https_request(
        port, pki, "client", "POST", "/v1/smo/release", release_payload
    )
    assert status == 200
    assert released["released"] is True

    status, admin_status = _https_request(
        port, pki, "admin", "GET", "/v1/smo/status"
    )
    assert status == 503
    assert admin_status["service_operational"] is True
    assert admin_status["direct_strata_bypass_blocked"] is False


def test_live_mtls_rejects_unlisted_certificate(live_mtls_service):
    port, _, pki = live_mtls_service
    status, payload = _https_request(port, pki, "unknown", "GET", "/health")
    assert status == 401
    assert payload == {"error": "unauthorized"}


def test_live_mtls_rejects_wrong_eku_during_tls_handshake(live_mtls_service):
    port, _, pki = live_mtls_service
    with pytest.raises(ssl.SSLError):
        _https_request(port, pki, "wrong_eku", "GET", "/health")


def test_live_mtls_requires_client_certificate(live_mtls_service):
    port, _, pki = live_mtls_service
    with pytest.raises((ssl.SSLError, OSError, http.client.HTTPException)):
        _https_request(port, pki, None, "GET", "/health")
