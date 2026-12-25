"""Safe updates for the Dynast.io badge overlay (badges.json).

The proxy only cares about account_id -> list of numeric badge IDs.  Updates
are validated, backed up, and written atomically while holding a lock so the
running proxy never sees a partially written file.  Unknown accounts and all
other entries in the file are preserved as-is.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator

try:  # Linux VPS; Windows test runs simply skip advisory locking.
    import fcntl
except ImportError:  # pragma: no cover - Windows only
    fcntl = None  # type: ignore[assignment]

GAME_ID_PATTERN = re.compile(r"(?:google|steam|discord|facebook|yandex):[0-9]{1,32}\Z")
NUMBER_PATTERN = re.compile(r"[0-9]{1,3}\Z")
MIN_BADGE = 0
MAX_BADGE = 34
MAX_BADGES = 64
ACTIONS = {"set", "add", "remove", "reset"}
RESET_ALIASES = {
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
    "нет",
}


class BadgeUpdateError(Exception):
    """Expected, safe-to-report error while processing a badge request."""


def validate_account_id(account_id: str) -> None:
    if not isinstance(account_id, str) or not GAME_ID_PATTERN.fullmatch(account_id):
        raise BadgeUpdateError("invalid_game_id")


def parse_badge_numbers(raw: str) -> list[int]:
    """Parse a comma/space-separated list of badge IDs; reset aliases mean empty."""
    if not isinstance(raw, str):
        raise BadgeUpdateError("invalid_badge_list")
    text = raw.strip()
    if text.casefold() in RESET_ALIASES:
        return []
    parts = [part for part in re.split(r"[,;\s]+", text) if part]
    if not parts:
        return []
    if len(parts) > MAX_BADGES:
        raise BadgeUpdateError("too_many_badges")
    numbers: list[int] = []
    for part in parts:
        if not NUMBER_PATTERN.fullmatch(part):
            raise BadgeUpdateError("invalid_badge_list")
        number = int(part)
        if number < MIN_BADGE or number > MAX_BADGE:
            raise BadgeUpdateError("invalid_badge_list")
        numbers.append(number)
    return numbers


def validate_badge_numbers(badges: Iterable[int]) -> list[int]:
    if isinstance(badges, (str, bytes)):
        raise BadgeUpdateError("invalid_badge_list")
    try:
        values = list(badges)
    except TypeError as exc:
        raise BadgeUpdateError("invalid_badge_list") from exc
    if len(values) > MAX_BADGES:
        raise BadgeUpdateError("too_many_badges")
    result: list[int] = []
    for value in values:
        if isinstance(value, bool) or not isinstance(value, int):
            raise BadgeUpdateError("invalid_badge_list")
        if value < MIN_BADGE or value > MAX_BADGE:
            raise BadgeUpdateError("invalid_badge_list")
        result.append(value)
    return result


def _normalized_existing(value: Any) -> list[int]:
    """Match the proxy's coercion of numeric list entries for safe updates."""
    if not isinstance(value, list):
        return []
    result: list[int] = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            continue
        try:
            number = int(item)
        except (OverflowError, ValueError):
            continue
        if MIN_BADGE <= number <= MAX_BADGE:
            result.append(number)
    return result


def load_badges_mapping(path: str | Path) -> dict[str, Any]:
    """Read badges.json; a missing file is treated as an empty mapping."""
    config_path = Path(path)
    try:
        raw = config_path.read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return {}
    except (OSError, UnicodeError) as exc:
        raise BadgeUpdateError("badges_config_unavailable") from exc
    if not raw.strip():
        raise BadgeUpdateError("badges_config_invalid")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise BadgeUpdateError("badges_config_invalid") from exc
    if not isinstance(data, dict):
        raise BadgeUpdateError("badges_config_invalid")
    return data


@contextmanager
def _locked(path: Path) -> Iterator[None]:
    if fcntl is None:
        yield
        return
    lock_path = path.with_name(path.name + ".lock")
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    except OSError as exc:
        raise BadgeUpdateError("badges_update_failed") from exc
    try:
        with os.fdopen(fd, "a+") as handle:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            except OSError as exc:
                raise BadgeUpdateError("badges_update_failed") from exc
            try:
                yield
            finally:
                try:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
                except OSError:
                    pass
    finally:
        pass


def _write_atomic(path: Path, mapping: dict[str, Any]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise BadgeUpdateError("badges_update_failed") from exc
    try:
        mode = path.stat().st_mode & 0o777
    except OSError:
        mode = 0o644
    tmp_name: str | None = None
    try:
        fd, tmp_name = tempfile.mkstemp(
            prefix=path.name + ".", suffix=".tmp", dir=str(path.parent)
        )
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(mapping, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
        tmp_name = None
    except OSError as exc:
        raise BadgeUpdateError("badges_update_failed") from exc
    finally:
        if tmp_name is not None:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def _desired_badges(action: str, previous: list[int], values: list[int]) -> list[int]:
    if action == "set":
        return list(values)
    if action == "reset":
        return []
    if action == "add":
        desired = list(previous)
        for v in values:
            if v not in desired:
                desired.append(v)
        if len(desired) > MAX_BADGES:
            raise BadgeUpdateError("too_many_badges")
        return desired
    if action == "remove":
        removed = set(values)
        return [number for number in previous if number not in removed]
    raise BadgeUpdateError("invalid_action")


def apply_badge_update(
    path: str | Path,
    account_id: str,
    badges: Iterable[int],
    backup: Callable[[Path], None] | None = None,
    action: str = "set",
) -> dict[str, Any]:
    """Apply set/add/remove/reset to one account in badges.json atomically."""
    validate_account_id(account_id)
    if not isinstance(action, str) or action.casefold() not in ACTIONS:
        raise BadgeUpdateError("invalid_action")
    action = action.casefold()
    values = validate_badge_numbers(badges)
    if action == "reset":
        values = []
    config_path = Path(path)
    with _locked(config_path):
        mapping = load_badges_mapping(config_path)
        existing = mapping.get(account_id)
        previous = _normalized_existing(existing)
        desired = _desired_badges(action, previous, values)
        removing = len(desired) == 0

        if removing:
            if account_id not in mapping:
                return {
                    "status": "unchanged",
                    "action": action,
                    "previous_badges": previous,
                    "badges": [],
                }
        elif account_id in mapping and existing == desired:
            return {
                "status": "unchanged",
                "action": action,
                "previous_badges": previous,
                "badges": desired,
            }
        elif action == "reset" and not removing:
            # Defensive: reset always produces an empty list.
            raise BadgeUpdateError("badges_update_failed")

        if backup is not None:
            try:
                backup(config_path)
            except BadgeUpdateError:
                raise
            except Exception as exc:  # noqa: BLE001 - caller logs only code
                raise BadgeUpdateError("badges_backup_failed") from exc

        if removing:
            mapping.pop(account_id, None)
        else:
            mapping[account_id] = desired
        _write_atomic(config_path, mapping)
        return {
            "status": "removed" if removing else "updated",
            "action": action,
            "previous_badges": previous,
            "badges": [] if removing else desired,
        }
