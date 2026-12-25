#!/usr/bin/env python3
"""Attach the legacy Python role worker to the Rust bot's SQLite queue.

Reuses the original bot files without rewriting the role logic:
  - admin_audit_agent.py: RoleRequestWorker, admin_map helpers
  - role_db.py: encrypted data.sqlite update (uses /etc/dynastio/role_decoder.py)

Only the HTTP relay calls from RoleRequestWorker are adapted to SQLite rows
that the Rust bot already reads and writes.
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import time
import urllib.parse
from contextlib import closing
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from admin_audit_agent import RoleRequestWorker

FINAL_STATUSES = {"completed", "not_found", "rejected", "error"}
ALLOWED_ACK_STATUSES = {"updated", "removed", "unchanged", "not_found", "rejected", "error"}
SUCCESS_STATUSES = {"updated", "removed", "unchanged"}
RESET_ROLE_ALIASES = {
    "",
    "-",
    "null",
    "none",
    "reset",
    "remove",
    "clear",
    "delete",
    "сбросить",
    "снять",
    "удалить",
    "без роли",
    "без_роли",
}


def normalize_role_name(value: Any) -> str:
    """Map empty/reset aliases to an empty role name (legacy worker removes the role)."""
    if not isinstance(value, str):
        return ""
    text = value.strip()
    return "" if text.casefold() in RESET_ROLE_ALIASES else text

QUEUE_SCHEMA = """
CREATE TABLE IF NOT EXISTS role_requests (
    request_id TEXT PRIMARY KEY,
    requester_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    role_name TEXT NOT NULL,
    discord_user_id TEXT,
    requested_at REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    lease_until REAL,
    result_json TEXT,
    completed_at REAL
)
"""


class QueueRelay:
    """Minimal replacement for the legacy HTTP relay's role endpoints."""

    def __init__(self, queue_db: Path):
        self.queue_db = queue_db

    def connect(self) -> sqlite3.Connection:
        self.queue_db.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(str(self.queue_db), timeout=10)
        db.execute(QUEUE_SCHEMA)
        columns = {row[1] for row in db.execute("PRAGMA table_info(role_requests)")}
        migrations = {
            "discord_user_id": "ALTER TABLE role_requests ADD COLUMN discord_user_id TEXT",
            "lease_until": "ALTER TABLE role_requests ADD COLUMN lease_until REAL",
            "result_json": "ALTER TABLE role_requests ADD COLUMN result_json TEXT",
            "completed_at": "ALTER TABLE role_requests ADD COLUMN completed_at REAL",
        }
        for name, statement in migrations.items():
            if name not in columns:
                db.execute(statement)
        db.commit()
        return db

    @staticmethod
    def _queue_request(row: tuple[Any, ...]) -> dict[str, Any]:
        role = normalize_role_name(row[3])
        return {
            "request_id": row[0],
            "requester_id": row[1],
            "account_id": row[2],
            "role": role,
            # A reset ignores any Discord ID from older queued requests, so the
            # legacy worker removes the admin_map entry instead of adding one.
            "discord_user_id": row[4] if role else None,
        }

    def role_request(
        self, method: str, path: str, body: bytes = b"", request_id: str | None = None
    ) -> dict[str, Any]:
        parsed = urllib.parse.urlsplit(path)
        if method == "GET" and parsed.path == "/v1/role-requests":
            query = urllib.parse.parse_qs(parsed.query)
            try:
                limit = min(3, max(1, int(query.get("limit", ["3"])[0])))
            except (TypeError, ValueError):
                limit = 3
            now = time.time()
            with closing(self.connect()) as db:
                db.execute("BEGIN IMMEDIATE")
                rows = db.execute(
                    "SELECT request_id,requester_id,account_id,role_name,discord_user_id "
                    "FROM role_requests "
                    "WHERE status='pending' OR (status='leased' AND (lease_until IS NULL OR lease_until<?)) "
                    "ORDER BY requested_at LIMIT ?",
                    (now, limit),
                ).fetchall()
                for row in rows:
                    db.execute(
                        "UPDATE role_requests SET status='leased',lease_until=? WHERE request_id=?",
                        (now + 60, row[0]),
                    )
                db.commit()
            return {
                "requests": [
                    self._queue_request(row)
                    for row in rows
                ]
            }

        if method == "POST" and parsed.path == "/v1/role-requests/ack":
            try:
                value = json.loads(body.decode("utf-8"))
            except (UnicodeError, json.JSONDecodeError) as exc:
                raise ValueError("invalid role acknowledgement") from exc
            ack_request_id = value.get("request_id") if isinstance(value, dict) else None
            result_status = value.get("status") if isinstance(value, dict) else None
            if (
                not isinstance(ack_request_id, str)
                or ack_request_id != request_id
                or result_status not in ALLOWED_ACK_STATUSES
            ):
                raise ValueError("invalid role acknowledgement")
            role_name = value.get("role")
            previous_role = value.get("previous_role")
            message = value.get("message", "")
            discord_user_id = value.get("discord_user_id")
            if discord_user_id is not None and not isinstance(discord_user_id, str):
                discord_user_id = None
            safe_result = {
                "status": result_status,
                "role": role_name[:32] if isinstance(role_name, str) else "",
                "previous_role": previous_role[:32] if isinstance(previous_role, str) else None,
                "message": message[:240] if isinstance(message, str) else "",
                "discord_user_id": discord_user_id,
                "admin_map_updated": value.get("admin_map_updated") is True,
                "admin_map_removed": value.get("admin_map_removed") is True,
            }
            stored_status = (
                "completed" if result_status in SUCCESS_STATUSES else result_status
            )
            with closing(self.connect()) as db:
                row = db.execute(
                    "SELECT status FROM role_requests WHERE request_id=?",
                    (ack_request_id,),
                ).fetchone()
                if row is None:
                    raise RuntimeError("role request not found")
                if row[0] not in FINAL_STATUSES:
                    db.execute(
                        "UPDATE role_requests SET status=?,lease_until=NULL,result_json=?,completed_at=? "
                        "WHERE request_id=?",
                        (
                            stored_status,
                            json.dumps(safe_result, ensure_ascii=False),
                            time.time(),
                            ack_request_id,
                        ),
                    )
                    db.commit()
            return {"accepted": True}

        raise ValueError("unsupported relay call")


def build_worker() -> RoleRequestWorker:
    relay = QueueRelay(
        Path(os.environ.get("ROLE_QUEUE_DB", "/var/lib/atlantis-rust/role_requests.sqlite3"))
    )
    return RoleRequestWorker(
        relay,  # type: ignore[arg-type]
        Path(os.environ.get("DYNASTIO_DB_PATH", "/root/dyn_private/data.sqlite")),
        Path(os.environ.get("ROLES_JSON_PATH", "/root/dyn_private/settings/roles.json")),
        Path(os.environ.get("ROLE_DECODER_PATH", "/etc/dynastio/role_decoder.py")),
        Path(os.environ.get("ADMIN_MAP_FILE", "/etc/dynastio/admin_map.json")),
    )


def check() -> int:
    problems: list[str] = []
    try:
        import role_db
    except Exception as exc:  # noqa: BLE001
        role_db = None
        problems.append(f"role_db: {type(exc).__name__}")
    worker = build_worker()
    for label, path in (
        ("DYNASTIO_DB_PATH", worker.db_path),
        ("ROLES_JSON_PATH", worker.roles_path),
        ("ROLE_DECODER_PATH", worker.decoder_path),
    ):
        if not path.is_file():
            problems.append(f"{label} not found: {path}")
    if role_db is not None:
        if worker.roles_path.is_file():
            try:
                role_db.load_roles(worker.roles_path)
            except Exception as exc:  # noqa: BLE001
                problems.append(f"roles.json: {type(exc).__name__}: {exc}")
        if worker.decoder_path.is_file():
            try:
                role_db.load_decoder(worker.decoder_path)
            except Exception as exc:  # noqa: BLE001
                problems.append(f"role_decoder.py: {type(exc).__name__}: {exc}")
    print(json.dumps({"ok": not problems, "problems": problems}, ensure_ascii=False))
    return 0 if not problems else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="ATLANTIS legacy Python role worker")
    parser.add_argument("--once", action="store_true", help="drain queue and exit")
    parser.add_argument("--check", action="store_true", help="check configuration")
    parser.add_argument("--init", action="store_true", help="create queue schema and exit")
    args = parser.parse_args()
    if args.check:
        return check()

    worker = build_worker()
    if args.init:
        with closing(worker.relay.connect()):
            pass
        print("Role queue ready.")
        return 0
    if args.once:
        while worker.poll_once():
            pass
        return 0
    worker.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
