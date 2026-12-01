from __future__ import annotations

import datetime as dt
import ipaddress
from pathlib import Path

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import Encoding
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from jarvis.smo.service import (
    ClientIdentityError,
    ServiceConfig,
    ServiceConfigurationError,
    validate_config,
    validate_peer_identity,
    validate_request_path,
)


def make_config(tmp_path: Path) -> ServiceConfig:
    cert = tmp_path / "server.pem"
    key = tmp_path / "server.key"
    ca = tmp_path / "client-ca.pem"
    for path in (cert, key, ca):
        path.write_text("test-only-placeholder", encoding="utf-8")
    return ServiceConfig(
        bind_address="100.96.110.69",
        port=7443,
        server_cert=cert,
        server_key=key,
        client_ca=ca,
        database=tmp_path / "coordinator.sqlite3",
        allowed_models=frozenset({"strata/qwen3.8-flash-next-q2_0"}),
        client_principals=frozenset({"spiffe://jarvis/dragon1/opencode"}),
        admin_principals=frozenset({"spiffe://jarvis/serenity/admin"}),
    )


def make_certificate(uri: str, client_auth: bool = True) -> bytes:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name([
        x509.NameAttribute(NameOID.COMMON_NAME, "JARVIS test principal"),
    ])
    now = dt.datetime.now(dt.timezone.utc)
    eku = [ExtendedKeyUsageOID.CLIENT_AUTH] if client_auth else [ExtendedKeyUsageOID.SERVER_AUTH]
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=1))
        .not_valid_after(now + dt.timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName([x509.UniformResourceIdentifier(uri)]), critical=False)
        .add_extension(x509.ExtendedKeyUsage(eku), critical=False)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True, content_commitment=False, key_encipherment=True,
                data_encipherment=False, key_agreement=False, key_cert_sign=False,
                crl_sign=False, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .sign(key, hashes.SHA256())
    )
    return cert.public_bytes(Encoding.DER)


def test_certificate_requires_configured_client_principal_and_client_auth_eku(tmp_path):
    config = make_config(tmp_path)
    der = make_certificate("spiffe://jarvis/dragon1/opencode")
    cert = {
        "subjectAltName": (("URI", "spiffe://jarvis/dragon1/opencode"),),
        "subject": ((("commonName", "JARVIS test principal"),),),
    }
    identity = validate_peer_identity(cert, config, der)
    assert identity.principal == "spiffe://jarvis/dragon1/opencode"
    assert identity.role == "client"

    bad_eku = make_certificate("spiffe://jarvis/dragon1/opencode", client_auth=False)
    with pytest.raises(ClientIdentityError, match="clientAuth"):
        validate_peer_identity(cert, config, bad_eku)


def test_certificate_with_unlisted_identity_is_rejected(tmp_path):
    config = make_config(tmp_path)
    der = make_certificate("spiffe://jarvis/unknown/client")
    cert = {
        "subjectAltName": (("URI", "spiffe://jarvis/unknown/client"),),
        "subject": ((("commonName", "JARVIS test principal"),),),
    }
    with pytest.raises(ClientIdentityError, match="not authorized"):
        validate_peer_identity(cert, config, der)


@pytest.mark.parametrize(
    "path",
    [
        "/v1/chat/completions?x=1",
        "/v1/%2e%2e/smo/admit",
        "//example.com/v1/smo/admit",
        "/v1\\\\smo\\\\admit",
        "/v1/smo/admit#fragment",
    ],
)
def test_noncanonical_paths_are_rejected(path):
    from jarvis.smo.gateway import GatewayRejected
    with pytest.raises(GatewayRejected):
        validate_request_path(path)


def test_canonical_paths_are_preserved():
    assert validate_request_path("/v1/chat/completions") == "/v1/chat/completions"
    assert validate_request_path("/v1/smo/admit") == "/v1/smo/admit"


@pytest.mark.parametrize("address", ["0.0.0.0", "127.0.0.1", "192.168.1.20", "8.8.8.8"])
def test_non_tailscale_bind_addresses_fail_closed(tmp_path, address):
    config = make_config(tmp_path)
    bad = ServiceConfig(**{**config.__dict__, "bind_address": address})
    with pytest.raises(ServiceConfigurationError):
        validate_config(bad)


def test_explicit_tailscale_address_and_complete_paths_validate(tmp_path):
    config = make_config(tmp_path)
    validate_config(config)
