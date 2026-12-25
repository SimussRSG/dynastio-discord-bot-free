#!/usr/bin/env bash
# Installer for ATLANTIS Rust Discord Bot + role & badge workers
set -euo pipefail

REPO_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OPT_DIR="/opt/atlantis-rust"
ETC_DIR="/etc/atlantis-rust"
DATA_DIR="/var/lib/atlantis-rust"

mkdir -p "${OPT_DIR}" "${ETC_DIR}" "${DATA_DIR}" /root/dyn_proxy

tar -xzf "${REPO_DIR}/dist/linux-x64/atlantis-linux-x64.tar.gz" -C "${OPT_DIR}"
chmod 755 "${OPT_DIR}/atlantis"
cp -f "${REPO_DIR}"/python/*.py "${OPT_DIR}/"

if command -v apt-get >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-nacl >/dev/null 2>&1 || true
fi

if [ ! -f /root/dyn_proxy/badges.json ]; then
  printf '{}\n' > /root/dyn_proxy/badges.json
fi

if [ ! -f "${ETC_DIR}/atlantis.env" ]; then
  python3 - <<'PY'
import json, os, pathlib

srv = {}
sp = pathlib.Path("/root/dyn_private/settings/server.json")
if sp.is_file():
    try:
        srv = json.loads(sp.read_text(encoding="utf-8-sig")).get("server", {})
    except Exception:
        pass

domain = ""
ip_env = pathlib.Path("/etc/dynastio/install.env")
if ip_env.is_file():
    for l in ip_env.read_text(encoding="utf-8", errors="ignore").splitlines():
        if l.startswith("DOMAIN="):
            domain = l.split("=", 1)[1].strip().strip("'\"")

label = str(srv.get("label") or "Dynast.io Server").strip()
web_pwd = str(srv.get("password") or "").strip()
auth_sec = str(srv.get("auth_secret") or "").strip()
game_url = f"https://dynast.io/?direct={domain}:443" if domain else "https://dynast.io/"

env_text = f"""DISCORD_BOT_TOKEN=
STATUS_PANEL_CHANNEL_ID=
LOGS_PANEL_CHANNEL_ID=
STATUS_SERVER_PREFIX={label}
GAME_URL={game_url}
BOT_DATA_DIR=/var/lib/atlantis-rust
STAFF_ROLE_ID=
DYNASTIO_API_URL=http://127.0.0.1:8080
DYNASTIO_WEB_PASSWORD={web_pwd}
MIRROR_PLAYER_COMPONENT=simuss:globalchat:ChatPlayer
GLOBAL_CHAT_CHANNEL_ID=
GLOBAL_CHAT_API_URL=http://127.0.0.1:8080
GLOBAL_CHAT_WEB_PASSWORD={web_pwd}
GLOBAL_CHAT_AUTH_SECRET={auth_sec}
GLOBAL_CHAT_COMPONENT=simuss:globalchat:ChatPlayer
ROLE_GUILD_ID=
ROLE_COMMAND_ROLE_IDS=
ROLE_QUEUE_DB=/var/lib/atlantis-rust/role_requests.sqlite3
BADGE_GUILD_ID=
BADGE_COMMAND_ROLE_IDS=
BADGE_QUEUE_DB=/var/lib/atlantis-rust/badge_requests.sqlite3
"""
p = pathlib.Path("/etc/atlantis-rust/atlantis.env")
p.write_text(env_text, encoding="utf-8")
os.chmod(p, 0o600)
PY
fi

if [ ! -f "${ETC_DIR}/role.env" ]; then
  cat > "${ETC_DIR}/role.env" <<'EOF'
ROLE_QUEUE_DB=/var/lib/atlantis-rust/role_requests.sqlite3
DYNASTIO_DB_PATH=/root/dyn_private/data.sqlite
ROLES_JSON_PATH=/root/dyn_private/settings/roles.json
ROLE_DECODER_PATH=/etc/dynastio/role_decoder.py
ADMIN_MAP_FILE=/etc/dynastio/admin_map.json
EOF
  chmod 600 "${ETC_DIR}/role.env"
fi

if [ ! -f "${ETC_DIR}/badge.env" ]; then
  cat > "${ETC_DIR}/badge.env" <<'EOF'
BADGE_QUEUE_DB=/var/lib/atlantis-rust/badge_requests.sqlite3
BADGES_JSON_PATH=/root/dyn_proxy/badges.json
EOF
  chmod 600 "${ETC_DIR}/badge.env"
fi

if [ -d /etc/systemd/system ]; then
  cat > /etc/systemd/system/atlantis-rust.service <<'EOF'
[Unit]
Description=ATLANTIS Discord Bot (Rust)
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/atlantis-rust
EnvironmentFile=/etc/atlantis-rust/atlantis.env
ExecStart=/opt/atlantis-rust/atlantis run
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

  cat > /etc/systemd/system/atlantis-role.service <<'EOF'
[Unit]
Description=ATLANTIS Role Worker (Python role_db)
After=local-fs.target

[Service]
Type=simple
WorkingDirectory=/opt/atlantis-rust
EnvironmentFile=/etc/atlantis-rust/role.env
ExecStart=/usr/bin/python3 -u /opt/atlantis-rust/role_worker.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

  cat > /etc/systemd/system/atlantis-badges.service <<'EOF'
[Unit]
Description=ATLANTIS Badge Worker (Python badges.json)
After=local-fs.target

[Service]
Type=simple
WorkingDirectory=/opt/atlantis-rust
EnvironmentFile=/etc/atlantis-rust/badge.env
ExecStart=/usr/bin/python3 -u /opt/atlantis-rust/badge_worker.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable --now atlantis-role atlantis-badges atlantis-rust >/dev/null 2>&1 || true
  systemctl restart atlantis-role atlantis-badges atlantis-rust >/dev/null 2>&1 || true
fi

echo "[OK] ATLANTIS Rust bot and workers installed."
