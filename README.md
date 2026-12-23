# dynastio-discord-bot-free

Lightweight, production-ready **free** Discord status bot for **Dynast.io** servers built on **Node.js 24 ESM** with zero external runtime dependencies.

## Features

- **Discord REST API v10 client** (`src/discord-client.mjs`) using native `fetch`:
  - Full rate-limit handling (`HTTP 429` + `Retry-After` / `X-RateLimit-Remaining` & `X-RateLimit-Reset-After`).
  - Exponential backoff on `5xx` and transient network/timeout errors.
  - Automatic recovery if the status message was manually deleted (`404` -> creates a fresh message and updates state).
- **Live status sources** (`src/status-source.mjs`):
  - Primary: `PLAYER_STATS_URL/api/v1/stats/current`.
  - Fallback: local `dynctl status --json`.
  - Graceful offline fallback (`🔴 Офлайн` embed without crashing when the server or VPS is unreachable).
- **Rich Discord Status Embed** (`src/embed-builder.mjs`):
  - Online / Offline indicator, current online / max players, server label, uptime, top player.
  - Direct connect Link Button (`Подключиться` -> `https://dynast.io/?direct=<domain>:443`).
- **Operational reliability** (`src/bot.mjs`, `src/index.mjs`, `src/config.mjs`):
  - Persistent `STATUS_MESSAGE_ID` in `data/state.json`.
  - Masked bot tokens in structured JSON logs.
  - Graceful shutdown on `SIGINT` / `SIGTERM`.
  - Ready-to-use systemd unit in `deploy/dynastio-discord-bot-free.service`.

## Configuration

Copy `.env.example` to `.env` and fill in your values:

```env
DISCORD_BOT_TOKEN=your_discord_bot_token_here
STATUS_CHANNEL_ID=123456789012345678
STATUS_MESSAGE_ID=
PLAYER_STATS_URL=http://127.0.0.1:8080
DYNCTL_BIN=dynctl
POLL_INTERVAL_SEC=30
SERVER_LABEL=Dynast.io Main Server
SERVER_DOMAIN=play.example.com
```

## Quick Start

```bash
cp .env.example .env
npm start
```

## Testing & Linting

```bash
npm run lint
npm test
```

## VPS Deployment (systemd)

```bash
sudo mkdir -p /opt/dynastio-discord-bot-free/data
sudo cp -r . /opt/dynastio-discord-bot-free/
sudo cp deploy/dynastio-discord-bot-free.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dynastio-discord-bot-free
sudo journalctl -u dynastio-discord-bot-free -f
```
