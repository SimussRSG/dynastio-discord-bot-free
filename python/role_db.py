"""Narrow, transactional role updates using the existing encrypted DB decoder."""

from __future__ import annotations

import ast
import json
import re
import sqlite3
from pathlib import Path
from typing import Any, Callable, Mapping

GAME_ID_PATTERN = re.compile(r"(?:google|steam|discord):[0-9]{1,32}\Z")
ROLE_PATTERN = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,31}\Z")


class RoleUpdateError(Exception):
    """Expected, safe-to-report error while processing a role request."""


def validate_role_request(account_id: str, role_name: str, roles: Mapping[str, Any]) -> None:
    if not isinstance(account_id, str) or not GAME_ID_PATTERN.fullmatch(account_id):
        raise RoleUpdateError("invalid_game_id")
    if not isinstance(role_name, str) or (role_name and not ROLE_PATTERN.fullmatch(role_name)):
        raise RoleUpdateError("invalid_role_name")
    if role_name and role_name not in roles:
        raise RoleUpdateError("role_not_configured")


def load_roles(path: str | Path) -> dict[str, Any]:
    try:
        document = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise RoleUpdateError("role_configuration_unavailable") from exc
    roles = document.get("roles") if isinstance(document, dict) else None
    if not isinstance(roles, dict) or not roles:
        raise RoleUpdateError("role_configuration_invalid")
    return roles


def load_decoder(path: str | Path) -> dict[str, Any]:
    """Load only the existing decoder's crypto helpers; never execute its CLI."""
    decoder_path = Path(path)
    try:
        source = decoder_path.read_text(encoding="utf-8-sig")
        tree = ast.parse(source, filename=str(decoder_path))
    except (OSError, UnicodeError, SyntaxError) as exc:
        raise RoleUpdateError("decoder_unavailable") from exc

    selected: list[ast.stmt] = []
    constants = {"SALT", "NONCE", "HEADER", "PASS"}
    functions = {"encode_key", "decrypt", "encrypt"}
    for node in tree.body:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            selected.append(node)
        elif isinstance(node, ast.Assign):
            names = {target.id for target in node.targets if isinstance(target, ast.Name)}
            if names & constants:
                selected.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in functions:
            selected.append(node)

    namespace: dict[str, Any] = {"__name__": "arizona_role_decoder_helpers"}
    try:
        module = ast.Module(body=selected, type_ignores=[])
        # Keep the real path here. Never use source text as a compile filename:
        # tracebacks can echo it, including the decoder's embedded password.
        exec(compile(module, str(decoder_path), "exec"), namespace)
        for function in functions:
            if not callable(namespace.get(function)):
                raise RoleUpdateError("decoder_helpers_missing")
    except RoleUpdateError:
        raise
    except Exception as exc:  # noqa: BLE001 - caller logs only the exception class
        raise RoleUpdateError("decoder_helpers_unavailable") from exc
    return namespace


def apply_role_update(
    connection: sqlite3.Connection,
    account_id: str,
    role_name: str,
    roles: Mapping[str, Any],
    decoder: Mapping[str, Any],
    backup: Callable[[sqlite3.Connection], None],
) -> dict[str, Any]:
    """Update one encrypted account row by its exact decoded game ID."""
    validate_role_request(account_id, role_name, roles)
    try:
        encoded_key = decoder["encode_key"](account_id)
        rows = connection.execute(
            "SELECT id, value FROM keyvalue_crypt WHERE key=? LIMIT 2", (encoded_key,)
        ).fetchall()
    except (sqlite3.Error, KeyError, TypeError) as exc:
        raise RoleUpdateError("database_lookup_failed") from exc

    if not rows:
        return {"status": "not_found"}
    if len(rows) != 1:
        raise RoleUpdateError("ambiguous_game_id")

    record_id, original_value = rows[0]
    try:
        decoded = json.loads(decoder["decrypt"](original_value))
    except Exception as exc:  # noqa: BLE001 - never propagate decrypted data or crypto details
        raise RoleUpdateError("record_decryption_failed") from exc
    if not isinstance(decoded, dict):
        raise RoleUpdateError("record_format_invalid")

    previous = decoded.get("role")
    previous_role = previous if isinstance(previous, str) else None
    removing_role = role_name == ""
    if (removing_role and "role" not in decoded) or (not removing_role and previous_role == role_name):
        return {"status": "unchanged", "previous_role": previous_role}

    try:
        backup(connection)
        connection.execute("BEGIN IMMEDIATE")
        current = connection.execute(
            "SELECT value FROM keyvalue_crypt WHERE id=? AND key=?",
            (record_id, encoded_key),
        ).fetchone()
        if current is None or current[0] != original_value:
            connection.rollback()
            raise RoleUpdateError("record_changed_retry")

        if removing_role:
            decoded.pop("role", None)
        else:
            decoded["role"] = role_name
        encrypted = decoder["encrypt"](
            json.dumps(decoded, ensure_ascii=False, separators=(",", ":"))
        )
        updated = connection.execute(
            "UPDATE keyvalue_crypt SET value=? WHERE id=? AND key=? AND value=?",
            (encrypted, record_id, encoded_key, original_value),
        ).rowcount
        if updated != 1:
            connection.rollback()
            raise RoleUpdateError("record_changed_retry")
        connection.commit()
    except RoleUpdateError:
        if connection.in_transaction:
            connection.rollback()
        raise
    except Exception as exc:  # noqa: BLE001 - caller must not log exception text
        if connection.in_transaction:
            connection.rollback()
        raise RoleUpdateError("database_update_failed") from exc

    return {
        "status": "removed" if removing_role else "updated",
        "previous_role": previous_role,
    }
