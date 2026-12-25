#!/usr/bin/env python3
"""Process /badges requests from the Rust bot's SQLite queue into badges.json.

The badge overlay is proxy-side: global_chat_proxy.py reads
/root/dyn_proxy/badges.json and injects the numeric badges into game traffic.
This worker never touches the encrypted game database or the ATLANTIS
container.  Each change is validated, backed up, and written atomically.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path
from typing import Any, Callable

BASE_DIR = Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

import badge_db

FINAL_STATUSES = {"completed", "not_found", "rejected", "error"}
SUCCESS_STATUSES = {"updated", "removed", "unchanged"}
MAX_BACKUPS = 50

QUEUE_SCHEMA = """
CREATE TABLE IF NOT EXISTS badge_requests (
    request_id TEXT PRIMARY KEY,
    requester_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    action TEXT NOT NULL DEFAULT 'set',
    badges TEXT NOT NULL DEFAULT '[]',
    requested_at REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    lease_until REAL,
    result_json TEXT,
    completed_at REAL
)
"""


def normalize_action(value: Any) -> str:
    if not isinstance(value, str):
        return "set"
    text = value.strip().casefold()
    return text if text in badge_db.ACTIONS else "set"


class BadgeRequestWorker:
    def __init__(
        self,
        queue_db: Path,
        badges_path: Path,
        backup_dir: Path,
        backup: Callable[[Path], None] | None = None,
        view_path: Path | None = None,
    ) -> None:
        self.queue_db = queue_db
        self.badges_path = badges_path
        self.backup_dir = backup_dir
        self._custom_backup = backup
        self.view_path = view_path
        self._view_source: tuple[int, int] | None = None

    def connect(self) -> sqlite3.Connection:
        self.queue_db.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(str(self.queue_db), timeout=10)
        db.execute(QUEUE_SCHEMA)
        columns = {row[1] for row in db.execute("PRAGMA table_info(badge_requests)")}
        migrations = {
            "action": "ALTER TABLE badge_requests ADD COLUMN action TEXT NOT NULL DEFAULT 'set'",
            "badges": "ALTER TABLE badge_requests ADD COLUMN badges TEXT NOT NULL DEFAULT '[]'",
            "lease_until": "ALTER TABLE badge_requests ADD COLUMN lease_until REAL",
            "result_json": "ALTER TABLE badge_requests ADD COLUMN result_json TEXT",
            "completed_at": "ALTER TABLE badge_requests ADD COLUMN completed_at REAL",
        }
        for name, statement in migrations.items():
            if name not in columns:
                db.execute(statement)
        db.commit()
        return db

    def init_queue(self) -> None:
        with closing(self.connect()):
            pass

    def _backup_badges(self, config_path: Path) -> None:
        if self._custom_backup is not None:
            self._custom_backup(config_path)
            return
        if not config_path.is_file():
            return
        try:
            self.backup_dir.mkdir(parents=True, exist_ok=True)
            os.chmod(self.backup_dir, 0o700)
            stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
            target = self.backup_dir / f"badges-{stamp}-{time.time_ns()}.json"
            shutil.copy2(config_path, target)
            os.chmod(target, 0o600)
            backups = sorted(
                self.backup_dir.glob("badges-*.json"),
                key=lambda p: p.stat().st_mtime_ns,
                reverse=True,
            )
            for old in backups[MAX_BACKUPS:]:
                try:
                    old.unlink()
                except OSError:
                    pass
        except OSError as exc:
            raise badge_db.BadgeUpdateError("badges_backup_failed") from exc

    def publish_view(self, force: bool = False) -> bool:
        """Copy badges.json to a bot-readable snapshot (best effort)."""
        if self.view_path is None:
            return False
        try:
            if self.badges_path.is_file():
                st = self.badges_path.stat()
                signature = (st.st_mtime_ns, st.st_size)
                if not force and signature == self._view_source:
                    return False
                raw = self.badges_path.read_bytes()
            else:
                signature = (0, 0)
                if not force and signature == self._view_source:
                    return False
                raw = b"{}\n"
        except OSError:
            return False
        tmp_name: str | None = None
        try:
            self.view_path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(
                prefix=".badges_view.", dir=str(self.view_path.parent)
            )
            with os.fdopen(fd, "wb") as handle:
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(tmp_name, 0o640)
            os.replace(tmp_name, self.view_path)
            tmp_name = None
            self._view_source = signature
            return True
        except OSError:
            return False
        finally:
            if tmp_name is not None:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass

    def _lease(self, limit: int) -> list[dict[str, Any]]:
        now = time.time()
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            rows = db.execute(
                "SELECT request_id,requester_id,account_id,action,badges "
                "FROM badge_requests "
                "WHERE status='pending' OR (status='leased' AND (lease_until IS NULL OR lease_until<?)) "
                "ORDER BY requested_at LIMIT ?",
                (now, limit),
            ).fetchall()
            for row in rows:
                db.execute(
                    "UPDATE badge_requests SET status='leased',lease_until=? WHERE request_id=?",
                    (now + 60, row[0]),
                )
            db.commit()
        return [
            {
                "request_id": row[0],
                "requester_id": row[1],
                "account_id": row[2],
                "action": normalize_action(row[3]),
                "badges": row[4],
            }
            for row in rows
        ]

    @staticmethod
    def _decode_badges(raw: Any) -> list[int]:
        if not isinstance(raw, str):
            raise badge_db.BadgeUpdateError("invalid_badge_list")
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise badge_db.BadgeUpdateError("invalid_badge_list") from exc
        return badge_db.validate_badge_numbers(data)

    def _handle(self, req: dict[str, Any]) -> None:
        request_id = req["request_id"]
        account_id = req["account_id"]
        action = normalize_action(req.get("action"))
        result: dict[str, Any] = {
            "status": "error",
            "action": action,
            "previous_badges": [],
            "badges": [],
            "message": "",
        }
        try:
            numbers = self._decode_badges(req.get("badges", "[]"))
            backup = self._backup_badges if self._custom_backup is None else self._custom_backup
            outcome = badge_db.apply_badge_update(
                self.badges_path,
                account_id,
                numbers,
                backup=backup,
                action=action,
            )
            result.update(outcome)
            stored_status = (
                "completed" if outcome["status"] in SUCCESS_STATUSES else "error"
            )
            self.publish_view(force=True)
        except Exception as exc:  # noqa: BLE001 - reported back to Discord safely
            result["status"] = "error"
            result["message"] = f"Ошибка обновления значков: {type(exc).__name__}: {str(exc)[:140]}"
            stored_status = "error"

        with closing(self.connect()) as db:
            row = db.execute(
                "SELECT status FROM badge_requests WHERE request_id=?", (request_id,)
            ).fetchone()
            if row is not None and row[0] not in FINAL_STATUSES:
                db.execute(
                    "UPDATE badge_requests SET status=?,lease_until=NULL,result_json=?,completed_at=? "
                    "WHERE request_id=?",
                    (
                        stored_status,
                        json.dumps(result, ensure_ascii=False, separators=(",", ":")),
                        time.time(),
                        request_id,
                    ),
                )
                db.commit()
        print(
            f"Processed /badges request {str(request_id)[:8]} "
            f"({account_id} {action} {result.get('badges')}): {result['status']}",
            flush=True,
        )

    def poll_once(self) -> bool:
        requests = self._lease(3)
        if not requests:
            return False
        for request in requests:
            self._handle(request)
        return True

    def run(self) -> None:
        last_err = None
        while True:
            try:
                worked = self.poll_once()
                self.publish_view()
                last_err = None
                time.sleep(0.5 if worked else 2.5)
            except Exception as exc:  # noqa: BLE001 - keep worker alive
                name = type(exc).__name__
                if name != last_err:
                    print(f"Badge worker retry: {name}: {exc}", flush=True)
                    last_err = name
                time.sleep(5)


def build_worker() -> BadgeRequestWorker:
    env = os.environ
    return BadgeRequestWorker(
        Path(env.get("BADGE_QUEUE_DB", "/var/lib/atlantis-rust/badge_requests.sqlite3")),
        Path(env.get("BADGE_JSON_PATH", "/root/dyn_proxy/badges.json")),
        Path(env.get("BADGE_BACKUP_DIR", "/root/dyn_proxy/badge_backups")),
        view_path=Path(
            env.get("BADGE_VIEW_PATH", "/var/lib/atlantis-rust/badges_view.json")
        ),
    )


def check() -> int:
    problems: list[str] = []
    worker = build_worker()
    try:
        with closing(worker.connect()):
            pass
    except Exception as exc:  # noqa: BLE001
        problems.append(f"BADGE_QUEUE_DB: {type(exc).__name__}: {exc}")
    if worker.badges_path.exists():
        try:
            mapping = badge_db.load_badges_mapping(worker.badges_path)
            bad = [k for k, v in mapping.items() if not isinstance(v, list)]
            if bad:
                problems.append(f"BADGE_JSON_PATH: {len(bad)} non-list entries")
            print(f"badges.json entries: {len(mapping)}", flush=True)
        except Exception as exc:  # noqa: BLE001
            problems.append(f"BADGE_JSON_PATH: {type(exc).__name__}: {exc}")
    elif not worker.badges_path.parent.is_dir():
        problems.append(f"BADGE_JSON_PATH parent not found: {worker.badges_path.parent}")
    if worker.view_path is not None:
        view_parent = worker.view_path.parent
        if not view_parent.is_dir() and not view_parent.parent.is_dir():
            problems.append(f"BADGE_VIEW_PATH parent not found: {view_parent}")
    print(json.dumps({"ok": not problems, "problems": problems}, ensure_ascii=False))
    return 0 if not problems else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="ATLANTIS badge overlay worker")
    parser.add_argument("--once", action="store_true", help="drain queue and exit")
    parser.add_argument("--check", action="store_true", help="check configuration")
    parser.add_argument("--init", action="store_true", help="create queue schema and exit")
    args = parser.parse_args()
    worker = build_worker()
    if args.check:
        return check()
    if args.init:
        worker.init_queue()
        print("Badge queue ready.")
        return 0
    if args.once:
        worker.publish_view()
        while worker.poll_once():
            pass
        worker.publish_view()
        return 0
    worker.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
