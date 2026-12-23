import fs from 'node:fs';
import path from 'node:path';
import { maskSecret } from './logger.mjs';

export function parseDotEnv(content) {
  const result = {};
  if (!content) return result;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function isValidSnowflake(value) {
  return typeof value === 'string' && /^\d{15,22}$/.test(value);
}

function normalizeUrl(urlStr) {
  if (!urlStr) return '';
  const trimmed = urlStr.trim().replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid URL protocol: ${parsed.protocol}`);
  }
  return trimmed;
}

export function loadConfig({ env = process.env, envFilePath = '.env' } = {}) {
  let fileEnv = {};
  if (envFilePath && fs.existsSync(envFilePath)) {
    const raw = fs.readFileSync(envFilePath, 'utf8');
    fileEnv = parseDotEnv(raw);
  }

  const merged = { ...fileEnv, ...env };
  const errors = [];

  const discordBotToken = String(merged.DISCORD_BOT_TOKEN ?? '').trim();
  if (!discordBotToken) {
    errors.push('DISCORD_BOT_TOKEN is required');
  }

  const statusChannelId = String(merged.STATUS_CHANNEL_ID ?? '').trim();
  if (!statusChannelId) {
    errors.push('STATUS_CHANNEL_ID is required');
  } else if (!isValidSnowflake(statusChannelId)) {
    errors.push('STATUS_CHANNEL_ID must be a valid Discord snowflake (15-22 digits)');
  }

  const statusMessageId = String(merged.STATUS_MESSAGE_ID ?? '').trim();
  if (statusMessageId && !isValidSnowflake(statusMessageId)) {
    errors.push('STATUS_MESSAGE_ID must be a valid Discord snowflake (15-22 digits)');
  }

  const dynctlBin = String(merged.DYNCTL_BIN ?? 'dynctl').trim();

  let playerStatsUrl = '';
  const rawStatsUrl = String(merged.PLAYER_STATS_URL ?? '').trim();
  if (rawStatsUrl) {
    try {
      playerStatsUrl = normalizeUrl(rawStatsUrl);
    } catch {
      errors.push('PLAYER_STATS_URL must be a valid http(s) URL');
    }
  }

  if (!playerStatsUrl && !dynctlBin) {
    errors.push('At least one of PLAYER_STATS_URL or DYNCTL_BIN must be configured');
  }

  const rawPollInterval = merged.POLL_INTERVAL_SEC ?? '30';
  const pollIntervalSec = Number(rawPollInterval);
  if (!Number.isFinite(pollIntervalSec) || pollIntervalSec < 5 || pollIntervalSec > 3600) {
    errors.push('POLL_INTERVAL_SEC must be a number between 5 and 3600');
  }

  const serverLabel = String(merged.SERVER_LABEL ?? 'Dynast.io Server').trim() || 'Dynast.io Server';
  const serverDomain = String(merged.SERVER_DOMAIN ?? '').trim();
  if (!serverDomain) {
    errors.push('SERVER_DOMAIN is required');
  }

  let discordApiBase = 'https://discord.com/api/v10';
  const rawApiBase = String(merged.DISCORD_API_BASE ?? '').trim();
  if (rawApiBase) {
    try {
      discordApiBase = normalizeUrl(rawApiBase);
    } catch {
      errors.push('DISCORD_API_BASE must be a valid http(s) URL');
    }
  }

  const stateFile = path.resolve(String(merged.STATE_FILE ?? 'data/state.json').trim() || 'data/state.json');
  const logLevel = String(merged.LOG_LEVEL ?? 'info').trim().toLowerCase() || 'info';

  if (errors.length > 0) {
    throw new Error(`Invalid configuration:\n- ${errors.join('\n- ')}`);
  }

  return Object.freeze({
    discordBotToken,
    statusChannelId,
    statusMessageId: statusMessageId || null,
    dynctlBin,
    playerStatsUrl,
    pollIntervalSec,
    serverLabel,
    serverDomain,
    stateFile,
    logLevel,
    discordApiBase,
  });
}

export function sanitizeConfigForLog(config) {
  return {
    discordBotToken: maskSecret(config.discordBotToken),
    statusChannelId: config.statusChannelId,
    statusMessageId: config.statusMessageId,
    dynctlBin: config.dynctlBin,
    playerStatsUrl: config.playerStatsUrl || null,
    pollIntervalSec: config.pollIntervalSec,
    serverLabel: config.serverLabel,
    serverDomain: config.serverDomain,
    stateFile: config.stateFile,
    logLevel: config.logLevel,
    discordApiBase: config.discordApiBase,
  };
}
