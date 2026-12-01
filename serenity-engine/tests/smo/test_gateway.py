from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread

import pytest

from jarvis.smo.coordinator import (
    AdmissionCoordinator,
    CoordinatorUnavailable,
    InvalidCapability,
)
from jarvis.smo.gateway import (
    GatewayExecutionUncertain,
    GatewayRejected,
    GatewayUpstreamUnavailable,
    forward_chat_completion,
)

SECRET = b"s" * 32
ADMIN = b"a" * 32
BODY = json.dumps({"model": "model-a", "messages": [{"role": "user", "content": "test"}]}).encode()


class CollectingWriter:
    def __init__(self):
        self.status = None
        self.headers = None
        self.content_length = None
        self.body = bytearray()
        self.finished = False

    def start_response(self, status, headers, content_length):
        self.status = status
        self.headers = headers
        self.content_length = content_length

    def write(self, chunk):
        self.body.extend(chunk)

    def finish(self):
        self.finished = True


class DisconnectedWriter(CollectingWriter):
    def write(self, chunk):
        raise BrokenPipeError("simulated downstream disconnect")


def make_coordinator(tmp_path):
    return AdmissionCoordinator(
        tmp_path / "gateway.sqlite3",
        SECRET,
        ADMIN,
        ttl_seconds=60,
        max_ttl_seconds=120,
    )


def grant_lease(coordinator):
    return coordinator.admit("dragon1-session", "model-a", "gateway-test-request")


def make_fake_server(callback):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length)
            callback(self, body)

        def log_message(self, fmt, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread


def send_json(handler, payload=b'{"ok":true}', status=200):
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("X-Request-ID", "fake-request-id")
    handler.send_header("Set-Cookie", "must-not-forward=1")
    handler.send_header("Server", "fake-strata-secret")
    handler.send_header("Content-Length", str(len(payload)))
    handler.end_headers()
    handler.wfile.write(payload)
    handler.wfile.flush()


def invoke(coordinator, grant, port, writer=None, body=BODY, timeout=2.0, **kwargs):
    return forward_chat_completion(
        coordinator,
        lease_id=grant.lease_id,
        session_id=grant.session_id,
        fence=grant.fence,
        capability=grant.capability,
        body=body,
        writer=writer or CollectingWriter(),
        upstream_port=port,
        timeout=timeout,
        **kwargs,
    )


def test_gateway_commits_permit_before_upstream_and_clears_on_complete(tmp_path):
    c = make_coordinator(tmp_path)
    seen = []
    payload = b'{"id":"chatcmpl-test","choices":[]}'
    server, _ = make_fake_server(
        lambda h, body: (
            seen.append({
                "path": h.path,
                "body": body,
                "inflight": c.status()["inflight_requests"],
                "headers": {k.lower(): v for k, v in h.headers.items()},
            }),
            send_json(h, payload),
        )
    )
    grant = grant_lease(c)
    writer = CollectingWriter()
    try:
        result = invoke(c, grant, server.server_port, writer)
        assert seen[0]["inflight"] == 1
        assert seen[0]["path"] == "/v1/chat/completions"
        assert seen[0]["body"] == BODY
        assert result.upstream_complete is True
        assert result.permit_ended is True
        assert writer.status == 200
        assert bytes(writer.body) == payload
        assert writer.finished is True
        assert writer.headers == {
            "content-type": "application/json",
            "x-request-id": "fake-request-id",
        }
        assert c.status()["inflight_requests"] == 0
    finally:
        server.shutdown()
        server.server_close()
        c.close()


def test_model_mismatch_rejected_before_permit_or_upstream(tmp_path):
    c = make_coordinator(tmp_path)
    grant = grant_lease(c)
    server, _ = make_fake_server(lambda h, body: send_json(h))
    try:
        with pytest.raises(GatewayRejected, match="does not match"):
            invoke(
                c, grant, server.server_port, body=b'{"model":"model-b","messages":[]}'
            )
        assert c.status()["inflight_requests"] == 0
    finally:
        server.shutdown()
        server.server_close()
        c.close()


def test_request_size_limit_rejected_before_permit(tmp_path):
    c = make_coordinator(tmp_path)
    grant = grant_lease(c)
    try:
        with pytest.raises(GatewayRejected, match="limit"):
            forward_chat_completion(
                c, lease_id=grant.lease_id, session_id=grant.session_id,
                fence=grant.fence, capability=grant.capability,
                body=BODY + b" " * 100, writer=CollectingWriter(),
                upstream_port=12345, max_body_bytes=len(BODY),
            )
        assert c.status()["inflight_requests"] == 0
    finally:
        c.close()


def test_non_loopback_upstream_is_rejected(tmp_path):
    c = make_coordinator(tmp_path)
    grant = grant_lease(c)
    try:
        with pytest.raises(GatewayRejected, match="loopback"):
            invoke(c, grant, 8081, upstream_host="example.com")
        assert c.status()["inflight_requests"] == 0
    finally:
        c.close()


def test_invalid_capability_never_reaches_upstream(tmp_path):
    c = make_coordinator(tmp_path)
    grant = grant_lease(c)
    received = []
    server, _ = make_fake_server(lambda h, body: (received.append(body), send_json(h)))
    try:
        with pytest.raises(InvalidCapability):
            forward_chat_completion(
                c, lease_id=grant.lease_id, session_id=grant.session_id,
                fence=grant.fence, capability="0" * 64, body=BODY,
                writer=CollectingWriter(), upstream_port=server.server_port,
            )
        assert received == []
        assert c.status()["inflight_requests"] == 0
    finally:
        server.shutdown()
        server.server_close()
        c.close()


def test_upstream_connect_failure_releases_permit_safely(tmp_path):
    c = make_coordinator(tmp_path)
    grant = grant_lease(c)
    probe = ThreadingHTTPServer(("127.0.0.1", 0), BaseHTTPRequestHandler)
    port = probe.server_port
    probe.server_close()
    try:
        with pytest.raises(GatewayUpstreamUnavailable):
            invoke(c, grant, port, timeout=0.2)
        assert c.status()["inflight_requests"] == 0
    finally:
        c.close()


def test_partial_upstream_response_retains_permit(tmp_path):
    c = make_coordinator(tmp_path)

    def partial(h, body):
        h.send_response(200)
        h.send_header("Content-Length", "10")
        h.end_headers()
        h.wfile.write(b"abc")
        h.wfile.flush()
        h.close_connection = True

    server, _ = make_fake_server(partial)
    grant = grant_lease(c)
    try:
        with pytest.raises(GatewayExecutionUncertain):
            invoke(c, grant, server.server_port)
        assert c.status()["inflight_requests"] == 1
    finally:
        server.shutdown()
        server.server_close()
        c.close()


def test_timeout_after_request_sent_retains_permit_and_does_not_retry(tmp_path):
    c = make_coordinator(tmp_path)
    count = {"requests": 0}

    def slow(h, body):
        count["requests"] += 1
        time.sleep(0.3)
        try:
            send_json(h)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    server, _ = make_fake_server(slow)
    grant = grant_lease(c)
    try:
        with pytest.raises(GatewayExecutionUncertain):
            invoke(c, grant, server.server_port, timeout=0.05)
        assert count["requests"] == 1
        assert c.status()["inflight_requests"] == 1
    finally:
        server.shutdown()
        server.server_close()
        c.close()


def test_downstream_disconnect_drains_complete_upstream_then_ends_permit(tmp_path):
    c = make_coordinator(tmp_path)
    payload = b"x" * 4096
    server, _ = make_fake_server(lambda h, body: send_json(h, payload))
    grant = grant_lease(c)
    try:
        result = invoke(c, grant, server.server_port, DisconnectedWriter())
        assert result.client_disconnected is True
        assert result.upstream_complete is True
        assert result.permit_ended is True
        assert result.bytes_received == len(payload)
        assert c.status()["inflight_requests"] == 0
    finally:
        server.shutdown()
        server.server_close()
        c.close()


def test_second_inference_is_blocked_until_first_upstream_completes(tmp_path):
    c = make_coordinator(tmp_path)
    entered = Event()
    finish = Event()

    def slow_response(h, body):
        entered.set()
        finish.wait(timeout=3)
        send_json(h)

    server, _ = make_fake_server(slow_response)
    grant = grant_lease(c)
    first_result = {}

    def first_request():
        first_result["result"] = invoke(c, grant, server.server_port)

    thread = Thread(target=first_request, daemon=True)
    thread.start()
    try:
        assert entered.wait(timeout=2)
        with pytest.raises(CoordinatorUnavailable):
            invoke(c, grant, server.server_port)
        finish.set()
        thread.join(timeout=3)
        assert not thread.is_alive()
        assert first_result["result"].permit_ended is True
        assert c.status()["inflight_requests"] == 0
    finally:
        finish.set()
        server.shutdown()
        server.server_close()
        c.close()
