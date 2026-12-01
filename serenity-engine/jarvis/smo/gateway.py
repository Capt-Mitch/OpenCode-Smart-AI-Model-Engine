"""Fail-closed OpenAI-compatible Strata gateway primitives.

The HTTP service must authenticate the mTLS principal before calling this module.
This module intentionally exposes no caller-controlled upstream URL or path.
"""
from __future__ import annotations

import http.client
import json
import time
from dataclasses import dataclass
from typing import Protocol

from .coordinator import AdmissionCoordinator, CoordinatorError, CoordinatorUnavailable

STRATA_HOST = "127.0.0.1"
STRATA_PORT = 8081
STRATA_CHAT_PATH = "/v1/chat/completions"
DEFAULT_UPSTREAM_TIMEOUT = 300.0
MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024
MAX_RESPONSE_BODY_BYTES = 128 * 1024 * 1024
_READ_CHUNK_BYTES = 64 * 1024
_ALLOWED_RESPONSE_HEADERS = frozenset(
    {"content-type", "cache-control", "x-request-id", "retry-after"}
)


class GatewayError(RuntimeError):
    """Base class for rejected or failed gateway requests."""


class GatewayRejected(GatewayError):
    """The request failed validation before upstream execution."""


class GatewayUpstreamUnavailable(GatewayError):
    """The upstream connection failed before any request bytes were sent."""


class GatewayExecutionUncertain(GatewayError):
    """The request may have reached Strata; its durable permit is retained."""


class ResponseWriter(Protocol):
    def start_response(
        self, status: int, headers: dict[str, str], content_length: int | None
    ) -> None: ...

    def write(self, chunk: bytes) -> None: ...

    def finish(self) -> None: ...


@dataclass(frozen=True)
class GatewayResult:
    request_id: str
    upstream_status: int
    upstream_complete: bool
    permit_ended: bool
    client_disconnected: bool
    bytes_received: int


def validate_chat_completion_body(
    body: bytes,
    expected_model: str,
    max_body_bytes: int = MAX_REQUEST_BODY_BYTES,
) -> dict:
    """Validate a bounded JSON chat request and bind it to the lease model."""
    if not isinstance(body, bytes) or not body:
        raise GatewayRejected("request body is required")
    if len(body) > max_body_bytes:
        raise GatewayRejected("request body exceeds configured limit")
    try:
        payload = json.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise GatewayRejected("request body must be valid JSON") from exc
    if not isinstance(payload, dict):
        raise GatewayRejected("request body must be a JSON object")
    model = payload.get("model")
    if not isinstance(model, str) or not model:
        raise GatewayRejected("request model is required")
    if model != expected_model:
        raise GatewayRejected("request model does not match the admitted lease")
    return payload


def _safe_response_headers(response: http.client.HTTPResponse) -> dict[str, str]:
    safe: dict[str, str] = {}
    for name, value in response.getheaders():
        key = name.lower()
        if key in _ALLOWED_RESPONSE_HEADERS and key not in safe:
            safe[key] = value[:1024]
    return safe


def forward_chat_completion(
    coordinator: AdmissionCoordinator,
    *,
    lease_id: str,
    session_id: str,
    fence: int,
    capability: str,
    body: bytes,
    writer: ResponseWriter,
    upstream_host: str = STRATA_HOST,
    upstream_port: int = STRATA_PORT,
    timeout: float = DEFAULT_UPSTREAM_TIMEOUT,
    max_body_bytes: int = MAX_REQUEST_BODY_BYTES,
    max_response_bytes: int = MAX_RESPONSE_BODY_BYTES,
) -> GatewayResult:
    """Validate, durably reserve, forward once, and release only on proven EOF.

    The service must keep upstream_host fixed to loopback and must never pass
    caller-controlled URL/path values. The address/port parameters exist for
    isolated fake-upstream tests; production config must pin 127.0.0.1:8081.
    """
    if upstream_host != STRATA_HOST:
        raise GatewayRejected("Strata upstream must be loopback")
    if not isinstance(upstream_port, int) or not 1 <= upstream_port <= 65535:
        raise GatewayRejected("invalid Strata port")
    if timeout <= 0:
        raise GatewayRejected("upstream timeout must be positive")

    # Validate the body against the coordinator's lease-bound model before
    # creating a durable in-flight marker.
    admission = coordinator.get_lease(lease_id, session_id)
    if admission.status != "granted" or admission.fence != fence:
        raise GatewayRejected("lease is not active")
    validate_chat_completion_body(body, admission.model_id, max_body_bytes)

    permit = coordinator.begin_inference(
        lease_id, session_id, fence, capability
    )
    request_id = str(permit["request_id"])
    connection = http.client.HTTPConnection(
        upstream_host, upstream_port, timeout=timeout
    )
    request_may_have_reached = False
    upstream_complete = False
    client_disconnected = False
    bytes_received = 0
    upstream_status = 502
    permit_ended = False

    try:
        try:
            # Connect separately. If this fails, no HTTP request was sent and
            # it is safe to remove the permit.
            connection.connect()
        except (OSError, TimeoutError) as exc:
            try:
                coordinator.end_inference(
                    request_id, lease_id, session_id, fence
                )
                permit_ended = True
            except CoordinatorError:
                pass
            raise GatewayUpstreamUnavailable(
                "Strata loopback endpoint is unavailable"
            ) from exc

        request_may_have_reached = True
        try:
            connection.request(
                "POST",
                STRATA_CHAT_PATH,
                body=body,
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "Accept-Encoding": "identity",
                    "User-Agent": "JARVIS-SMO-Gateway/1",
                },
            )
            response = connection.getresponse()
            upstream_status = int(response.status)
            if not 100 <= upstream_status <= 599:
                raise GatewayExecutionUncertain("invalid upstream status")

            length_header = response.getheader("Content-Length")
            expected_length: int | None = None
            if length_header is not None:
                try:
                    expected_length = int(length_header)
                except (TypeError, ValueError) as exc:
                    raise GatewayExecutionUncertain(
                        "invalid upstream content length"
                    ) from exc
                if expected_length < 0:
                    raise GatewayExecutionUncertain(
                        "negative upstream content length"
                    )
                if expected_length > max_response_bytes:
                    raise GatewayExecutionUncertain(
                        "upstream response exceeds configured safety limit"
                    )

            try:
                writer.start_response(
                    upstream_status,
                    _safe_response_headers(response),
                    expected_length,
                )
            except (BrokenPipeError, ConnectionResetError, OSError):
                client_disconnected = True

            while True:
                chunk = response.read(_READ_CHUNK_BYTES)
                if not chunk:
                    break
                bytes_received += len(chunk)
                if bytes_received > max_response_bytes:
                    raise GatewayExecutionUncertain(
                        "upstream response exceeded configured safety limit"
                    )
                if not client_disconnected:
                    try:
                        writer.write(chunk)
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        # Keep consuming the upstream response. If it reaches
                        # EOF, the model request is conclusively complete.
                        client_disconnected = True

            if expected_length is not None:
                upstream_complete = bytes_received == expected_length
            else:
                # http.client decodes chunked transfer framing; EOF is the
                # completion signal for chunked/close-delimited responses.
                upstream_complete = True

            if not upstream_complete:
                raise GatewayExecutionUncertain(
                    "upstream response ended before Content-Length was satisfied"
                )

            # Remove the durable permit only after complete upstream EOF.
            try:
                coordinator.end_inference(
                    request_id, lease_id, session_id, fence
                )
                permit_ended = True
            except CoordinatorError:
                # Response may still be delivered, but the permit remains
                # occupied and requires owner recovery.
                permit_ended = False

            if not client_disconnected:
                try:
                    writer.finish()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    client_disconnected = True

            return GatewayResult(
                request_id=request_id,
                upstream_status=upstream_status,
                upstream_complete=True,
                permit_ended=permit_ended,
                client_disconnected=client_disconnected,
                bytes_received=bytes_received,
            )
        except GatewayExecutionUncertain:
            raise
        except Exception as exc:
            # Once request() may have sent any bytes, an exception is
            # ambiguous: do not release or retry.
            if request_may_have_reached:
                raise GatewayExecutionUncertain(
                    "Strata execution state is uncertain; permit retained"
                ) from exc
            raise
    finally:
        connection.close()
