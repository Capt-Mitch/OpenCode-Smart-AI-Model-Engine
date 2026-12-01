from __future__ import annotations

import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from jarvis.smo.coordinator import (
    AdmissionCoordinator,
    AdminAuthorizationError,
    ClockRollbackError,
    CoordinatorUnavailable,
    IdempotencyConflict,
    InvalidCapability,
    LeaseExpired,
    LeaseOwnershipError,
    QueueFull,
)


SECRET = b"s" * 32
ADMIN = b"a" * 32


def make_coordinator(tmp_path: Path, clock=None) -> AdmissionCoordinator:
    coordinator = AdmissionCoordinator(
        tmp_path / "admission.sqlite3",
        secret=SECRET,
        admin_token=ADMIN,
        ttl_seconds=10,
        max_ttl_seconds=60,
        clock=clock,
    )
    return coordinator


def test_capacity_one_and_fifo_promotion(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        first = c.admit("session-1", "model-a", "request-1", now=1000)
        second = c.admit("session-2", "model-b", "request-2", now=1001)
        third = c.admit("session-3", "model-c", "request-3", now=1002)

        assert first.status == "granted"
        assert second.status == "queued"
        assert third.status == "queued"
        assert c.active_count() == 1
        assert c.queue_depth() == 2
        assert c.get_ticket(second.ticket_id, "session-2")["position"] == 1
        assert c.get_ticket(third.ticket_id, "session-3")["position"] == 2

        released = c.release(
            first.lease_id, "session-1", first.fence, first.capability, now=1003
        )
        promoted = released["promoted"]
        assert promoted["session_id"] == "session-2"
        assert promoted["status"] == "granted"
        assert c.active_count() == 1
        assert c.queue_depth() == 1
    finally:
        c.close()


def test_idempotent_admission_returns_same_lease_and_capability(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        first = c.admit("session-1", "model-a", "same-key", now=1000)
        retry = c.admit("session-1", "model-a", "same-key", now=1001)
        assert retry.lease_id == first.lease_id
        assert retry.fence == first.fence
        assert retry.capability == first.capability
        assert c.active_count() == 1
    finally:
        c.close()


def test_idempotency_key_cannot_be_reused_for_different_request(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        c.admit("session-1", "model-a", "same-key", now=1000)
        with pytest.raises(IdempotencyConflict):
            c.admit("session-2", "model-b", "same-key", now=1001)
    finally:
        c.close()


def test_capability_is_not_stored_and_validation_succeeds(tmp_path: Path) -> None:
    db = tmp_path / "admission.sqlite3"
    c = AdmissionCoordinator(db, SECRET, ADMIN, ttl_seconds=10, max_ttl_seconds=60)
    try:
        grant = c.admit("session-1", "model-a", "request-1")
        assert grant.capability
        assert c.validate(
            grant.lease_id, "session-1", grant.fence, grant.capability
        )["valid"] is True
        with sqlite3.connect(db) as conn:
            columns = {row[1] for row in conn.execute("PRAGMA table_info(leases)")}
            assert "capability_hash" in columns
            assert "capability" not in columns
            row = conn.execute(
                "SELECT capability_hash, nonce FROM leases WHERE lease_id=?",
                (grant.lease_id,),
            ).fetchone()
        assert row is not None
        assert row[0] != grant.capability
        assert len(row[0]) == 64
        assert len(row[1]) == 32
    finally:
        c.close()


def test_invalid_capability_is_rejected_without_global_degradation(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        grant = c.admit("session-1", "model-a", "request-1", now=1000)
        with pytest.raises(InvalidCapability):
            c.validate(grant.lease_id, "session-1", grant.fence, "0" * 64, now=1001)
        assert c.status()["ok"] is True
        assert c.active_count() == 1
    finally:
        c.close()


def test_stale_fence_is_rejected(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        grant = c.admit("session-1", "model-a", "request-1", now=1000)
        with pytest.raises(InvalidCapability):
            c.validate(
                grant.lease_id, "session-1", grant.fence + 1,
                grant.capability, now=1001,
            )
    finally:
        c.close()


def test_release_requires_owner_fence_and_capability(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        grant = c.admit("session-1", "model-a", "request-1", now=1000)
        with pytest.raises(LeaseOwnershipError):
            c.release(
                grant.lease_id, "attacker-session", grant.fence,
                grant.capability, now=1001,
            )
        with pytest.raises(InvalidCapability):
            c.release(
                grant.lease_id, "session-1", grant.fence + 1,
                grant.capability, now=1001,
            )
        assert c.active_count() == 1
        c.release(grant.lease_id, "session-1", grant.fence, grant.capability, now=1002)
        assert c.active_count() == 0
    finally:
        c.close()


def test_renewal_rotates_capability_and_old_token_is_invalid(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        grant = c.admit("session-1", "model-a", "request-1", now=1000)
        renewed = c.renew(
            grant.lease_id, "session-1", grant.fence, grant.capability,
            ttl_seconds=20, now=1001,
        )
        assert renewed.capability != grant.capability
        assert renewed.expires_at > grant.expires_at
        with pytest.raises(InvalidCapability):
            c.validate(
                grant.lease_id, "session-1", grant.fence,
                grant.capability, now=1002,
            )
        assert c.validate(
            renewed.lease_id, "session-1", renewed.fence,
            renewed.capability, now=1002,
        )["valid"] is True
    finally:
        c.close()


def test_ttl_expiry_quarantines_slot_and_does_not_promote(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        first = c.admit("session-1", "model-a", "request-1", ttl_seconds=5, now=1000)
        second = c.admit("session-2", "model-b", "request-2", now=1001)
        assert second.status == "queued"

        assert c.reap_expired(now=1006) == 1
        assert c.active_count() == 1  # expired/quarantined still occupies capacity
        assert c.queue_depth() == 1
        assert c.promote_next(now=1006) is None
        with pytest.raises(LeaseExpired):
            c.validate(first.lease_id, "session-1", first.fence, first.capability, now=1006)
        assert c.active_count() == 1
        assert c.queue_depth() == 1
    finally:
        c.close()


def test_admin_recovery_requires_admin_and_liveness_proof(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        first = c.admit("session-1", "model-a", "request-1", ttl_seconds=5, now=1000)
        second = c.admit("session-2", "model-b", "request-2", now=1001)
        c.reap_expired(now=1006)

        with pytest.raises(AdminAuthorizationError):
            c.recover(first.lease_id, b"wrong-admin-token" * 2, "confirmed stopped", True, now=1007)
        with pytest.raises(AdminAuthorizationError):
            c.recover(first.lease_id, ADMIN, "confirmed stopped", False, now=1007)

        recovered = c.recover(
            first.lease_id, ADMIN, "child process verified stopped", True, now=1008
        )
        assert recovered["recovered"] is True
        assert recovered["promoted"]["session_id"] == "session-2"
        assert c.active_count() == 1
        assert c.queue_depth() == 0
    finally:
        c.close()


def test_only_ticket_owner_can_cancel(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        first = c.admit("session-1", "model-a", "request-1", now=1000)
        queued = c.admit("session-2", "model-b", "request-2", now=1001)
        with pytest.raises(LeaseOwnershipError):
            c.cancel(queued.ticket_id, "attacker-session", now=1002)
        c.cancel(queued.ticket_id, "session-2", now=1002)
        assert c.queue_depth() == 0
        assert c.active_count() == 1
        assert first.status == "granted"
    finally:
        c.close()


def test_concurrent_admissions_never_exceed_one_slot(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    barrier = threading.Barrier(12)

    def admit(index: int):
        barrier.wait(timeout=5)
        return c.admit(
            f"session-{index}", f"model-{index}", f"request-{index}", now=1000
        )

    try:
        with ThreadPoolExecutor(max_workers=12) as pool:
            results = list(pool.map(admit, range(12)))
        assert sum(result.status == "granted" for result in results) == 1
        assert sum(result.status == "queued" for result in results) == 11
        assert c.active_count() == 1
        assert c.queue_depth() == 11
    finally:
        c.close()


def test_clock_rollback_fails_closed_until_clock_catches_up(tmp_path: Path) -> None:
    clock_value = {"now": 1000.0}
    c = make_coordinator(tmp_path, clock=lambda: clock_value["now"])
    try:
        c.admit("session-1", "model-a", "request-1")
        clock_value["now"] = 900.0
        with pytest.raises(ClockRollbackError):
            c.admit("session-2", "model-b", "request-2")
        clock_value["now"] = 1001.0
        assert c.status()["ok"] is False
        with pytest.raises(CoordinatorUnavailable):
            c.admit("session-2", "model-b", "request-2")
        c.clear_degraded(
            ADMIN, "operator verified authoritative clock", clock_reconciled=True
        )
        queued = c.admit("session-2", "model-b", "request-2")
        assert queued.status == "queued"
    finally:
        c.close()


def test_admin_recovery_requires_nonempty_reason(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        grant = c.admit("session-1", "model-a", "request-1", ttl_seconds=5, now=1000)
        with pytest.raises(ValueError):
            c.recover(grant.lease_id, ADMIN, " ", True, now=1001)
    finally:
        c.close()


def _cross_process_admit(args):
    db_path, index = args
    coordinator = AdmissionCoordinator(
        db_path, SECRET, ADMIN, ttl_seconds=10, max_ttl_seconds=60
    )
    try:
        return coordinator.admit(
            f"cross-process-{index}",
            f"model-{index}",
            f"cross-process-request-{index}",
        ).status
    finally:
        coordinator.close()


def test_cross_process_admissions_share_one_sqlite_slot(tmp_path: Path) -> None:
    from concurrent.futures import ProcessPoolExecutor
    import multiprocessing

    db = str(tmp_path / "cross-process.sqlite3")
    bootstrap = AdmissionCoordinator(db, SECRET, ADMIN, ttl_seconds=10, max_ttl_seconds=60)
    bootstrap.close()
    context = multiprocessing.get_context("spawn")
    with ProcessPoolExecutor(max_workers=8, mp_context=context) as pool:
        statuses = list(pool.map(_cross_process_admit, [(db, i) for i in range(8)]))
    assert statuses.count("granted") == 1
    assert statuses.count("queued") == 7
    verify = AdmissionCoordinator(db, SECRET, ADMIN, ttl_seconds=10, max_ttl_seconds=60)
    try:
        assert verify.active_count() == 1
        assert verify.queue_depth() == 7
    finally:
        verify.close()


def test_non_ascii_capability_is_rejected_as_auth_failure(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        grant = c.admit("session-1", "model-a", "request-1", now=1000)
        with pytest.raises(InvalidCapability):
            c.validate(grant.lease_id, "session-1", grant.fence, "é" * 64, now=1001)
        assert c.status()["ok"] is True
    finally:
        c.close()


def test_unconfigured_coordinator_is_not_ready(tmp_path: Path) -> None:
    c = AdmissionCoordinator(tmp_path / "unconfigured.sqlite3")
    try:
        status = c.status()
        assert status["ok"] is False
        assert status["secret_configured"] is False
        assert status["admin_configured"] is False
        with pytest.raises(CoordinatorUnavailable):
            c.admit("session-1", "model-a", "request-1")
    finally:
        c.close()


def test_short_admin_secret_is_rejected_at_construction(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        AdmissionCoordinator(tmp_path / "weak-admin.sqlite3", SECRET, b"weak")


def test_identifiers_reject_control_characters(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        with pytest.raises(ValueError):
            c.admit("session-1\nforged", "model-a", "request-1")
        with pytest.raises(ValueError):
            c.admit("session-1", "model\x00a", "request-2")
    finally:
        c.close()


def test_restart_preserves_active_lease_and_capability_validation(tmp_path: Path) -> None:
    db = tmp_path / "restart.sqlite3"
    first = AdmissionCoordinator(db, SECRET, ADMIN, ttl_seconds=30, max_ttl_seconds=60)
    grant = first.admit("session-1", "model-a", "restart-request")
    first.close()

    second = AdmissionCoordinator(db, SECRET, ADMIN, ttl_seconds=30, max_ttl_seconds=60)
    try:
        assert second.active_count() == 1
        assert second.validate(
            grant.lease_id, "session-1", grant.fence, grant.capability
        )["valid"] is True
        retry = second.admit("session-1", "model-a", "restart-request")
        assert retry.lease_id == grant.lease_id
        assert retry.capability == grant.capability
    finally:
        second.close()


def test_promoted_queue_request_remains_idempotent(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        first = c.admit("session-1", "model-a", "first", now=1000)
        queued = c.admit("session-2", "model-b", "second", now=1001)
        promoted = c.release(
            first.lease_id, "session-1", first.fence, first.capability, now=1002
        )["promoted"]
        assert promoted["status"] == "granted"
        retry = c.admit("session-2", "model-b", "second", now=1003)
        assert retry.status == "granted"
        assert retry.lease_id == promoted["lease_id"]
        assert retry.capability == promoted["capability"]
        assert retry.ticket_id is None
        assert queued.ticket_id is not None
    finally:
        c.close()


def test_audit_details_overflow_remains_valid_json(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        with c._tx() as conn:
            c._audit(
                conn, 1000, "test", None, None, None, None,
                "recorded", {"large": "x" * 5000},
            )
        with sqlite3.connect(tmp_path / "admission.sqlite3") as conn:
            import json
            payload = conn.execute(
                "SELECT details_json FROM audit WHERE event='test'"
            ).fetchone()[0]
        assert json.loads(payload) == {"truncated": True}
    finally:
        c.close()


def test_inference_permit_is_durable_single_flight_and_owner_bound(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        grant = c.admit("session-1", "model-a", "inference-request", now=1000)
        permit = c.begin_inference(
            grant.lease_id, "session-1", grant.fence, grant.capability, now=1001
        )
        assert permit["model_id"] == "model-a"
        assert c.status()["inflight_requests"] == 1
        with pytest.raises(CoordinatorUnavailable):
            c.begin_inference(
                grant.lease_id, "session-1", grant.fence, grant.capability, now=1002
            )
        with pytest.raises(LeaseOwnershipError):
            c.end_inference(
                permit["request_id"], grant.lease_id, "attacker",
                grant.fence, now=1003,
            )
        with pytest.raises(CoordinatorUnavailable):
            c.release(
                grant.lease_id, "session-1", grant.fence,
                grant.capability, now=1003,
            )
        ended = c.end_inference(
            permit["request_id"], grant.lease_id, "session-1",
            grant.fence, now=1004,
        )
        assert ended["ended"] is True
        assert c.end_inference(
            permit["request_id"], grant.lease_id, "session-1",
            grant.fence, now=1005,
        )["ended"] is False
        assert c.status()["inflight_requests"] == 0
        c.release(
            grant.lease_id, "session-1", grant.fence,
            grant.capability, now=1006,
        )
    finally:
        c.close()


def test_crash_left_inference_permit_survives_restart_until_admin_recovery(tmp_path: Path) -> None:
    db = tmp_path / "inflight-restart.sqlite3"
    first = AdmissionCoordinator(db, SECRET, ADMIN, ttl_seconds=10, max_ttl_seconds=60)
    grant = first.admit("session-1", "model-a", "inflight-request", now=1000)
    permit = first.begin_inference(
        grant.lease_id, "session-1", grant.fence, grant.capability, now=1001
    )
    first.close()  # Simulate coordinator/gateway process loss mid-inference.

    second = AdmissionCoordinator(db, SECRET, ADMIN, ttl_seconds=10, max_ttl_seconds=60)
    try:
        assert second.status()["inflight_requests"] == 1
        with pytest.raises(CoordinatorUnavailable):
            second.begin_inference(
                grant.lease_id, "session-1", grant.fence,
                grant.capability, now=1002,
            )
        with pytest.raises(CoordinatorUnavailable):
            second.release(
                grant.lease_id, "session-1", grant.fence,
                grant.capability, now=1002,
            )
        recovered = second.recover(
            grant.lease_id, ADMIN,
            "operator verified Strata request and child process stopped",
            True, now=1003,
        )
        assert recovered["recovered"] is True
        assert second.status()["inflight_requests"] == 0
        assert second.end_inference(
            permit["request_id"], grant.lease_id, "session-1",
            grant.fence, now=1004,
        )["ended"] is False
    finally:
        second.close()


def test_v1_database_additive_migration_creates_inflight_table(tmp_path: Path) -> None:
    db = tmp_path / "v1-migration.sqlite3"
    c = AdmissionCoordinator(db, SECRET, ADMIN, ttl_seconds=10, max_ttl_seconds=60)
    c.close()
    # Simulate the previous released v1 schema before the additive v2 migration.
    with sqlite3.connect(db) as conn:
        conn.execute("DROP TABLE inflight_requests")
        conn.execute("UPDATE meta SET value='1' WHERE key='schema_version'")
    migrated = AdmissionCoordinator(db, SECRET, ADMIN, ttl_seconds=10, max_ttl_seconds=60)
    try:
        with sqlite3.connect(db) as conn:
            version = conn.execute(
                "SELECT value FROM meta WHERE key='schema_version'"
            ).fetchone()[0]
            table = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='inflight_requests'"
            ).fetchone()
        assert version == "2"
        assert table is not None
    finally:
        migrated.close()


def test_network_share_database_path_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="local storage"):
        AdmissionCoordinator(r"\\\\serenity\\share\\coordinator.sqlite3", SECRET, ADMIN)


def test_file_database_uses_wal_and_full_sync(tmp_path: Path) -> None:
    db = tmp_path / "pragmas.sqlite3"
    c = AdmissionCoordinator(db, SECRET, ADMIN, ttl_seconds=10, max_ttl_seconds=60)
    try:
        assert c._conn.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"
        assert c._conn.execute("PRAGMA synchronous").fetchone()[0] == 2
        assert c._conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert c._conn.execute("PRAGMA trusted_schema").fetchone()[0] == 0
        assert c._conn.execute("PRAGMA secure_delete").fetchone()[0] == 1
    finally:
        c.close()


def test_queue_has_fixed_capacity_and_rejects_overflow(tmp_path: Path) -> None:
    c = make_coordinator(tmp_path)
    try:
        owner = c.admit("owner", "model-a", "owner-request", now=1000)
        assert owner.status == "granted"
        for index in range(32):
            result = c.admit(
                f"queued-{index}", "model-a", f"queued-request-{index}", now=1001 + index
            )
            assert result.status == "queued"
        assert c.queue_depth() == 32
        with pytest.raises(QueueFull):
            c.admit("overflow", "model-a", "overflow-request", now=2000)
        assert c.queue_depth() == 32
    finally:
        c.close()
