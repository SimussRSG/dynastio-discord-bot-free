"""VPS-side admin command audit tailer & /role queue worker for ARIZONA PVP Discord bot."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import sqlite3
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

# Allow importing role_db from global-chat bridge if installed alongside
for candidate in ("/opt/dynastio-global-chat/bridge", str(Path(__file__).resolve().parent / "global-chat" / "bridge")):
    if os.path.isdir(candidate) and candidate not in sys.path:
        sys.path.append(candidate)

ROLE_KEY_CONTEXT = b"arizona-role-command-v1"

# Example line in dynastio.log:
# 2026-11-25T17:35:45.874508350+00:00 WARN dynastio::modules::cheat - [USER][CHEAT] Some("google:112206996388027549246") Simuss command:set_coins 100000
CHEAT_LOG_RE = re.compile(
    r'^(?P<ts>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?P<tz>Z|[+-]\d{2}:\d{2})\s+'
    r'\w+\s+\S+\s+-\s+\[USER\]\[CHEAT\]\s+'
    r'(?:Some\("(?P<account_id>[^"]*)"\)|None|(?P<raw_id>\S+))\s+'
    r'(?P<nickname>.+)\s+command:\s*(?P<command>.+?)\s*$'
)
WEB_CMD_LOG_RE = re.compile(
    r'^(?P<ts>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?P<tz>Z|[+-]\d{2}:\d{2})\s+'
    r'\w+\s+\S+\s+-\s+\[WEB\]\[COMMAND\]\s+(?P<command>.+?)\s*$'
)
IGNORED_WEB_COMMANDS = (
    "Global chat message sent",
    "Items given",
    "Inventory cleared",
    "PM sent",
    "Granted halloweencoin",
    "Player offline",
    "Player killed",
    "Invalid count",
    "Invalid coin count",
    "Unknown action",
    "Command failed:",
    "Usage error:",
)


def load_admin_map(path: Path) -> dict[str, list[str]]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            out: dict[str, list[str]] = {}
            for k, v in raw.items():
                if isinstance(v, str) and v.isdigit():
                    out[str(k)] = [v]
                elif isinstance(v, list):
                    ids = [str(x) for x in v if str(x).isdigit()]
                    if ids:
                        out[str(k)] = ids
            return out
    except (OSError, ValueError):
        pass
    return {}


def save_admin_map(path: Path, mapping: dict[str, list[str]]) -> bool:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(mapping, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        tmp.replace(path)
        return True
    except OSError:
        return False


def format_utc(ts_str: str, tz_str: str) -> str:
    try:
        dt = datetime.fromisoformat(ts_str + ("+00:00" if tz_str == "Z" else tz_str))
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    except ValueError:
        return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


class RelayClient:
    def __init__(self, url: str, secret: str, ca_file: str):
        self.url = url.rstrip("/")
        self.secret = secret
        self.context = ssl.create_default_context(cafile=ca_file)

    def send_audit_event(self, event_id: str, content: str) -> None:
        path = "/v1/events"
        payload = {
            "event_id": event_id,
            "kind": "event",
            "content": content,
            "mention_user_ids": [],
        }
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        timestamp = str(int(time.time()))
        sig = hmac.new(
            self.secret.encode("utf-8"),
            timestamp.encode("ascii") + b"\n" + event_id.encode("ascii") + b"\n" + body,
            hashlib.sha256,
        ).hexdigest()
        req = urllib.request.Request(
            self.url + path,
            data=body,
            headers={
                "Content-Type": "application/json",
                "User-Agent": "ArizonaAuditAgent/1.0",
                "X-Audit-Timestamp": timestamp,
                "X-Audit-Event-Id": event_id,
                "X-Audit-Signature": sig,
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10, context=self.context) as resp:
            if resp.status not in (200, 202):
                raise RuntimeError(f"Relay rejected audit event ({resp.status})")

    def role_request(self, method: str, path: str, body: bytes = b"", request_id: str | None = None) -> dict:
        rid = request_id or uuid.uuid4().hex
        timestamp = str(int(time.time()))
        key = hmac.new(self.secret.encode("utf-8"), ROLE_KEY_CONTEXT, hashlib.sha256).digest()
        signed = (
            timestamp.encode("ascii") + b"\n" + rid.encode("ascii") + b"\n"
            + method.encode("ascii") + b"\n" + path.encode("ascii") + b"\n" + body
        )
        sig = hmac.new(key, signed, hashlib.sha256).hexdigest()
        headers = {
            "User-Agent": "ArizonaAuditAgent/1.0",
            "X-Audit-Timestamp": timestamp,
            "X-Audit-Event-Id": rid,
            "X-Audit-Signature": sig,
        }
        if body:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.url + path, data=(body if body else None), headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=10, context=self.context) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return json.loads(raw) if raw else {}


class AuditLogWatcher:
    def __init__(self, log_path: Path, cursor_path: Path, admin_map_path: Path, relay: RelayClient):
        self.log_path = log_path
        self.cursor_path = cursor_path
        self.admin_map_path = admin_map_path
        self.relay = relay
        self.inode: int | None = None
        self.offset: int = 0
        self._load_cursor()

    def _load_cursor(self) -> None:
        try:
            data = json.loads(self.cursor_path.read_text(encoding="utf-8"))
            self.inode = int(data["inode"])
            self.offset = int(data["offset"])
        except (OSError, ValueError, KeyError, TypeError):
            if self.log_path.is_file():
                st = self.log_path.stat()
                self.inode = st.st_ino
                self.offset = st.st_size
                self._save_cursor()

    def _save_cursor(self) -> None:
        try:
            self.cursor_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.cursor_path.with_suffix(".tmp")
            tmp.write_text(json.dumps({"inode": self.inode, "offset": self.offset}), encoding="utf-8")
            tmp.replace(self.cursor_path)
        except OSError:
            pass

    def _process_line(self, line: str, line_offset: int) -> None:
        stripped = line.strip()
        m = CHEAT_LOG_RE.match(stripped)
        if m:
            account_id = (m.group("account_id") or m.group("raw_id") or "unknown").strip() or "unknown"
            nickname = m.group("nickname").strip().replace('"', "'")
            command = m.group("command").strip().replace("`", "'")
            utc_time = format_utc(m.group("ts"), m.group("tz"))

            admin_map = load_admin_map(self.admin_map_path)
            discord_ids = admin_map.get(account_id, [])
            if discord_ids:
                identity = ", ".join(f"<@{uid}>" for uid in discord_ids)
            else:
                label = nickname or account_id
                identity = f"⚠️ Вне списка ({label})"

            content = f'[ADMIN] {identity} ({account_id}) под ником "{nickname}" использовал команду `{command}` — {utc_time}'
            event_id = "cmd-audit-" + hashlib.sha256(f"{self.inode}:{line_offset}:{line}".encode("utf-8")).hexdigest()[:40]
            self.relay.send_audit_event(event_id, content)
            print(f"Sent admin audit: {account_id} ({nickname}) -> /cmd {command[:60]}", flush=True)
            return

        wm = WEB_CMD_LOG_RE.match(stripped)
        if wm:
            command = wm.group("command").strip().replace("`", "'")
            if any(command.startswith(prefix) for prefix in IGNORED_WEB_COMMANDS):
                return
            utc_time = format_utc(wm.group("ts"), wm.group("tz"))
            content = f'[ADMIN] 🌐 WEB API (web:api) под ником "WEB-API" использовал команду `{command}` — {utc_time}'
            event_id = "web-audit-" + hashlib.sha256(f"{self.inode}:{line_offset}:{line}".encode("utf-8")).hexdigest()[:40]
            self.relay.send_audit_event(event_id, content)
            print(f"Sent web-cmd audit: {command[:60]}", flush=True)

    def poll_once(self) -> bool:
        if not self.log_path.is_file():
            return False
        st = self.log_path.stat()
        if self.inode != st.st_ino or st.st_size < self.offset:
            self.inode = st.st_ino
            self.offset = 0
        if st.st_size == self.offset:
            return False
        processed = False
        with self.log_path.open("rb") as fh:
            fh.seek(self.offset)
            while True:
                line_start = fh.tell()
                raw = fh.readline()
                if not raw or not raw.endswith(b"\n"):
                    break
                line = raw.decode("utf-8", "replace")
                self._process_line(line, line_start)
                self.offset = fh.tell()
                processed = True
        if processed:
            self._save_cursor()
        return processed

    def run(self) -> None:
        last_err = None
        while True:
            try:
                worked = self.poll_once()
                last_err = None
                time.sleep(0.5 if worked else 1.5)
            except Exception as exc:
                name = type(exc).__name__
                if name != last_err:
                    print(f"Audit log watcher retry: {name}: {exc}", flush=True)
                    last_err = name
                time.sleep(3)


class RoleRequestWorker:
    def __init__(self, relay: RelayClient, db_path: Path, roles_path: Path, decoder_path: Path, admin_map_path: Path):
        self.relay = relay
        self.db_path = db_path
        self.roles_path = roles_path
        self.decoder_path = decoder_path
        self.admin_map_path = admin_map_path

    def _backup_db(self, src_conn: sqlite3.Connection) -> None:
        backup_path = self.db_path.with_suffix(".sqlite.rolebak")
        tmp_path = backup_path.with_name(f".{backup_path.name}.{os.getpid()}.tmp")
        dst_conn = sqlite3.connect(str(tmp_path), timeout=10)
        try:
            src_conn.backup(dst_conn)
        except Exception:
            dst_conn.close()
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        else:
            dst_conn.close()
        os.replace(tmp_path, backup_path)

    def _handle_one(self, req: dict) -> None:
        request_id = req["request_id"]
        account_id = req["account_id"]
        role_name = req.get("role", "") or ""
        discord_user_id = req.get("discord_user_id")

        ack: dict = {
            "request_id": request_id,
            "role": role_name,
            "discord_user_id": discord_user_id,
            "admin_map_updated": False,
            "admin_map_removed": False,
        }

        try:
            import role_db

            if not self.decoder_path.is_file():
                ack["status"] = "error"
                ack["message"] = (
                    f"Декодер базы ролей ({self.decoder_path}) не установлен на VPS. "
                    "Для записи ролей в зашифрованную data.sqlite нужен файл декодера."
                )
            else:
                roles = role_db.load_roles(self.roles_path)
                decoder = role_db.load_decoder(self.decoder_path)
                con = sqlite3.connect(self.db_path, timeout=10)
                try:
                    res = role_db.apply_role_update(con, account_id, role_name, roles, decoder, self._backup_db)
                finally:
                    con.close()
                ack["status"] = res["status"]
                if "previous_role" in res:
                    ack["previous_role"] = res["previous_role"]

                if discord_user_id and res["status"] in {"updated", "unchanged"}:
                    mapping = load_admin_map(self.admin_map_path)
                    ids = mapping.get(account_id, [])
                    if discord_user_id not in ids:
                        ids.append(discord_user_id)
                    mapping[account_id] = ids
                    ack["admin_map_updated"] = save_admin_map(self.admin_map_path, mapping)
                elif not role_name and res["status"] in {"removed", "unchanged"}:
                    mapping = load_admin_map(self.admin_map_path)
                    if account_id in mapping:
                        mapping.pop(account_id, None)
                        ack["admin_map_removed"] = save_admin_map(self.admin_map_path, mapping)
        except Exception as exc:
            ack["status"] = "error"
            ack["message"] = f"Ошибка обновления роли: {type(exc).__name__}: {str(exc)[:140]}"

        body = json.dumps(ack, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.relay.role_request("POST", "/v1/role-requests/ack", body=body, request_id=request_id)
        print(f"Processed /role request {request_id[:8]} ({account_id} -> '{role_name}'): {ack['status']}", flush=True)

    def poll_once(self) -> bool:
        data = self.relay.role_request("GET", "/v1/role-requests?limit=3")
        requests = data.get("requests") if isinstance(data, dict) else None
        if not requests:
            return False
        for req in requests:
            self._handle_one(req)
        return True

    def run(self) -> None:
        last_err = None
        while True:
            try:
                worked = self.poll_once()
                last_err = None
                time.sleep(0.5 if worked else 2.5)
            except Exception as exc:
                name = type(exc).__name__
                if name != last_err:
                    print(f"Role worker retry: {name}: {exc}", flush=True)
                    last_err = name
                time.sleep(5)


def main() -> int:
    relay_url = os.environ["DISCORD_GAME_CHAT_URL"].strip()
    relay_secret = os.environ["DISCORD_GAME_CHAT_SECRET"].strip()
    relay_ca = os.environ["DISCORD_GAME_CHAT_CA_FILE"].strip()
    log_path = Path(os.environ.get("DYNASTIO_LOG_PATH", "/root/dyn_private/logs/dynastio.log"))
    cursor_path = Path(os.environ.get("AUDIT_CURSOR_PATH", "/var/lib/dynastio-global-chat/audit_cursor.json"))
    admin_map_path = Path(os.environ.get("ADMIN_MAP_FILE", "/etc/dynastio/admin_map.json"))
    db_path = Path(os.environ.get("DYNASTIO_DB_PATH", "/root/dyn_private/data.sqlite"))
    roles_path = Path(os.environ.get("ROLES_JSON_PATH", "/root/dyn_private/settings/roles.json"))
    decoder_path = Path(os.environ.get("ROLE_DECODER_PATH", "/etc/dynastio/role_decoder.py"))

    relay = RelayClient(relay_url, relay_secret, relay_ca)
    watcher = AuditLogWatcher(log_path, cursor_path, admin_map_path, relay)
    role_worker = RoleRequestWorker(relay, db_path, roles_path, decoder_path, admin_map_path)

    print("Arizona audit & role agent started.", flush=True)
    threading.Thread(target=role_worker.run, name="role-worker", daemon=True).start()
    watcher.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
