from __future__ import annotations

import contextlib
import hashlib
import hmac
import json
import math
import secrets
import sqlite3
import threading
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Iterator, Mapping

RESOURCE_ID = "strata.local.child-agent"
_SCHEMA_VERSION = "2"
_DEFAULT_TTL = 30.0
_MAX_TTL = 120.0
_MAX_QUEUE_DEPTH = 32
_CLOCK_ROLLBACK_TOLERANCE = 1.0


class CoordinatorError(RuntimeError):
    """Base class for safe, expected admission failures."""


class CoordinatorUnavailable(CoordinatorError):
    """The authority cannot safely make an admission decision."""


class ClockRollbackError(CoordinatorUnavailable):
    """The authoritative clock moved backwards beyond the allowed tolerance."""


class IdempotencyConflict(CoordinatorError):
    """An idempotency key was reused for a different request."""


class LeaseNotFound(CoordinatorError):
    """The requested lease or ticket does not exist."""


class LeaseOwnershipError(CoordinatorError):
    """The caller does not own the requested lease or ticket."""


class InvalidCapability(CoordinatorError):
    """A capability or fencing token is invalid or stale."""


class LeaseExpired(CoordinatorError):
    """The lease expired and is quarantined pending authoritative recovery."""


class LeaseInactive(CoordinatorError):
    """The lease is no longer active."""


class QueueFull(CoordinatorError):
    """The bounded waiting queue has reached its fixed capacity."""


class AdminAuthorizationError(CoordinatorError):
    """An administrative recovery request was not authorized."""


@dataclass(frozen=True)
class Admission:
    status: str
    request_id: str
    session_id: str
    model_id: str
    kind: str
    lease_id: str | None = None
    fence: int | None = None
    capability: str | None = None
    expires_at: float | None = None
    ticket_id: str | None = None
    queue_sequence: int | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class AdmissionCoordinator:
    """Single-slot, cross-process admission authority backed by local SQLite.

    The database must live on the Serenity host's local disk, never on SMB/UNC.
    One SQLite transaction serializes every admission/lease mutation. Capacity
    is a constant (one); callers cannot raise it.

    Expired leases are quarantined, not silently stolen. The slot remains
    occupied until the owner releases it or an authenticated administrator
    confirms child liveness and performs an audited recovery.
    """

    def __init__(
        self,
        db_path: str | Path,
        secret: bytes | str | None = None,
        admin_token: bytes | str | None = None,
        ttl_seconds: float = _DEFAULT_TTL,
        max_ttl_seconds: float = _MAX_TTL,
        clock: Callable[[], float] | None = None,
    ) -> None:
        if ttl_seconds <= 0 or max_ttl_seconds < ttl_seconds:
            raise ValueError("invalid TTL bounds")
        self.db_path = str(db_path)
        if self.db_path != ":memory:" and self.db_path.startswith(("\\\\", "//")):
            raise ValueError("coordinator database must be on local storage, not a network share")
        self.default_ttl = float(ttl_seconds)
        self.max_ttl = float(max_ttl_seconds)
        self._clock = clock or time.time
        self._lock = threading.RLock()
        self._secret: bytes | None = self._as_bytes(secret)
        if self._secret is not None and len(self._secret) < 32:
            raise ValueError("coordinator HMAC secret must be at least 32 bytes")
        admin_bytes = self._as_bytes(admin_token)
        if admin_bytes is not None and len(admin_bytes) < 32:
            raise ValueError("admin token must be at least 32 bytes")
        self._admin_hash: bytes | None = (
            hashlib.sha256(admin_bytes).digest() if admin_bytes else None
        )
        self._closed = False

        if self.db_path != ":memory:":
            Path(self.db_path).expanduser().resolve().parent.mkdir(
                parents=True, exist_ok=True
            )

        self._conn = sqlite3.connect(
            self.db_path,
            timeout=10.0,
            isolation_level=None,
            check_same_thread=False,
        )
        self._conn.row_factory = sqlite3.Row
        try:
            with self._lock:
                self._conn.execute("PRAGMA busy_timeout=10000")
                self._conn.execute("PRAGMA foreign_keys=ON")
                self._conn.execute("PRAGMA synchronous=FULL")
                self._conn.execute("PRAGMA trusted_schema=OFF")
                self._conn.execute("PRAGMA secure_delete=ON")
                if self.db_path != ":memory:":
                    journal_mode = str(
                        self._conn.execute("PRAGMA journal_mode=WAL").fetchone()[0]
                    ).lower()
                    if journal_mode != "wal":
                        raise CoordinatorUnavailable("SQLite WAL mode is required")
                    self._conn.execute("PRAGMA wal_autocheckpoint=1000")
                self._create_schema()
        except Exception:
            self._conn.close()
            self._closed = True
            raise

    @staticmethod
    def _as_bytes(value: bytes | str | None) -> bytes | None:
        if value is None:
            return None
        return value.encode("utf-8") if isinstance(value, str) else bytes(value)

    @classmethod
    def _hash_admin(cls, value: bytes | str | None) -> bytes | None:
        raw = cls._as_bytes(value)
        return hashlib.sha256(raw).digest() if raw else None

    def configure(self, secret: bytes | str, admin_token: bytes | str) -> None:
        """Install secrets supplied by the OS credential store at service startup."""
        secret_bytes = self._as_bytes(secret)
        admin_bytes = self._as_bytes(admin_token)
        if secret_bytes is None or len(secret_bytes) < 32:
            raise ValueError("coordinator HMAC secret must be at least 32 bytes")
        if admin_bytes is None or len(admin_bytes) < 32:
            raise ValueError("admin token must be at least 32 bytes")
        with self._lock:
            self._secret = secret_bytes
            self._admin_hash = hashlib.sha256(admin_bytes).digest()

    def _require_secrets(self) -> tuple[bytes, bytes]:
        if self._secret is None or len(self._secret) < 32:
            raise CoordinatorUnavailable("coordinator secret is not configured")
        if self._admin_hash is None:
            raise CoordinatorUnavailable("admin credential is not configured")
        return self._secret, self._admin_hash

    def _create_schema(self) -> None:
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS leases (
                lease_id TEXT PRIMARY KEY,
                resource TEXT NOT NULL,
                session_id TEXT NOT NULL,
                model_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                state TEXT NOT NULL CHECK (
                    state IN ('active', 'expired', 'released', 'recovered')
                ),
                fence INTEGER NOT NULL UNIQUE,
                nonce BLOB NOT NULL,
                capability_hash TEXT NOT NULL,
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL,
                expires_at REAL NOT NULL,
                idempotency_key TEXT NOT NULL UNIQUE,
                request_hash TEXT NOT NULL
            );

            CREATE UNIQUE INDEX IF NOT EXISTS one_resource_occupant
                ON leases(resource)
                WHERE state IN ('active', 'expired');

            CREATE TABLE IF NOT EXISTS queue (
                ticket_id TEXT PRIMARY KEY,
                resource TEXT NOT NULL,
                session_id TEXT NOT NULL,
                model_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                idempotency_key TEXT NOT NULL UNIQUE,
                request_hash TEXT NOT NULL,
                queue_seq INTEGER NOT NULL UNIQUE,
                ttl_seconds REAL NOT NULL,
                state TEXT NOT NULL CHECK (
                    state IN ('queued', 'cancelled', 'promoted')
                ),
                created_at REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS requests (
                idempotency_key TEXT PRIMARY KEY,
                request_hash TEXT NOT NULL,
                lease_id TEXT,
                ticket_id TEXT,
                created_at REAL NOT NULL
            );

            -- A durable permit is committed BEFORE the gateway forwards a
            -- request to Strata. If the gateway dies, this row survives and
            -- prevents a new request/lease until an operator recovers it.
            CREATE TABLE IF NOT EXISTS inflight_requests (
                request_id TEXT PRIMARY KEY,
                resource TEXT NOT NULL UNIQUE,
                lease_id TEXT NOT NULL REFERENCES leases(lease_id),
                session_id TEXT NOT NULL,
                fence INTEGER NOT NULL,
                created_at REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS audit (
                audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts REAL NOT NULL,
                event TEXT NOT NULL,
                lease_id TEXT,
                ticket_id TEXT,
                session_id TEXT,
                fence INTEGER,
                outcome TEXT NOT NULL,
                details_json TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS queue_fifo
                ON queue(resource, state, queue_seq);
            CREATE INDEX IF NOT EXISTS audit_by_time ON audit(ts);
            """
        )
        defaults = {
            "schema_version": _SCHEMA_VERSION,
            "next_fence": "1",
            "next_queue_seq": "1",
            "last_clock": "0",
            "degraded_reason": "",
        }
        for key, value in defaults.items():
            self._conn.execute(
                "INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)",
                (key, value),
            )
        row = self._conn.execute(
            "SELECT value FROM meta WHERE key='schema_version'"
        ).fetchone()
        if row is not None and row["value"] == "1":
            # v2 is additive: durable in-flight gateway permits. The table is
            # created above before advancing the version marker.
            self._conn.execute(
                "UPDATE meta SET value=? WHERE key='schema_version'",
                (_SCHEMA_VERSION,),
            )
            row = self._conn.execute(
                "SELECT value FROM meta WHERE key='schema_version'"
            ).fetchone()
        if row is None or row["value"] != _SCHEMA_VERSION:
            raise CoordinatorUnavailable("unsupported coordinator database schema")

    @contextlib.contextmanager
    def _tx(self) -> Iterator[sqlite3.Connection]:
        if self._closed:
            raise CoordinatorUnavailable("coordinator is closed")
        with self._lock:
            try:
                self._conn.execute("BEGIN IMMEDIATE")
                yield self._conn
                self._conn.commit()
            except Exception as exc:
                try:
                    self._conn.rollback()
                except sqlite3.Error:
                    pass
                # Persist clock rollback quarantine outside the failed operation's
                # transaction. Otherwise the rollback would erase the fail-closed
                # marker and the next request could silently resume.
                if isinstance(exc, ClockRollbackError):
                    try:
                        self._conn.execute("BEGIN IMMEDIATE")
                        self._conn.execute(
                            "UPDATE meta SET value='clock_rollback' "
                            "WHERE key='degraded_reason'"
                        )
                        observed = float(self._clock())
                        self._audit(
                            self._conn, observed, "clock_rollback", None, None,
                            None, None, "quarantined",
                        )
                        self._conn.commit()
                    except sqlite3.Error as persist_error:
                        try:
                            self._conn.rollback()
                        except sqlite3.Error:
                            pass
                        raise CoordinatorUnavailable(
                            "could not persist clock rollback quarantine"
                        ) from persist_error
                if isinstance(exc, sqlite3.Error):
                    raise CoordinatorUnavailable(
                        "coordinator database operation failed"
                    ) from exc
                raise

    def _now_locked(
        self, conn: sqlite3.Connection, supplied: float | None = None
    ) -> float:
        now = float(self._clock() if supplied is None else supplied)
        if not math.isfinite(now) or now <= 0:
            raise CoordinatorUnavailable("authoritative clock is invalid")
        row = conn.execute(
            "SELECT value FROM meta WHERE key='last_clock'"
        ).fetchone()
        last = float(row["value"]) if row else 0.0
        if last and now < last - _CLOCK_ROLLBACK_TOLERANCE:
            conn.execute(
                "UPDATE meta SET value='clock_rollback' "
                "WHERE key='degraded_reason'"
            )
            self._audit(
                conn, now, "clock_rollback", None, None, None, None,
                "rejected", {"last": last, "observed": now},
            )
            raise ClockRollbackError("authoritative clock moved backwards")
        if now > last:
            conn.execute(
                "UPDATE meta SET value=? WHERE key='last_clock'",
                (format(now, ".6f"),),
            )
        degraded = conn.execute(
            "SELECT value FROM meta WHERE key='degraded_reason'"
        ).fetchone()
        if degraded and degraded["value"]:
            raise CoordinatorUnavailable(
                f"coordinator is degraded: {degraded['value']}"
            )
        return now

    @staticmethod
    def _audit(
        conn: sqlite3.Connection,
        ts: float,
        event: str,
        lease_id: str | None,
        ticket_id: str | None,
        session_id: str | None,
        fence: int | None,
        outcome: str,
        details: Mapping[str, Any] | None = None,
    ) -> None:
        # Only opaque IDs and bounded metadata belong in the audit trail.
        safe = dict(details or {})
        payload = json.dumps(safe, sort_keys=True, separators=(",", ":"))
        if len(payload.encode("utf-8")) > 2048:
            # Keep every audit row valid JSON; never truncate serialized JSON.
            payload = '{"truncated":true}'
        conn.execute(
            """INSERT INTO audit(
                ts,event,lease_id,ticket_id,session_id,fence,outcome,details_json
            ) VALUES(?,?,?,?,?,?,?,?)""",
            (ts, event, lease_id, ticket_id, session_id, fence, outcome, payload),
        )

    @staticmethod
    def _next(conn: sqlite3.Connection, key: str) -> int:
        row = conn.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        if row is None:
            raise CoordinatorUnavailable(f"missing coordinator counter: {key}")
        current = int(row["value"])
        conn.execute(
            "UPDATE meta SET value=? WHERE key=?",
            (str(current + 1), key),
        )
        return current

    @staticmethod
    def _validate_identifier(value: str, label: str, limit: int = 256) -> str:
        if not isinstance(value, str):
            raise ValueError(f"{label} must be a non-empty string <= {limit} chars")
        normalized = value.strip()
        if (
            not normalized
            or len(normalized) > limit
            or any(ord(char) < 32 or ord(char) == 127 for char in normalized)
        ):
            raise ValueError(f"{label} must be a non-empty printable string <= {limit} chars")
        return normalized

    def _ttl(self, value: float | None) -> float:
        ttl = self.default_ttl if value is None else float(value)
        if not math.isfinite(ttl) or ttl <= 0:
            raise ValueError("TTL must be a positive finite number")
        return min(ttl, self.max_ttl)

    @staticmethod
    def _request_hash(
        session_id: str, model_id: str, kind: str, ttl_seconds: float
    ) -> str:
        raw = json.dumps(
            {
                "session_id": session_id,
                "model_id": model_id,
                "kind": kind,
                "ttl_seconds": format(ttl_seconds, ".6f"),
                "resource": RESOURCE_ID,
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
        return hashlib.sha256(raw).hexdigest()

    def _capability(
        self,
        secret: bytes,
        lease_id: str,
        session_id: str,
        model_id: str,
        kind: str,
        fence: int,
        expires_at: float,
        nonce: bytes,
    ) -> str:
        payload = json.dumps(
            {
                "lease_id": lease_id,
                "session_id": session_id,
                "model_id": model_id,
                "kind": kind,
                "fence": int(fence),
                "expires_us": int(round(expires_at * 1_000_000)),
                "nonce": nonce.hex(),
                "resource": RESOURCE_ID,
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
        return hmac.new(secret, payload, hashlib.sha256).hexdigest()

    @staticmethod
    def _cap_hash(capability: str) -> str:
        # UTF-8 keeps malformed non-ASCII attacker input on the ordinary
        # constant-time mismatch path rather than raising a server error.
        return hashlib.sha256(capability.encode("utf-8")).hexdigest()

    def _admission_from_lease(
        self, row: sqlite3.Row, secret: bytes, now: float
    ) -> Admission:
        state = str(row["state"])
        if state == "active" and float(row["expires_at"]) > now:
            capability = self._capability(
                secret,
                row["lease_id"],
                row["session_id"],
                row["model_id"],
                row["kind"],
                int(row["fence"]),
                float(row["expires_at"]),
                bytes(row["nonce"]),
            )
            return Admission(
                status="granted",
                request_id=row["idempotency_key"],
                session_id=row["session_id"],
                model_id=row["model_id"],
                kind=row["kind"],
                lease_id=row["lease_id"],
                fence=int(row["fence"]),
                capability=capability,
                expires_at=float(row["expires_at"]),
            )
        return Admission(
            status=state,
            request_id=row["idempotency_key"],
            session_id=row["session_id"],
            model_id=row["model_id"],
            kind=row["kind"],
            lease_id=row["lease_id"],
            fence=int(row["fence"]),
            expires_at=float(row["expires_at"]),
        )

    def _request_result_locked(
        self, conn: sqlite3.Connection, key: str, secret: bytes, now: float
    ) -> Admission:
        req = conn.execute(
            "SELECT * FROM requests WHERE idempotency_key=?", (key,)
        ).fetchone()
        if req is None:
            raise LeaseNotFound("idempotency request not found")
        if req["lease_id"]:
            row = conn.execute(
                "SELECT * FROM leases WHERE lease_id=?", (req["lease_id"],)
            ).fetchone()
            if row is None:
                raise CoordinatorUnavailable("idempotency lease reference is corrupt")
            if row["state"] == "active" and float(row["expires_at"]) <= now:
                conn.execute(
                    "UPDATE leases SET state='expired',updated_at=? "
                    "WHERE lease_id=? AND state='active'",
                    (now, row["lease_id"]),
                )
                self._audit(
                    conn, now, "lease_expired", row["lease_id"], None,
                    row["session_id"], int(row["fence"]), "quarantined",
                )
                row = conn.execute(
                    "SELECT * FROM leases WHERE lease_id=?", (req["lease_id"],)
                ).fetchone()
            return self._admission_from_lease(row, secret, now)
        if req["ticket_id"]:
            row = conn.execute(
                "SELECT * FROM queue WHERE ticket_id=?", (req["ticket_id"],)
            ).fetchone()
            if row is None:
                raise CoordinatorUnavailable("idempotency queue reference is corrupt")
            if row["state"] == "queued":
                position = conn.execute(
                    """SELECT COUNT(*) AS n FROM queue
                       WHERE resource=? AND state='queued' AND queue_seq < ?""",
                    (RESOURCE_ID, int(row["queue_seq"])),
                ).fetchone()["n"]
                return Admission(
                    status="queued",
                    request_id=key,
                    session_id=row["session_id"],
                    model_id=row["model_id"],
                    kind=row["kind"],
                    ticket_id=row["ticket_id"],
                    queue_sequence=int(row["queue_seq"]),
                )
            if row["state"] == "cancelled":
                return Admission(
                    status="cancelled",
                    request_id=key,
                    session_id=row["session_id"],
                    model_id=row["model_id"],
                    kind=row["kind"],
                    ticket_id=row["ticket_id"],
                    queue_sequence=int(row["queue_seq"]),
                )
            # A promoted ticket must have been atomically linked to its lease.
            raise CoordinatorUnavailable("promoted ticket has no lease reference")
        raise CoordinatorUnavailable("idempotency request has no result reference")

    def _grant_locked(
        self,
        conn: sqlite3.Connection,
        session_id: str,
        model_id: str,
        kind: str,
        ttl_seconds: float,
        idempotency_key: str,
        request_hash: str,
        now: float,
    ) -> Admission:
        secret, _ = self._require_secrets()
        lease_id = secrets.token_urlsafe(24)
        nonce = secrets.token_bytes(32)
        fence = self._next(conn, "next_fence")
        expires_at = now + ttl_seconds
        capability = self._capability(
            secret, lease_id, session_id, model_id, kind,
            fence, expires_at, nonce,
        )
        capability_hash = self._cap_hash(capability)
        conn.execute(
            """INSERT INTO leases(
                lease_id,resource,session_id,model_id,kind,state,fence,nonce,
                capability_hash,created_at,updated_at,expires_at,
                idempotency_key,request_hash
            ) VALUES(?,?,?,?,?,'active',?,?,?,?,?,?,?,?)""",
            (
                lease_id, RESOURCE_ID, session_id, model_id, kind, fence, nonce,
                capability_hash, now, now, expires_at, idempotency_key, request_hash,
            ),
        )
        conn.execute(
            """INSERT INTO requests(idempotency_key,request_hash,lease_id,ticket_id,created_at)
               VALUES(?,?,?,NULL,?)
               ON CONFLICT(idempotency_key) DO UPDATE SET
                 lease_id=excluded.lease_id,ticket_id=NULL""",
            (idempotency_key, request_hash, lease_id, now),
        )
        self._audit(
            conn, now, "lease_granted", lease_id, None, session_id, fence,
            "granted", {"model_id": model_id, "kind": kind, "ttl": ttl_seconds},
        )
        return Admission(
            status="granted",
            request_id=idempotency_key,
            session_id=session_id,
            model_id=model_id,
            kind=kind,
            lease_id=lease_id,
            fence=fence,
            capability=capability,
            expires_at=expires_at,
        )

    def _enqueue_locked(
        self,
        conn: sqlite3.Connection,
        session_id: str,
        model_id: str,
        kind: str,
        ttl_seconds: float,
        idempotency_key: str,
        request_hash: str,
        now: float,
    ) -> Admission:
        queued = int(
            conn.execute(
                "SELECT COUNT(*) FROM queue WHERE resource=? AND state='queued'",
                (RESOURCE_ID,),
            ).fetchone()[0]
        )
        if queued >= _MAX_QUEUE_DEPTH:
            raise QueueFull("SMO admission queue is full")
        ticket_id = secrets.token_urlsafe(24)
        queue_seq = self._next(conn, "next_queue_seq")
        conn.execute(
            """INSERT INTO queue(
                ticket_id,resource,session_id,model_id,kind,idempotency_key,
                request_hash,queue_seq,ttl_seconds,state,created_at
            ) VALUES(?,?,?,?,?,?,?,?,?,'queued',?)""",
            (
                ticket_id, RESOURCE_ID, session_id, model_id, kind,
                idempotency_key, request_hash, queue_seq, ttl_seconds, now,
            ),
        )
        conn.execute(
            """INSERT INTO requests(idempotency_key,request_hash,lease_id,ticket_id,created_at)
               VALUES(?,?,NULL,?,?)""",
            (idempotency_key, request_hash, ticket_id, now),
        )
        self._audit(
            conn, now, "lease_queued", None, ticket_id, session_id, None,
            "queued", {"model_id": model_id, "queue_seq": queue_seq},
        )
        return Admission(
            status="queued",
            request_id=idempotency_key,
            session_id=session_id,
            model_id=model_id,
            kind=kind,
            ticket_id=ticket_id,
            queue_sequence=queue_seq,
        )

    def _occupant_locked(self, conn: sqlite3.Connection) -> sqlite3.Row | None:
        return conn.execute(
            """SELECT * FROM leases WHERE resource=?
               AND state IN ('active','expired') LIMIT 1""",
            (RESOURCE_ID,),
        ).fetchone()

    def _promote_next_locked(
        self, conn: sqlite3.Connection, now: float
    ) -> Admission | None:
        if self._occupant_locked(conn) is not None:
            return None
        row = conn.execute(
            """SELECT * FROM queue WHERE resource=? AND state='queued'
               ORDER BY queue_seq ASC LIMIT 1""",
            (RESOURCE_ID,),
        ).fetchone()
        if row is None:
            return None
        conn.execute(
            "UPDATE queue SET state='promoted' WHERE ticket_id=? AND state='queued'",
            (row["ticket_id"],),
        )
        grant = self._grant_locked(
            conn,
            row["session_id"],
            row["model_id"],
            row["kind"],
            float(row["ttl_seconds"]),
            row["idempotency_key"],
            row["request_hash"],
            now,
        )
        self._audit(
            conn, now, "queue_promoted", grant.lease_id, row["ticket_id"],
            row["session_id"], grant.fence, "promoted",
            {"queue_seq": int(row["queue_seq"])},
        )
        return grant

    def admit(
        self,
        session_id: str,
        model_id: str,
        idempotency_key: str | None = None,
        ttl_seconds: float | None = None,
        kind: str = "model_request",
        now: float | None = None,
    ) -> Admission:
        session_id = self._validate_identifier(session_id, "session_id")
        model_id = self._validate_identifier(model_id, "model_id")
        kind = self._validate_identifier(kind, "kind", 64)
        ttl = self._ttl(ttl_seconds)
        key = self._validate_identifier(
            idempotency_key or secrets.token_urlsafe(24), "idempotency_key", 128
        )
        request_hash = self._request_hash(session_id, model_id, kind, ttl)
        secret, _ = self._require_secrets()
        with self._tx() as conn:
            timestamp = self._now_locked(conn, now)
            existing = conn.execute(
                "SELECT request_hash FROM requests WHERE idempotency_key=?", (key,)
            ).fetchone()
            if existing is not None:
                if not hmac.compare_digest(existing["request_hash"], request_hash):
                    raise IdempotencyConflict(
                        "idempotency key was reused for a different admission request"
                    )
                return self._request_result_locked(conn, key, secret, timestamp)

            # If a released slot has queued waiters, promote the oldest before
            # considering a new arrival. This preserves strict FIFO fairness.
            if self._occupant_locked(conn) is None:
                self._promote_next_locked(conn, timestamp)
            if self._occupant_locked(conn) is None:
                return self._grant_locked(
                    conn, session_id, model_id, kind, ttl, key, request_hash, timestamp
                )
            return self._enqueue_locked(
                conn, session_id, model_id, kind, ttl, key, request_hash, timestamp
            )

    def promote_next(self, now: float | None = None) -> Admission | None:
        with self._tx() as conn:
            timestamp = self._now_locked(conn, now)
            return self._promote_next_locked(conn, timestamp)

    def _verify_lease_locked(
        self,
        conn: sqlite3.Connection,
        lease_id: str,
        session_id: str,
        fence: int,
        capability: str,
        now: float,
        event: str,
    ) -> tuple[sqlite3.Row | None, CoordinatorError | None]:
        row = conn.execute(
            "SELECT * FROM leases WHERE lease_id=?", (lease_id,)
        ).fetchone()
        if row is None:
            self._audit(conn, now, event, lease_id, None, session_id, fence,
                        "rejected", {"reason": "not_found"})
            return None, LeaseNotFound("lease not found")
        if row["session_id"] != session_id:
            self._audit(conn, now, event, lease_id, None, session_id, fence,
                        "rejected", {"reason": "owner_mismatch"})
            return row, LeaseOwnershipError("lease owner mismatch")
        if int(row["fence"]) != int(fence):
            self._audit(conn, now, event, lease_id, None, session_id, fence,
                        "rejected", {"reason": "stale_fence"})
            return row, InvalidCapability("stale fencing token")
        if row["state"] == "active" and float(row["expires_at"]) <= now:
            conn.execute(
                "UPDATE leases SET state='expired',updated_at=? "
                "WHERE lease_id=? AND state='active'",
                (now, lease_id),
            )
            self._audit(
                conn, now, "lease_expired", lease_id, None, session_id, fence,
                "quarantined",
            )
            return row, LeaseExpired("lease expired; slot remains quarantined")
        if row["state"] == "expired":
            self._audit(conn, now, event, lease_id, None, session_id, fence,
                        "rejected", {"reason": "expired_quarantined"})
            return row, LeaseExpired("lease expired; slot remains quarantined")
        if row["state"] != "active":
            self._audit(conn, now, event, lease_id, None, session_id, fence,
                        "rejected", {"reason": "inactive"})
            return row, LeaseInactive("lease is not active")
        if not isinstance(capability, str) or len(capability) != 64:
            self._audit(conn, now, event, lease_id, None, session_id, fence,
                        "rejected", {"reason": "invalid_capability"})
            return row, InvalidCapability("invalid capability")
        secret, _ = self._require_secrets()
        expected = self._capability(
            secret, row["lease_id"], row["session_id"], row["model_id"],
            row["kind"], int(row["fence"]), float(row["expires_at"]),
            bytes(row["nonce"]),
        )
        expected_hash = self._cap_hash(expected)
        supplied_hash = self._cap_hash(capability)
        if not hmac.compare_digest(
            expected.encode("ascii"), capability.encode("utf-8")
        ) or not hmac.compare_digest(
            expected_hash, row["capability_hash"]
        ) or not hmac.compare_digest(supplied_hash, row["capability_hash"]):
            self._audit(conn, now, event, lease_id, None, session_id, fence,
                        "rejected", {"reason": "invalid_capability"})
            return row, InvalidCapability("invalid capability")
        return row, None

    def begin_inference(
        self,
        lease_id: str,
        session_id: str,
        fence: int,
        capability: str,
        now: float | None = None,
    ) -> dict[str, Any]:
        """Persist a single-flight permit before forwarding an inference request.

        The gateway MUST call this before contacting Strata and MUST call
        end_inference only after the upstream request has conclusively ended.
        A process crash leaves the row durable and blocks further inference.
        """
        error: CoordinatorError | None = None
        permit: dict[str, Any] | None = None
        with self._tx() as conn:
            timestamp = self._now_locked(conn, now)
            row, error = self._verify_lease_locked(
                conn, lease_id, session_id, fence, capability, timestamp,
                "inference_begin",
            )
            if error is None and row is not None:
                inflight = conn.execute(
                    "SELECT request_id FROM inflight_requests WHERE resource=?",
                    (RESOURCE_ID,),
                ).fetchone()
                if inflight is not None:
                    error = CoordinatorUnavailable(
                        "another inference request is in flight or requires recovery"
                    )
                    self._audit(
                        conn, timestamp, "inference_begin", lease_id, None,
                        session_id, fence, "blocked",
                        {"reason": "single_flight_occupied"},
                    )
                else:
                    request_id = secrets.token_urlsafe(32)
                    conn.execute(
                        """INSERT INTO inflight_requests(
                            request_id,resource,lease_id,session_id,fence,created_at
                        ) VALUES(?,?,?,?,?,?)""",
                        (request_id, RESOURCE_ID, lease_id, session_id, int(fence), timestamp),
                    )
                    self._audit(
                        conn, timestamp, "inference_begin", lease_id, None,
                        session_id, fence, "permitted",
                        {"request_id": request_id, "model_id": row["model_id"]},
                    )
                    permit = {
                        "request_id": request_id,
                        "lease_id": lease_id,
                        "session_id": session_id,
                        "model_id": row["model_id"],
                        "kind": row["kind"],
                        "fence": int(fence),
                        "started_at": timestamp,
                    }
        if error is not None:
            raise error
        assert permit is not None
        return permit

    def end_inference(
        self,
        request_id: str,
        lease_id: str,
        session_id: str,
        fence: int,
        now: float | None = None,
    ) -> dict[str, Any]:
        request_id = self._validate_identifier(request_id, "request_id", 128)
        error: CoordinatorError | None = None
        ended = False
        with self._tx() as conn:
            timestamp = self._now_locked(conn, now)
            row = conn.execute(
                "SELECT * FROM inflight_requests WHERE request_id=?",
                (request_id,),
            ).fetchone()
            if row is None:
                # Safe idempotent completion: a prior completion or an
                # explicitly audited recovery already removed this permit.
                return {"ended": False, "request_id": request_id}
            if (
                row["lease_id"] != lease_id
                or row["session_id"] != session_id
                or int(row["fence"]) != int(fence)
            ):
                self._audit(
                    conn, timestamp, "inference_end", lease_id, None,
                    session_id, fence, "denied",
                    {"reason": "permit_owner_or_fence_mismatch"},
                )
                error = LeaseOwnershipError("in-flight permit owner mismatch")
            else:
                conn.execute(
                    "DELETE FROM inflight_requests WHERE request_id=?",
                    (request_id,),
                )
                self._audit(
                    conn, timestamp, "inference_end", lease_id, None,
                    session_id, fence, "completed",
                    {"request_id": request_id},
                )
                ended = True
        if error is not None:
            raise error
        return {"ended": ended, "request_id": request_id}

    def validate(
        self,
        lease_id: str,
        session_id: str,
        fence: int,
        capability: str,
        now: float | None = None,
    ) -> dict[str, Any]:
        error: CoordinatorError | None = None
        result: dict[str, Any] | None = None
        with self._tx() as conn:
            timestamp = self._now_locked(conn, now)
            row, error = self._verify_lease_locked(
                conn, lease_id, session_id, fence, capability, timestamp,
                "gateway_validation",
            )
            if error is None and row is not None:
                result = {
                    "valid": True,
                    "lease_id": row["lease_id"],
                    "session_id": row["session_id"],
                    "model_id": row["model_id"],
                    "kind": row["kind"],
                    "fence": int(row["fence"]),
                    "expires_at": float(row["expires_at"]),
                }
        if error is not None:
            raise error
        assert result is not None
        return result

    def renew(
        self,
        lease_id: str,
        session_id: str,
        fence: int,
        capability: str,
        ttl_seconds: float | None = None,
        now: float | None = None,
    ) -> Admission:
        ttl = self._ttl(ttl_seconds)
        error: CoordinatorError | None = None
        result: Admission | None = None
        with self._tx() as conn:
            timestamp = self._now_locked(conn, now)
            row, error = self._verify_lease_locked(
                conn, lease_id, session_id, fence, capability, timestamp,
                "lease_renew",
            )
            if error is None and row is not None:
                secret, _ = self._require_secrets()
                expires_at = timestamp + ttl
                new_capability = self._capability(
                    secret, row["lease_id"], row["session_id"], row["model_id"],
                    row["kind"], int(row["fence"]), expires_at, bytes(row["nonce"]),
                )
                new_hash = self._cap_hash(new_capability)
                conn.execute(
                    """UPDATE leases SET expires_at=?,updated_at=?,capability_hash=?
                       WHERE lease_id=? AND state='active' AND fence=?""",
                    (expires_at, timestamp, new_hash, lease_id, int(fence)),
                )
                self._audit(
                    conn, timestamp, "lease_renewed", lease_id, None,
                    session_id, fence, "renewed", {"ttl": ttl},
                )
                result = Admission(
                    status="granted",
                    request_id=row["idempotency_key"],
                    session_id=session_id,
                    model_id=row["model_id"],
                    kind=row["kind"],
                    lease_id=lease_id,
                    fence=int(fence),
                    capability=new_capability,
                    expires_at=expires_at,
                )
        if error is not None:
            raise error
        assert result is not None
        return result

    def release(
        self,
        lease_id: str,
        session_id: str,
        fence: int,
        capability: str,
        now: float | None = None,
    ) -> dict[str, Any]:
        error: CoordinatorError | None = None
        promoted: Admission | None = None
        timestamp = 0.0
        with self._tx() as conn:
            timestamp = self._now_locked(conn, now)
            row, error = self._verify_lease_locked(
                conn, lease_id, session_id, fence, capability, timestamp,
                "lease_release",
            )
            if error is None and row is not None:
                inflight = conn.execute(
                    "SELECT request_id FROM inflight_requests WHERE lease_id=?",
                    (lease_id,),
                ).fetchone()
                if inflight is not None:
                    self._audit(
                        conn, timestamp, "lease_release", lease_id, None,
                        session_id, fence, "blocked",
                        {"reason": "inference_inflight"},
                    )
                    error = CoordinatorUnavailable(
                        "cannot release a lease while its inference request is in flight"
                    )
                else:
                    conn.execute(
                        """UPDATE leases SET state='released',updated_at=?
                           WHERE lease_id=? AND state='active' AND fence=?""",
                        (timestamp, lease_id, int(fence)),
                    )
                    self._audit(
                        conn, timestamp, "lease_released", lease_id, None,
                        session_id, fence, "released",
                    )
                    promoted = self._promote_next_locked(conn, timestamp)
        if error is not None:
            raise error
        return {
            "released": True,
            "lease_id": lease_id,
            "fence": int(fence),
            "promoted": promoted.to_dict() if promoted else None,
        }

    def reap_expired(self, now: float | None = None) -> int:
        """Quarantine expired leases; never free capacity or promote by TTL alone."""
        with self._tx() as conn:
            timestamp = self._now_locked(conn, now)
            rows = conn.execute(
                """SELECT lease_id,session_id,fence FROM leases
                   WHERE resource=? AND state='active' AND expires_at<=?""",
                (RESOURCE_ID, timestamp),
            ).fetchall()
            for row in rows:
                conn.execute(
                    "UPDATE leases SET state='expired',updated_at=? WHERE lease_id=?",
                    (timestamp, row["lease_id"]),
                )
                self._audit(
                    conn, timestamp, "lease_expired", row["lease_id"], None,
                    row["session_id"], int(row["fence"]), "quarantined",
                )
            return len(rows)

    def recover(
        self,
        lease_id: str,
        admin_token: bytes | str,
        reason: str,
        liveness_confirmed: bool,
        now: float | None = None,
    ) -> dict[str, Any]:
        reason = self._validate_identifier(reason, "recovery reason", 512)
        supplied = self._as_bytes(admin_token) or b""
        supplied_hash = hashlib.sha256(supplied).digest()
        error: CoordinatorError | None = None
        promoted: Admission | None = None
        timestamp = 0.0
        with self._tx() as conn:
            timestamp = self._now_locked(conn, now)
            _, admin_hash = self._require_secrets()
            if not hmac.compare_digest(supplied_hash, admin_hash):
                self._audit(
                    conn, timestamp, "admin_recovery", lease_id, None, None,
                    None, "denied", {"reason": "invalid_admin_identity"},
                )
                error = AdminAuthorizationError("admin authorization failed")
            elif liveness_confirmed is not True:
                self._audit(
                    conn, timestamp, "admin_recovery", lease_id, None, None,
                    None, "denied", {"reason": "liveness_not_confirmed"},
                )
                error = AdminAuthorizationError(
                    "recovery requires authoritative child-stop confirmation"
                )
            else:
                row = conn.execute(
                    "SELECT * FROM leases WHERE lease_id=?", (lease_id,)
                ).fetchone()
                if row is None:
                    error = LeaseNotFound("lease not found")
                elif row["state"] not in ("active", "expired"):
                    error = LeaseInactive("lease is not recoverable")
                else:
                    conn.execute(
                        "UPDATE leases SET state='recovered',updated_at=? WHERE lease_id=?",
                        (timestamp, lease_id),
                    )
                    # The operator has explicitly attested the child stopped.
                    # Clear any crash-left gateway permit only as part of this
                    # same audited recovery transaction.
                    conn.execute(
                        "DELETE FROM inflight_requests WHERE lease_id=?",
                        (lease_id,),
                    )
                    # Advance once at recovery as an additional fence boundary;
                    # the next grant consumes the next value after this one.
                    self._next(conn, "next_fence")
                    self._audit(
                        conn, timestamp, "admin_recovery", lease_id, None,
                        row["session_id"], int(row["fence"]), "recovered",
                        {"reason": reason, "liveness_confirmed": True},
                    )
                    promoted = self._promote_next_locked(conn, timestamp)
        if error is not None:
            raise error
        return {
            "recovered": True,
            "lease_id": lease_id,
            "promoted": promoted.to_dict() if promoted else None,
        }

    def cancel(
        self,
        ticket_id: str,
        session_id: str,
        now: float | None = None,
    ) -> dict[str, Any]:
        error: CoordinatorError | None = None
        with self._tx() as conn:
            timestamp = self._now_locked(conn, now)
            row = conn.execute(
                "SELECT * FROM queue WHERE ticket_id=?", (ticket_id,)
            ).fetchone()
            if row is None:
                error = LeaseNotFound("queue ticket not found")
            elif row["session_id"] != session_id:
                self._audit(
                    conn, timestamp, "queue_cancel", None, ticket_id, session_id,
                    None, "denied", {"reason": "owner_mismatch"},
                )
                error = LeaseOwnershipError("queue ticket owner mismatch")
            elif row["state"] != "queued":
                error = LeaseInactive("queue ticket is not pending")
            else:
                conn.execute(
                    "UPDATE queue SET state='cancelled' WHERE ticket_id=?",
                    (ticket_id,),
                )
                self._audit(
                    conn, timestamp, "queue_cancel", None, ticket_id, session_id,
                    None, "cancelled",
                )
        if error is not None:
            raise error
        return {"cancelled": True, "ticket_id": ticket_id}

    def get_ticket(self, ticket_id: str, session_id: str) -> dict[str, Any]:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM queue WHERE ticket_id=?", (ticket_id,)
            ).fetchone()
            if row is None:
                raise LeaseNotFound("queue ticket not found")
            if row["session_id"] != session_id:
                raise LeaseOwnershipError("queue ticket owner mismatch")
            position = None
            if row["state"] == "queued":
                position = int(self._conn.execute(
                    """SELECT COUNT(*) AS n FROM queue WHERE resource=?
                       AND state='queued' AND queue_seq < ?""",
                    (RESOURCE_ID, int(row["queue_seq"])),
                ).fetchone()["n"]) + 1
            return {
                "ticket_id": ticket_id,
                "session_id": session_id,
                "model_id": row["model_id"],
                "state": row["state"],
                "queue_sequence": int(row["queue_seq"]),
                "position": position,
            }

    def get_lease(self, lease_id: str, session_id: str) -> Admission:
        secret, _ = self._require_secrets()
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM leases WHERE lease_id=?", (lease_id,)
            ).fetchone()
            if row is None:
                raise LeaseNotFound("lease not found")
            if row["session_id"] != session_id:
                raise LeaseOwnershipError("lease owner mismatch")
            now = float(self._clock())
            if row["state"] == "active" and float(row["expires_at"]) <= now:
                # Do not mutate from this read path. The next mutating/validate
                # operation or reaper will quarantine it; never free the slot.
                return Admission(
                    status="expired", request_id=row["idempotency_key"],
                    session_id=row["session_id"], model_id=row["model_id"],
                    kind=row["kind"], lease_id=lease_id,
                    fence=int(row["fence"]), expires_at=float(row["expires_at"]),
                )
            return self._admission_from_lease(row, secret, now)

    def queue_depth(self) -> int:
        with self._lock:
            return int(self._conn.execute(
                "SELECT COUNT(*) AS n FROM queue WHERE resource=? AND state='queued'",
                (RESOURCE_ID,),
            ).fetchone()["n"])

    def active_count(self) -> int:
        """Number of occupied slots, including expired/quarantined leases."""
        with self._lock:
            return int(self._conn.execute(
                """SELECT COUNT(*) AS n FROM leases WHERE resource=?
                   AND state IN ('active','expired')""",
                (RESOURCE_ID,),
            ).fetchone()["n"])

    def status(self) -> dict[str, Any]:
        with self._lock:
            try:
                integrity = str(
                    self._conn.execute("PRAGMA integrity_check").fetchone()[0]
                )
                degraded = self._conn.execute(
                    "SELECT value FROM meta WHERE key='degraded_reason'"
                ).fetchone()
                reason = degraded["value"] if degraded else ""
                return {
                    "ok": (
                        integrity.lower() == "ok"
                        and not reason
                        and self._secret is not None
                        and len(self._secret) >= 32
                        and self._admin_hash is not None
                    ),
                    "resource": RESOURCE_ID,
                    "capacity": 1,
                    "occupied": self.active_count(),
                    "queued": self.queue_depth(),
                    "inflight_requests": int(self._conn.execute(
                        "SELECT COUNT(*) FROM inflight_requests"
                    ).fetchone()[0]),
                    "database_integrity": integrity,
                    "degraded_reason": reason or None,
                    "secret_configured": self._secret is not None,
                    "admin_configured": self._admin_hash is not None,
                }
            except sqlite3.Error as exc:
                raise CoordinatorUnavailable("coordinator database unavailable") from exc

    def clear_degraded(
        self,
        admin_token: bytes | str,
        reason: str,
        clock_reconciled: bool = False,
        now: float | None = None,
    ) -> None:
        reason = self._validate_identifier(reason, "reconciliation reason", 512)
        supplied_hash = hashlib.sha256(self._as_bytes(admin_token) or b"").digest()
        with self._tx() as conn:
            timestamp = float(self._clock() if now is None else now)
            _, admin_hash = self._require_secrets()
            if not hmac.compare_digest(supplied_hash, admin_hash):
                self._audit(
                    conn, timestamp, "clear_degraded", None, None, None, None,
                    "denied", {"reason": "invalid_admin_identity"},
                )
                raise AdminAuthorizationError("admin authorization failed")
            current = conn.execute(
                "SELECT value FROM meta WHERE key='degraded_reason'"
            ).fetchone()
            if current and current["value"] == "clock_rollback" and not clock_reconciled:
                raise AdminAuthorizationError(
                    "clock rollback requires explicit clock_reconciled confirmation"
                )
            conn.execute(
                "UPDATE meta SET value='' WHERE key='degraded_reason'"
            )
            conn.execute(
                "UPDATE meta SET value=? WHERE key='last_clock'",
                (format(timestamp, ".6f"),),
            )
            self._audit(
                conn, timestamp, "clear_degraded", None, None, None, None,
                "cleared", {"reason": reason, "clock_reconciled": clock_reconciled},
            )

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._conn.close()
                self._closed = True

    def __enter__(self) -> "AdmissionCoordinator":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()
