"""Fail-closed Windows mTLS coordinator and Strata gateway service.

This module is staging code. It is not installed, registered, or started by tests.
It uses Python's TLS socket directly so the handler can inspect the certificate
verified by SSLContext (unlike assuming optional ASGI TLS scope metadata exists).
"""
from __future__ import annotations

import ctypes
import ipaddress
import json
import os
import re
import secrets
import socket
import ssl
import threading
from ctypes import wintypes
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from .coordinator import (
    AdmissionCoordinator,
    AdminAuthorizationError,
    CoordinatorError,
    CoordinatorUnavailable,
    IdempotencyConflict,
    InvalidCapability,
    LeaseExpired,
    LeaseInactive,
    LeaseNotFound,
    LeaseOwnershipError,
    QueueFull,
)
from .gateway import (
    GatewayError,
    GatewayRejected,
    GatewayUpstreamUnavailable,
    forward_chat_completion,
)

MAX_CONTROL_BODY = 64 * 1024
MAX_INFERENCE_BODY = 32 * 1024 * 1024
_SERVER_VERSION = "JARVIS-SMO/1"


class ServiceConfigurationError(RuntimeError):
    pass


class ClientIdentityError(RuntimeError):
    pass


@dataclass(frozen=True)
class ClientIdentity:
    principal: str
    role: str


@dataclass(frozen=True)
class ServiceConfig:
    bind_address: str
    port: int
    server_cert: Path
    server_key: Path
    client_ca: Path
    database: Path
    allowed_models: frozenset[str]
    client_principals: frozenset[str]
    admin_principals: frozenset[str]
    upstream_host: str = "127.0.0.1"
    upstream_port: int = 8081

    @classmethod
    def from_environment(cls) -> "ServiceConfig":
        def required(name: str) -> str:
            value = os.environ.get(name, "").strip()
            if not value:
                raise ServiceConfigurationError(f"required setting {name} is missing")
            return value

        address = required("JARVIS_SMO_BIND_ADDRESS")
        try:
            ip = ipaddress.ip_address(address)
        except ValueError as exc:
            raise ServiceConfigurationError("bind address must be an IP literal") from exc
        if ip.version != 4 or not ipaddress.ip_network("100.64.0.0/10").__contains__(ip):
            raise ServiceConfigurationError("service must bind to an explicit Tailscale CGNAT IPv4 address")
        if ip.is_loopback or ip.is_unspecified or ip.is_private is False:
            # Tailscale CGNAT space is not RFC1918 private; is_private is not
            # a reliable Tailscale check. The explicit network check above
            # is the authority, with wildcard/loopback rejected separately.
            if ip.is_loopback or ip.is_unspecified:
                raise ServiceConfigurationError("wildcard/loopback bind is forbidden")

        models = frozenset(
            item.strip()
            for item in required("JARVIS_SMO_ALLOWED_MODELS").split(",")
            if item.strip()
        )
        if not models:
            raise ServiceConfigurationError("model allowlist must not be empty")

        clients = frozenset(
            item.strip()
            for item in required("JARVIS_SMO_CLIENT_PRINCIPALS").split(",")
            if item.strip()
        )
        admins = frozenset(
            item.strip()
            for item in required("JARVIS_SMO_ADMIN_PRINCIPALS").split(",")
            if item.strip()
        )
        if not clients or not admins or clients & admins:
            raise ServiceConfigurationError("client and admin certificate identities must be explicit and disjoint")

        port = int(os.environ.get("JARVIS_SMO_PORT", "7443"))
        if not 1 <= port <= 65535:
            raise ServiceConfigurationError("invalid service port")

        return cls(
            bind_address=address,
            port=port,
            server_cert=Path(required("JARVIS_SMO_SERVER_CERT")),
            server_key=Path(required("JARVIS_SMO_SERVER_KEY")),
            client_ca=Path(required("JARVIS_SMO_CLIENT_CA")),
            database=Path(required("JARVIS_SMO_DATABASE")),
            allowed_models=models,
            client_principals=clients,
            admin_principals=admins,
        )


def _windows_credential_read(target: str) -> bytes | None:
    """Read a generic Windows Credential Manager secret without printing it."""
    if os.name != "nt":
        return None

    class CREDENTIALW(ctypes.Structure):
        _fields_ = [
            ("Flags", wintypes.DWORD),
            ("Type", wintypes.DWORD),
            ("TargetName", wintypes.LPWSTR),
            ("Comment", wintypes.LPWSTR),
            ("LastWritten", wintypes.FILETIME),
            ("CredentialBlobSize", wintypes.DWORD),
            ("CredentialBlob", ctypes.POINTER(ctypes.c_byte)),
            ("Persist", wintypes.DWORD),
            ("AttributeCount", wintypes.DWORD),
            ("Attributes", ctypes.c_void_p),
            ("TargetAlias", wintypes.LPWSTR),
            ("UserName", wintypes.LPWSTR),
        ]

    advapi = ctypes.WinDLL("Advapi32.dll", use_last_error=True)
    kernel = ctypes.WinDLL("Kernel32.dll", use_last_error=True)
    credential_ptr = ctypes.POINTER(CREDENTIALW)()
    read = advapi.CredReadW
    read.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.POINTER(CREDENTIALW))]
    read.restype = wintypes.BOOL
    if not read(target, 1, 0, ctypes.byref(credential_ptr)):
        error = ctypes.get_last_error()
        if error == 1168:  # ERROR_NOT_FOUND
            return None
        raise OSError(error, "Windows Credential Manager read failed")
    try:
        credential = credential_ptr.contents
        size = int(credential.CredentialBlobSize)
        if size < 32 or size > 4096 or not credential.CredentialBlob:
            return None
        return ctypes.string_at(credential.CredentialBlob, size)
    finally:
        free = advapi.CredFree
        free.argtypes = [ctypes.c_void_p]
        free.restype = None
        free(ctypes.cast(credential_ptr, ctypes.c_void_p))


def load_service_secrets() -> tuple[bytes | None, bytes | None]:
    """Read two pre-provisioned generic credentials for the current service user."""
    try:
        hmac_secret = _windows_credential_read("JARVIS-SMO-HMAC")
        admin_secret = _windows_credential_read("JARVIS-SMO-ADMIN")
        return hmac_secret, admin_secret
    except Exception:
        # Never include the OS error text: it can disclose account/path details.
        return None, None


def validate_peer_identity(
    cert: dict[str, Any], config: ServiceConfig, cert_der: bytes | None = None
) -> ClientIdentity:
    """Map a verified TLS certificate with explicit client-auth EKU to one principal."""
    if not isinstance(cert, dict) or not cert or not cert_der:
        raise ClientIdentityError("verified client certificate is required")
    try:
        from cryptography import x509
        from cryptography.x509.oid import ExtendedKeyUsageOID
        parsed = x509.load_der_x509_certificate(cert_der)
        eku = parsed.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value
        if ExtendedKeyUsageOID.CLIENT_AUTH not in eku:
            raise ClientIdentityError("client certificate lacks clientAuth EKU")
        key_usage = parsed.extensions.get_extension_for_class(x509.KeyUsage).value
        if not key_usage.digital_signature:
            raise ClientIdentityError("client certificate lacks digitalSignature usage")
    except ClientIdentityError:
        raise
    except Exception as exc:
        raise ClientIdentityError("client certificate usage extensions are invalid") from exc

    sans = cert.get("subjectAltName", ())
    # Principal identity is exclusively an exact URI SAN. CN/OU, DNS and
    # email SANs are not authentication identities and cannot override it.
    uri_values = [
        str(value).strip()
        for kind, value in sans
        if kind == "URI" and str(value).strip()
    ]
    if len(uri_values) != 1:
        raise ClientIdentityError("client certificate must contain exactly one URI SAN")
    principal = uri_values[0]
    if principal not in config.client_principals | config.admin_principals:
        raise ClientIdentityError("client certificate identity is not authorized")
    if principal in config.admin_principals:
        return ClientIdentity(principal, "admin")
    return ClientIdentity(principal, "client")


def validate_request_path(path: str) -> str:
    """Accept only exact API routes; reject encoded/normalized path tricks."""
    if not isinstance(path, str) or "%" in path or "\\" in path or "?" in path or "#" in path:
        raise GatewayRejected("invalid request path")
    parsed = urlsplit(path)
    if parsed.scheme or parsed.netloc or parsed.query or parsed.fragment:
        raise GatewayRejected("absolute URLs and query strings are not allowed")
    if path != parsed.path:
        raise GatewayRejected("non-canonical path")
    return path


class SMOService:
    def __init__(self, config: ServiceConfig):
        self.config = config
        if config.upstream_host != "127.0.0.1" or config.upstream_port != 8081:
            raise ServiceConfigurationError("Strata upstream must be pinned to 127.0.0.1:8081")
        if not config.allowed_models:
            raise ServiceConfigurationError("model allowlist must not be empty")
        if not config.client_principals or not config.admin_principals:
            raise ServiceConfigurationError("mTLS principal allowlists must not be empty")

        self.coordinator = AdmissionCoordinator(
            config.database, secret=None, admin_token=None
        )
        hmac_secret, admin_secret = load_service_secrets()
        self._admin_secret = admin_secret
        if hmac_secret is not None and admin_secret is not None:
            try:
                self.coordinator.configure(hmac_secret, admin_secret)
            except ValueError:
                pass
        self._lock = threading.RLock()

    def status(self) -> dict[str, Any]:
        status = self.coordinator.status()
        status.update(
            {
                "transport_configured": all(
                    path.is_file()
                    for path in (
                        self.config.server_cert,
                        self.config.server_key,
                        self.config.client_ca,
                    )
                ),
                "model_allowlist_configured": bool(self.config.allowed_models),
                "mTLS_principals_configured": bool(
                    self.config.client_principals and self.config.admin_principals
                ),
                "direct_strata_bypass_blocked": False,
                "production_ready": False,
            }
        )
        status["service_operational"] = bool(
            status["secret_configured"]
            and status["admin_configured"]
            and status["database_integrity"] == "ok"
            and not status["degraded_reason"]
            and status["transport_configured"]
            and status["model_allowlist_configured"]
            and status["mTLS_principals_configured"]
        )
        status["ok"] = bool(
            status["service_operational"]
            and status["direct_strata_bypass_blocked"]
        )
        return status

    def _session(self, identity: ClientIdentity, client_session: str) -> str:
        if identity.role != "client":
            raise ClientIdentityError("admin identity cannot create model leases")
        if not isinstance(client_session, str) or not client_session.strip() or len(client_session) > 128:
            raise ValueError("invalid session identifier")
        return f"{identity.principal}:{client_session.strip()}"

    def handle_control(
        self, method: str, path: str, identity: ClientIdentity, payload: dict[str, Any]
    ) -> tuple[int, dict[str, Any]]:
        if method == "GET" and path == "/health":
            status = self.status()
            return (200 if status["ok"] else 503), status
        if method == "GET" and path == "/v1/smo/status":
            if identity.role != "admin":
                raise ClientIdentityError("admin certificate required")
            status = self.status()
            return (200 if status["ok"] else 503), status

        ticket_match = re.fullmatch(r"/v1/smo/tickets/([A-Za-z0-9_-]{16,96})", path)
        if method == "GET" and ticket_match:
            session = self._session(identity, payload.get("session_id"))
            result = self.coordinator.get_ticket(ticket_match.group(1), session)
            return 200, result

        if method != "POST":
            return 405, {"error": "method_not_allowed"}

        if path == "/v1/smo/admit":
            session = self._session(identity, payload.get("session_id"))
            model = payload.get("model_id")
            if not isinstance(model, str) or model not in self.config.allowed_models:
                return 403, {"error": "model_not_allowlisted"}
            request_id = payload.get("idempotency_key")
            grant = self.coordinator.admit(
                session, model, request_id, ttl_seconds=payload.get("ttl_seconds")
            )
            return 200, grant.to_dict()

        if path == "/v1/smo/renew":
            session = self._session(identity, payload.get("session_id"))
            result = self.coordinator.renew(
                payload.get("lease_id"), session, payload.get("fence"),
                payload.get("capability"), ttl_seconds=payload.get("ttl_seconds"),
            )
            return 200, result.to_dict()

        if path == "/v1/smo/release":
            session = self._session(identity, payload.get("session_id"))
            result = self.coordinator.release(
                payload.get("lease_id"), session, payload.get("fence"),
                payload.get("capability"),
            )
            return 200, result

        if path == "/v1/smo/cancel":
            session = self._session(identity, payload.get("session_id"))
            result = self.coordinator.cancel(payload.get("ticket_id"), session)
            return 200, result

        if path == "/v1/smo/recover":
            if identity.role != "admin":
                raise ClientIdentityError("admin certificate required")
            if self._admin_secret is None:
                raise CoordinatorUnavailable("admin recovery credential unavailable")
            if payload.get("operator_liveness_confirmed") is not True:
                raise AdminAuthorizationError("operator liveness attestation required")
            # Client cannot supply the admin credential; mTLS admin identity
            # and the Credential Manager secret are both required.
            result = self.coordinator.recover(
                payload.get("lease_id"),
                self._admin_secret,
                payload.get("reason"),
                True,
            )
            return 200, result

        return 404, {"error": "not_found"}

    def close(self) -> None:
        self.coordinator.close()


class _GatewayWriter:
    def __init__(self, handler: "SMORequestHandler"):
        self.handler = handler
        self.started = False

    def start_response(self, status: int, headers: dict[str, str], content_length: int | None) -> None:
        self.handler.send_response(status)
        for key, value in headers.items():
            if key in {"content-type", "cache-control", "x-request-id", "retry-after"}:
                self.handler.send_header(key, value)
        if content_length is not None:
            self.handler.send_header("Content-Length", str(content_length))
        self.handler.end_headers()
        self.started = True

    def write(self, chunk: bytes) -> None:
        self.handler.wfile.write(chunk)
        self.handler.wfile.flush()

    def finish(self) -> None:
        if not self.started:
            raise OSError("response not started")


class SMORequestHandler(BaseHTTPRequestHandler):
    server_version = _SERVER_VERSION
    sys_version = ""

    def log_message(self, fmt: str, *args: Any) -> None:
        # Avoid default logs containing paths, headers, or attacker-controlled text.
        return

    @property
    def smo(self) -> SMOService:
        return self.server.smo  # type: ignore[attr-defined]

    def _identity(self) -> ClientIdentity:
        sock = self.connection
        if not isinstance(sock, ssl.SSLSocket):
            raise ClientIdentityError("TLS is required")
        cert = sock.getpeercert()
        cert_der = sock.getpeercert(binary_form=True)
        return validate_peer_identity(cert, self.smo.config, cert_der)

    def _body(self, limit: int) -> bytes:
        # Reject ambiguous framing: this service accepts only one bounded
        # Content-Length body, never chunked transfer or Expect/100-continue.
        if self.headers.get_all("Transfer-Encoding"):
            raise ValueError("Transfer-Encoding is not supported")
        if self.headers.get_all("Expect"):
            raise ValueError("Expect header is not supported")
        lengths = self.headers.get_all("Content-Length") or []
        if len(lengths) != 1 or not lengths[0].isdigit():
            raise ValueError("exactly one Content-Length is required")
        size = int(lengths[0])
        if size <= 0 or size > limit:
            raise ValueError("request body size is invalid")
        body = self.rfile.read(size)
        if len(body) != size:
            raise ValueError("request body ended before Content-Length")
        return body

    def _json(self, payload: dict[str, Any], status: int = 200) -> None:
        raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        try:
            path = validate_request_path(self.path)
            identity = self._identity()
            payload: dict[str, Any] = {}
            if path.startswith("/v1/smo/tickets/"):
                payload["session_id"] = self.headers.get("X-Jarvis-Session-ID", "")
            status, result = self.smo.handle_control("GET", path, identity, payload)
            self._json(result, status)
        except ClientIdentityError:
            self._json({"error": "unauthorized"}, 401)
        except Exception:
            self._json({"error": "request_rejected"}, 400)

    def do_POST(self) -> None:
        try:
            path = validate_request_path(self.path)
            identity = self._identity()
            if path == "/v1/chat/completions":
                self._proxy_chat(identity)
                return
            if path not in {
                "/v1/smo/admit", "/v1/smo/renew", "/v1/smo/release",
                "/v1/smo/cancel", "/v1/smo/recover",
            }:
                self._json({"error": "not_found"}, 404)
                return
            raw = self._body(MAX_CONTROL_BODY)
            payload = json.loads(raw)
            if not isinstance(payload, dict):
                raise ValueError("JSON object required")
            status, result = self.smo.handle_control("POST", path, identity, payload)
            self._json(result, status)
        except ClientIdentityError:
            self._json({"error": "unauthorized"}, 401)
        except IdempotencyConflict:
            self._json({"error": "idempotency_conflict"}, 409)
        except (InvalidCapability, LeaseOwnershipError, AdminAuthorizationError):
            self._json({"error": "forbidden"}, 403)
        except (LeaseNotFound, LeaseInactive, LeaseExpired):
            self._json({"error": "lease_unavailable"}, 409)
        except CoordinatorUnavailable:
            self._json({"error": "coordinator_unavailable"}, 503)
        except QueueFull:
            self._json({"error": "admission_queue_full"}, 429)
        except (ValueError, json.JSONDecodeError):
            self._json({"error": "invalid_request"}, 400)
        except Exception:
            self._json({"error": "request_rejected"}, 400)

    def _proxy_chat(self, identity: ClientIdentity) -> None:
        if identity.role != "client":
            self._json({"error": "forbidden"}, 403)
            return
        writer = _GatewayWriter(self)
        try:
            body = self._body(MAX_INFERENCE_BODY)
            try:
                payload = json.loads(body)
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise GatewayRejected("invalid JSON request") from exc
            if not isinstance(payload, dict):
                raise GatewayRejected("JSON object required")
            requested_model = payload.get("model")
            if requested_model not in self.smo.config.allowed_models:
                raise GatewayRejected("model is not currently allowlisted")
            lease_id = self.headers.get("X-Jarvis-Lease-ID", "")
            client_session = self.headers.get("X-Jarvis-Session-ID", "")
            session_id = self.smo._session(identity, client_session)
            fence_raw = self.headers.get("X-Jarvis-Fence", "")
            if not fence_raw.isdigit():
                raise ValueError("invalid fence")
            fence = int(fence_raw)
            capability = self.headers.get("X-Jarvis-Capability", "")
            result = forward_chat_completion(
                self.smo.coordinator,
                lease_id=lease_id,
                session_id=session_id,
                fence=fence,
                capability=capability,
                body=body,
                writer=writer,
                upstream_host="127.0.0.1",
                upstream_port=8081,
            )
            if not writer.started:
                self._json({"error": "upstream_response_unavailable"}, 502)
        except GatewayRejected:
            if not writer.started and not self.wfile.closed:
                self._json({"error": "gateway_rejected"}, 403)
        except GatewayUpstreamUnavailable:
            if not writer.started and not self.wfile.closed:
                self._json({"error": "upstream_unavailable"}, 503)
        except GatewayError:
            # A request may have executed. Do not retry and do not clear permit.
            if not writer.started and not self.wfile.closed:
                self._json({"error": "upstream_execution_uncertain"}, 502)
        except (CoordinatorError, ValueError):
            if not writer.started and not self.wfile.closed:
                self._json({"error": "lease_or_request_invalid"}, 403)


class SMOServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False
    request_queue_size = 32
    MAX_CLIENT_THREADS = 32
    TLS_HANDSHAKE_TIMEOUT = 5.0
    REQUEST_TIMEOUT = 30.0

    def __init__(self, config: ServiceConfig, service: SMOService, tls_context: ssl.SSLContext):
        self._tls_context = tls_context
        self._client_slots = threading.BoundedSemaphore(self.MAX_CLIENT_THREADS)
        super().__init__((config.bind_address, config.port), SMORequestHandler)
        self.smo = service

    def get_request(self):
        # Never perform a TLS handshake on the single accept loop.
        raw_socket, address = self.socket.accept()
        return raw_socket, address

    def process_request(self, request, client_address):
        if not self._client_slots.acquire(blocking=False):
            request.close()
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._client_slots.release()
            raise

    def process_request_thread(self, request, client_address):
        active_socket = request
        try:
            active_socket.settimeout(self.TLS_HANDSHAKE_TIMEOUT)
            secure_socket = self._tls_context.wrap_socket(
                active_socket, server_side=True, do_handshake_on_connect=True
            )
            secure_socket.settimeout(self.REQUEST_TIMEOUT)
            super().process_request_thread(secure_socket, client_address)
        except (ssl.SSLError, OSError, TimeoutError):
            try:
                active_socket.close()
            except OSError:
                pass
        finally:
            self._client_slots.release()


def build_tls_context(config: ServiceConfig) -> ssl.SSLContext:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.verify_mode = ssl.CERT_REQUIRED
    context.load_cert_chain(str(config.server_cert), str(config.server_key))
    context.load_verify_locations(cafile=str(config.client_ca))
    return context


def validate_config(config: ServiceConfig) -> None:
    address = ipaddress.ip_address(config.bind_address)
    if address.version != 4 or address not in ipaddress.ip_network("100.64.0.0/10"):
        raise ServiceConfigurationError("bind must be an explicit Tailscale CGNAT IPv4 address")
    if address.is_loopback or address.is_unspecified:
        raise ServiceConfigurationError("wildcard/loopback bind forbidden")
    if config.upstream_host != "127.0.0.1" or config.upstream_port != 8081:
        raise ServiceConfigurationError("upstream must be fixed to Strata loopback")
    if not config.allowed_models:
        raise ServiceConfigurationError("empty model allowlist fails closed")
    for path in (config.server_cert, config.server_key, config.client_ca):
        if not path.is_file():
            raise ServiceConfigurationError("TLS certificate/key/CA files are not provisioned")


def serve() -> None:
    config = ServiceConfig.from_environment()
    validate_config(config)
    service = SMOService(config)
    status = service.status()
    if not status["service_operational"]:
        service.close()
        raise ServiceConfigurationError("SMO service prerequisites are incomplete; refusing startup")
    if not status["direct_strata_bypass_blocked"]:
        service.close()
        raise ServiceConfigurationError(
            "direct Strata bypass isolation is not proven; refusing gateway startup"
        )
    server = SMOServer(config, service, build_tls_context(config))
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.server_close()
        service.close()


if __name__ == "__main__":
    serve()
