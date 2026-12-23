import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCallback);

function toNonNegativeInt(val, fallback = 0) {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

function toOptionalPositiveNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : null;
}

function normalizeTopPlayer(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const name = raw.trim();
    return name ? { name, score: null, level: null } : null;
  }
  if (typeof raw === 'object') {
    const name = String(raw.name ?? raw.nickname ?? raw.player ?? '').trim();
    if (!name) return null;
    return {
      name,
      score: toOptionalPositiveNumber(raw.score ?? raw.points),
      level: toOptionalPositiveNumber(raw.level ?? raw.lvl),
    };
  }
  return null;
}

export function normalizeStatusPayload(raw, { source, serverLabel }) {
  const checkedAt = new Date().toISOString();
  if (!raw || typeof raw !== 'object') {
    return {
      online: false,
      playersOnline: 0,
      maxPlayers: 0,
      uptimeSeconds: null,
      topPlayer: null,
      source,
      serverLabel,
      checkedAt,
      reason: 'Empty status payload',
    };
  }

  let online = false;
  if (typeof raw.online === 'boolean') {
    online = raw.online;
  } else if (typeof raw.running === 'boolean') {
    online = raw.running;
  } else if (typeof raw.status === 'string') {
    const normalized = raw.status.trim().toLowerCase();
    online = normalized === 'online' || normalized === 'running' || normalized === 'active' || normalized === 'up';
  } else if (raw.playersOnline !== undefined || raw.online_players !== undefined || raw.players !== undefined) {
    online = true;
  }

  const playersOnline = online
    ? toNonNegativeInt(
        raw.playersOnline ?? raw.online_players ?? raw.currentPlayers ?? raw.players_online ?? raw.players,
        0,
      )
    : 0;

  const maxPlayers = toNonNegativeInt(
    raw.maxPlayers ?? raw.max_players ?? raw.slots ?? raw.capacity,
    0,
  );

  const uptimeSeconds = online
    ? toOptionalPositiveNumber(raw.uptimeSeconds ?? raw.uptime_seconds ?? raw.uptime_sec ?? raw.uptime)
    : null;

  const topPlayerRaw =
    raw.topPlayer ??
    raw.top_player ??
    (Array.isArray(raw.leaderboard) && raw.leaderboard.length > 0 ? raw.leaderboard[0] : null);

  return {
    online,
    playersOnline,
    maxPlayers,
    uptimeSeconds,
    topPlayer: online ? normalizeTopPlayer(topPlayerRaw) : null,
    source,
    serverLabel: String(raw.serverLabel ?? raw.server_name ?? serverLabel).trim() || serverLabel,
    checkedAt,
  };
}

export async function fetchFromPlayerStats(
  playerStatsUrl,
  { serverLabel, timeoutMs = 5000, fetchImpl = globalThis.fetch },
) {
  const url = `${playerStatsUrl.replace(/\/+$/, '')}/api/v1/stats/current`;
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`player-stats HTTP ${response.status}`);
  }

  const data = await response.json();
  return normalizeStatusPayload(data, { source: 'player-stats', serverLabel });
}

export async function fetchFromDynctl(
  dynctlBin,
  { serverLabel, timeoutMs = 5000, execFileImpl = execFileAsync },
) {
  const { stdout } = await execFileImpl(dynctlBin, ['status', '--json'], {
    timeout: timeoutMs,
    windowsHide: true,
  });

  const parsed = JSON.parse(String(stdout).trim());
  return normalizeStatusPayload(parsed, { source: 'dynctl', serverLabel });
}

export async function getServerStatus(
  config,
  { fetchImpl = globalThis.fetch, execFileImpl = execFileAsync, timeoutMs = 5000, logger = null } = {},
) {
  const errors = [];

  if (config.playerStatsUrl) {
    try {
      const status = await fetchFromPlayerStats(config.playerStatsUrl, {
        serverLabel: config.serverLabel,
        timeoutMs,
        fetchImpl,
      });
      return status;
    } catch (err) {
      const msg = err?.message ?? String(err);
      errors.push(`player-stats: ${msg}`);
      logger?.warn('Failed to fetch status from player-stats API', { error: msg });
    }
  }

  if (config.dynctlBin) {
    try {
      const status = await fetchFromDynctl(config.dynctlBin, {
        serverLabel: config.serverLabel,
        timeoutMs,
        execFileImpl,
      });
      return status;
    } catch (err) {
      const msg = err?.message ?? String(err);
      errors.push(`dynctl: ${msg}`);
      logger?.warn('Failed to fetch status from dynctl', { error: msg });
    }
  }

  return {
    online: false,
    playersOnline: 0,
    maxPlayers: 0,
    uptimeSeconds: null,
    topPlayer: null,
    source: 'offline',
    serverLabel: config.serverLabel,
    checkedAt: new Date().toISOString(),
    reason: errors.join('; ') || 'No status source reachable',
  };
}
