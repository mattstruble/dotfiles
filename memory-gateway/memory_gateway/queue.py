import json
import sqlite3
import threading
import time
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path

from .arms.base import IngestItem
from .scope import scope_name

MAX_AGE_S = 24 * 3600
MAX_BACKOFF_S = 3600.0

_SCHEMA = """
CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    payload TEXT NOT NULL,
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
    item_id INTEGER NOT NULL REFERENCES items(id),
    arm TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',  -- pending | done | failed | skipped
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt REAL NOT NULL,
    last_error TEXT,
    PRIMARY KEY (item_id, arm)
);
CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(arm, status, item_id);
CREATE TABLE IF NOT EXISTS revocations (
    item_id INTEGER PRIMARY KEY REFERENCES items(id),
    revoked REAL NOT NULL,
    reason TEXT,
    settled REAL  -- NULL until every arm holding the item has superseded it
);
CREATE TABLE IF NOT EXISTS revocation_arms (
    item_id INTEGER NOT NULL REFERENCES items(id),
    arm TEXT NOT NULL,
    confirmed REAL NOT NULL,  -- the arm's forget for this revoked item finished
    PRIMARY KEY (item_id, arm)
);
"""


def _encode(item: IngestItem) -> str:
    d = asdict(item)
    d["timestamp"] = item.timestamp.isoformat()
    return json.dumps(d)


def _decode(payload: str) -> IngestItem:
    d = json.loads(payload)
    d["timestamp"] = datetime.fromisoformat(d["timestamp"])
    return IngestItem(**d)


class DurableQueue:
    """SQLite-backed ingest queue with one delivery row per (item, arm)."""

    def __init__(self, path: Path, backoff_base_s: float = 1.0):
        self._db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._db.execute("PRAGMA journal_mode=WAL")
        # the owner's scope of a stored project, so review matches the owner's dotted
        # project and the canonical sandbox binding that writes to the same scope
        self._db.create_function(
            "owner_scope", 1, lambda p: scope_name(None, p), deterministic=True
        )
        self._lock = threading.Lock()
        self._backoff_base_s = backoff_base_s
        self._db.executescript(_SCHEMA)

    def close(self) -> None:
        self._db.close()

    def enqueue(
        self, item: IngestItem, arms: list[str], skipped: dict[str, str] | None = None
    ) -> int:
        """`skipped` maps arm -> reason; those arms get a 'skipped' row and no delivery."""
        now = time.time()
        with self._lock:
            self._db.execute("BEGIN")
            try:
                cur = self._db.execute(
                    "INSERT INTO items(payload, created) VALUES (?, ?)", (_encode(item), now)
                )
                item_id = cur.lastrowid
                self._db.executemany(
                    "INSERT INTO deliveries(item_id, arm, next_attempt) VALUES (?, ?, ?)",
                    [(item_id, arm, now) for arm in arms],
                )
                if skipped:
                    self._db.executemany(
                        "INSERT INTO deliveries(item_id, arm, status, next_attempt, last_error) "
                        "VALUES (?, ?, 'skipped', ?, ?)",
                        [(item_id, arm, now, why) for arm, why in skipped.items()],
                    )
                self._db.execute("COMMIT")
            except Exception:  # any failure must release the shared connection's transaction
                self._db.execute("ROLLBACK")
                raise
        return item_id

    def next_for(self, arm: str) -> tuple[int, IngestItem] | None:
        """Oldest undelivered item for the arm if due; None if none or still backing off.

        Head-of-line: a backing-off head blocks later items so order is preserved.
        """
        with self._lock:
            row = self._db.execute(
                "SELECT d.item_id, i.payload, d.next_attempt, i.created FROM deliveries d "
                "JOIN items i ON i.id = d.item_id "
                "WHERE d.arm = ? AND d.status = 'pending' ORDER BY d.item_id LIMIT 1",
                (arm,),
            ).fetchone()
        if row is None or row[2] > time.time():
            return None
        return row[0], _decode(row[1])

    def mark_done(self, item_id: int, arm: str) -> None:
        self._set(item_id, arm, "UPDATE deliveries SET status='done' WHERE item_id=? AND arm=?")

    def mark_failed_attempt(self, item_id: int, arm: str, error: str) -> None:
        """Schedule a retry with exponential backoff; give up after 24h."""
        now = time.time()
        with self._lock:
            created, attempts, current = self._db.execute(
                "SELECT i.created, d.attempts, d.status FROM deliveries d "
                "JOIN items i ON i.id=d.item_id WHERE d.item_id=? AND d.arm=?",
                (item_id, arm),
            ).fetchone()
            if current != "pending":  # revoked while this delivery was in flight: no retry
                return
            attempts += 1
            if now - created > MAX_AGE_S:
                status, delay = "failed", 0.0
            else:
                status = "pending"
                delay = min(self._backoff_base_s * 2 ** (attempts - 1), MAX_BACKOFF_S)
            self._db.execute(
                "UPDATE deliveries SET status=?, attempts=?, next_attempt=?, last_error=? "
                "WHERE item_id=? AND arm=?",
                (status, attempts, now + delay, error, item_id, arm),
            )

    # --- review of sandbox-written items ------------------------------------
    # Sandbox ingests carry origin='sandbox' and the server-assigned session_id in the
    # payload. Only the owner user's items are listed: arms cannot scope a forget to
    # another user.

    _SANDBOX = (
        "json_extract(i.payload,'$.origin')='sandbox' "
        "AND COALESCE(json_extract(i.payload,'$.user'), ?) = ?"
    )

    @staticmethod
    def _review_row(row: tuple) -> dict:
        item_id, payload, created, revoked = row
        d = json.loads(payload)
        return {
            "id": item_id,
            "session_id": d.get("session_id"),
            "project": d.get("project"),
            "user": d.get("user"),
            "doc_id": d.get("doc_id"),
            "timestamp": d.get("timestamp"),
            "created": datetime.fromtimestamp(created, tz=timezone.utc).isoformat(),
            "text": d.get("text", ""),
            "revoked": revoked is not None,
        }

    _REVIEW_SELECT = (
        "SELECT i.id, i.payload, i.created, r.revoked FROM items i "
        "LEFT JOIN revocations r ON r.item_id = i.id WHERE "
    )

    def sandbox_items(self, owner: str, project: str | None, limit: int) -> list[dict]:
        """Sandbox items of `project` (None = global), newest first, that are not revoked or
        whose revocation is not settled (`revoked` is then true) so it can be retried.
        Items match on the owner's scope, not the raw string: ``ml.demo-bot`` lists what a
        sandbox bound to ``ml_demo-bot`` wrote."""
        with self._lock:
            rows = self._db.execute(
                self._REVIEW_SELECT + self._SANDBOX
                + " AND owner_scope(json_extract(i.payload,'$.project')) = ? AND r.settled IS NULL "
                "ORDER BY i.id DESC LIMIT ?",
                (owner, owner, scope_name(None, project), limit),
            ).fetchall()
        return [self._review_row(r) for r in rows]

    def sandbox_item(self, owner: str, item_id: int) -> dict | None:
        with self._lock:
            row = self._db.execute(
                self._REVIEW_SELECT + self._SANDBOX + " AND i.id = ?", (owner, owner, item_id)
            ).fetchone()
        return self._review_row(row) if row else None

    def sandbox_session_items(self, owner: str, session_id: str) -> list[dict]:
        """Every sandbox item of the session (revoked ones included), oldest first."""
        with self._lock:
            rows = self._db.execute(
                self._REVIEW_SELECT + self._SANDBOX
                + " AND json_extract(i.payload,'$.session_id') = ? ORDER BY i.id",
                (owner, owner, session_id),
            ).fetchall()
        return [self._review_row(r) for r in rows]

    def unconfirmed_arms(self, item_id: int) -> list[str]:
        """Arms that hold the item and have not yet confirmed its supersede. Empty once the
        revocation is settled, so a retry never re-asks what already finished."""
        with self._lock:
            rows = self._db.execute(
                "SELECT d.arm FROM deliveries d WHERE d.item_id=? AND d.status='done' "
                "AND NOT EXISTS (SELECT 1 FROM revocations r WHERE r.item_id=d.item_id "
                "AND r.settled IS NOT NULL) "
                "AND NOT EXISTS (SELECT 1 FROM revocation_arms a WHERE a.item_id=d.item_id "
                "AND a.arm=d.arm) ORDER BY d.arm",
                (item_id,),
            ).fetchall()
        return [r[0] for r in rows]

    def confirm_arm(self, item_id: int, arm: str) -> None:
        with self._lock:
            self._db.execute(
                "INSERT OR IGNORE INTO revocation_arms(item_id, arm, confirmed) VALUES (?, ?, ?)",
                (item_id, arm, time.time()),
            )

    def unconfirm_arm(self, item_id: int, arm: str) -> None:
        with self._lock:
            self._db.execute(
                "DELETE FROM revocation_arms WHERE item_id=? AND arm=?", (item_id, arm)
            )

    def revocation_reason(self, item_id: int) -> str | None:
        with self._lock:
            row = self._db.execute(
                "SELECT reason FROM revocations WHERE item_id=?", (item_id,)
            ).fetchone()
        return None if row is None else (row[0] or "revoked")

    def settle(self, item_ids: list[int]) -> None:
        """Mark revocations complete: no arm holds the items any more."""
        with self._lock:
            self._db.executemany(
                "UPDATE revocations SET settled=? WHERE item_id=? AND settled IS NULL",
                [(time.time(), i) for i in item_ids],
            )

    def unsettle(self, item_id: int) -> None:
        with self._lock:
            self._db.execute("UPDATE revocations SET settled=NULL WHERE item_id=?", (item_id,))

    def revoke(self, item_ids: list[int], reason: str) -> None:
        """Record the revocation (idempotent) and stop undelivered deliveries."""
        now = time.time()
        with self._lock:
            self._db.execute("BEGIN")
            try:
                for item_id in item_ids:
                    self._db.execute(
                        "INSERT OR IGNORE INTO revocations(item_id, revoked, reason) VALUES (?, ?, ?)",
                        (item_id, now, reason),
                    )
                    self._db.execute(
                        "UPDATE deliveries SET status='skipped', last_error='revoked' "
                        "WHERE item_id=? AND status IN ('pending','failed')",
                        (item_id,),
                    )
                self._db.execute("COMMIT")
            except Exception:
                self._db.execute("ROLLBACK")
                raise

    def _set(self, item_id: int, arm: str, sql: str) -> None:
        with self._lock:
            self._db.execute(sql, (item_id, arm))

    def depth(self) -> int:
        with self._lock:
            return self._db.execute(
                "SELECT COUNT(*) FROM deliveries WHERE status='pending'"
            ).fetchone()[0]

    def failed(self) -> int:
        with self._lock:
            return self._db.execute(
                "SELECT COUNT(*) FROM deliveries WHERE status='failed'"
            ).fetchone()[0]
