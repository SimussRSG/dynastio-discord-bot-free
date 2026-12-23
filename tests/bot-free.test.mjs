import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig, parseDotEnv, sanitizeConfigForLog } from '../src/config.mjs';
import { createLogger, maskSecret } from '../src/logger.mjs';
import { buildDirectConnectUrl, buildStatusPayload, formatUptime } from '../src/embed-builder.mjs';
import { getServerStatus, normalizeStatusPayload } from '../src/status-source.mjs';
import { DiscordRestClient } from '../src/discord-client.mjs';
import { StatusBot, loadState } from '../src/bot.mjs';

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    server.closeAllConnections?.();
  });
}

test('config: parses .env, validates fields, and masks secrets', () => {
  const parsed = parseDotEnv(`
    # Comment line
    DISCORD_BOT_TOKEN="super-secret-token-value-123456"
    STATUS_CHANNEL_ID=123456789012345678
    PLAYER_STATS_URL=http://127.0.0.1:8080/
    POLL_INTERVAL_SEC=15
    SERVER_LABEL='EU #1 Survival'
    SERVER_DOMAIN=eu1.dynast.example
  `);

  assert.equal(parsed.DISCORD_BOT_TOKEN, 'super-secret-token-value-123456');
  assert.equal(parsed.SERVER_LABEL, 'EU #1 Survival');

  const cfg = loadConfig({ env: parsed, envFilePath: '' });
  assert.equal(cfg.playerStatsUrl, 'http://127.0.0.1:8080');
  assert.equal(cfg.pollIntervalSec, 15);
  assert.equal(cfg.statusMessageId, null);

  const sanitized = sanitizeConfigForLog(cfg);
  assert.equal(sanitized.discordBotToken, 'supe...3456');
  assert.ok(!JSON.stringify(sanitized).includes('super-secret-token-value-123456'));
  assert.equal(maskSecret('short'), '***');

  const logs = [];
  const logger = createLogger('info', {
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
    error: (line) => logs.push(line),
  });
  logger.info('Boot', { token: 'super-secret-token-value-123456' });
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes('super-secret-token-value-123456'));
  assert.ok(logs[0].includes('supe...3456'));
});

test('config: throws descriptive error on invalid/missing required env vars', () => {
  assert.throws(
    () =>
      loadConfig({
        env: {
          DISCORD_BOT_TOKEN: '',
          STATUS_CHANNEL_ID: 'not-a-snowflake',
          POLL_INTERVAL_SEC: '2',
          SERVER_DOMAIN: '',
        },
        envFilePath: '',
      }),
    (err) => {
      assert.match(err.message, /DISCORD_BOT_TOKEN is required/);
      assert.match(err.message, /STATUS_CHANNEL_ID must be a valid Discord snowflake/);
      assert.match(err.message, /POLL_INTERVAL_SEC must be a number between 5 and 3600/);
      assert.match(err.message, /SERVER_DOMAIN is required/);
      return true;
    },
  );
});

test('embed-builder: builds online and offline embeds with direct connect button', () => {
  assert.equal(
    buildDirectConnectUrl('https://play.dynast.example/'),
    'https://dynast.io/?direct=play.dynast.example:443',
  );
  assert.equal(
    buildDirectConnectUrl('play.dynast.example:8443'),
    'https://dynast.io/?direct=play.dynast.example:8443',
  );
  assert.equal(formatUptime(93780), '1д 2ч 3м');
  assert.equal(formatUptime(30), '< 1м');

  const config = {
    serverLabel: 'RU Main',
    serverDomain: 'ru.dynast.example',
    pollIntervalSec: 30,
  };

  const onlinePayload = buildStatusPayload(
    {
      online: true,
      playersOnline: 18,
      maxPlayers: 60,
      uptimeSeconds: 93780,
      topPlayer: { name: 'Simuss', level: 42, score: 15000 },
      serverLabel: 'RU Main',
      checkedAt: '2026-01-01T12:00:00.000Z',
    },
    config,
  );

  assert.equal(onlinePayload.embeds[0].color, 0x10b981);
  assert.equal(onlinePayload.embeds[0].fields[0].value, '🟢 Онлайн');
  assert.equal(onlinePayload.embeds[0].fields[1].value, '18 / 60');
  assert.equal(onlinePayload.embeds[0].fields[2].value, '1д 2ч 3м');
  assert.match(onlinePayload.embeds[0].fields[3].value, /Simuss/);
  assert.equal(onlinePayload.components[0].components[0].label, 'Подключиться');
  assert.equal(
    onlinePayload.components[0].components[0].url,
    'https://dynast.io/?direct=ru.dynast.example:443',
  );

  const offlinePayload = buildStatusPayload(
    {
      online: false,
      playersOnline: 0,
      maxPlayers: 60,
      uptimeSeconds: null,
      topPlayer: null,
      serverLabel: 'RU Main',
      checkedAt: '2026-01-01T12:01:00.000Z',
    },
    config,
  );

  assert.equal(offlinePayload.embeds[0].color, 0xef4444);
  assert.equal(offlinePayload.embeds[0].fields[0].value, '🔴 Офлайн');
  assert.equal(offlinePayload.embeds[0].fields[1].value, '0 / 60');
  assert.equal(offlinePayload.components[0].components[0].style, 5);
});

test('status-source: normalizes payload, falls back to dynctl, and handles full offline gracefully', async () => {
  const normalized = normalizeStatusPayload(
    {
      status: 'running',
      online_players: 7,
      max_players: 40,
      uptime_sec: 3660,
      top_player: { nickname: 'BuilderOne', lvl: 19 },
    },
    { source: 'player-stats', serverLabel: 'Alpha' },
  );

  assert.equal(normalized.online, true);
  assert.equal(normalized.playersOnline, 7);
  assert.equal(normalized.maxPlayers, 40);
  assert.equal(normalized.uptimeSeconds, 3660);
  assert.deepEqual(normalized.topPlayer, { name: 'BuilderOne', score: null, level: 19 });

  const fallbackStatus = await getServerStatus(
    {
      playerStatsUrl: 'http://127.0.0.1:1',
      dynctlBin: 'dynctl',
      serverLabel: 'Alpha',
    },
    {
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      execFileImpl: async () => ({
        stdout: JSON.stringify({
          online: true,
          playersOnline: 5,
          maxPlayers: 50,
          uptimeSeconds: 1200,
          topPlayer: 'LocalHero',
        }),
      }),
    },
  );

  assert.equal(fallbackStatus.online, true);
  assert.equal(fallbackStatus.source, 'dynctl');
  assert.equal(fallbackStatus.playersOnline, 5);
  assert.equal(fallbackStatus.topPlayer?.name, 'LocalHero');

  const offlineStatus = await getServerStatus(
    {
      playerStatsUrl: 'http://127.0.0.1:1',
      dynctlBin: 'dynctl',
      serverLabel: 'Alpha',
    },
    {
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      execFileImpl: async () => {
        throw new Error('ENOENT');
      },
    },
  );

  assert.equal(offlineStatus.online, false);
  assert.equal(offlineStatus.source, 'offline');
  assert.equal(offlineStatus.playersOnline, 0);
  assert.match(offlineStatus.reason, /player-stats/);
});

test('integration: full poll cycle with mock Discord API (create -> edit -> 429 retry -> offline -> 404 recreate)', async () => {
  const discordRequests = [];
  let triggerRateLimitOnce = true;
  let triggerNotFoundOnce = false;
  let createdCount = 0;

  const mockDiscordServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? JSON.parse(rawBody) : null;
      discordRequests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body,
      });

      if (req.method === 'POST' && req.url === '/channels/111111111111111111/messages') {
        createdCount += 1;
        const id = `90000000000000000${createdCount}`;
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-RateLimit-Remaining': '4',
          'X-RateLimit-Reset-After': '1',
        });
        res.end(JSON.stringify({ id }));
        return;
      }

      if (req.method === 'PATCH' && req.url?.startsWith('/channels/111111111111111111/messages/')) {
        if (triggerRateLimitOnce) {
          triggerRateLimitOnce = false;
          res.writeHead(429, {
            'Content-Type': 'application/json',
            'Retry-After': '0.05',
          });
          res.end(JSON.stringify({ message: 'You are being rate limited.', retry_after: 0.05 }));
          return;
        }

        if (triggerNotFoundOnce) {
          triggerNotFoundOnce = false;
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 10008, message: 'Unknown Message' }));
          return;
        }

        const id = req.url.split('/').pop();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Not Found' }));
    });
  });

  let statsMode = 'online-1';
  const mockStatsServer = http.createServer((req, res) => {
    if (req.url !== '/api/v1/stats/current') {
      res.writeHead(404);
      res.end();
      return;
    }

    if (statsMode === 'online-1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          online: true,
          playersOnline: 12,
          maxPlayers: 50,
          uptimeSeconds: 7200,
          topPlayer: { name: 'Alice', level: 25, score: 9800 },
        }),
      );
      return;
    }

    if (statsMode === 'online-2') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          online: true,
          playersOnline: 24,
          maxPlayers: 50,
          uptimeSeconds: 7260,
          topPlayer: { name: 'Bob', level: 30, score: 12400 },
        }),
      );
      return;
    }

    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Server offline' }));
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dynastio-bot-test-'));
  const stateFile = path.join(tmpDir, 'state.json');

  const discordBase = await listenServer(mockDiscordServer);
  const statsBase = await listenServer(mockStatsServer);

  try {
    const config = loadConfig({
      env: {
        DISCORD_BOT_TOKEN: 'test-token-1234567890',
        STATUS_CHANNEL_ID: '111111111111111111',
        PLAYER_STATS_URL: statsBase,
        DYNCTL_BIN: '',
        POLL_INTERVAL_SEC: '30',
        SERVER_LABEL: 'Integration Test Server',
        SERVER_DOMAIN: 'play.test.dynast.io',
        STATE_FILE: stateFile,
        DISCORD_API_BASE: discordBase,
      },
      envFilePath: '',
    });

    const silentLogger = createLogger('error', { log() {}, warn() {}, error() {} });
    const discordClient = new DiscordRestClient({
      token: config.discordBotToken,
      apiBase: config.discordApiBase,
      sleepImpl: async () => {},
      logger: silentLogger,
    });

    const bot = new StatusBot({ config, discordClient, logger: silentLogger });

    // 1. Initial tick creates the status message
    const first = await bot.tick();
    assert.equal(first.created, true);
    assert.equal(first.messageId, '900000000000000001');
    assert.equal(first.status.online, true);
    assert.equal(first.status.playersOnline, 12);
    assert.equal(discordRequests[0].method, 'POST');
    assert.equal(discordRequests[0].auth, 'Bot test-token-1234567890');
    assert.equal(
      discordRequests[0].body.components[0].components[0].url,
      'https://dynast.io/?direct=play.test.dynast.io:443',
    );
    assert.equal(loadState(stateFile).statusMessageId, '900000000000000001');

    // 2. Second tick edits the existing message and transparently retries HTTP 429
    statsMode = 'online-2';
    const second = await bot.tick();
    assert.equal(second.created, false);
    assert.equal(second.messageId, '900000000000000001');
    assert.equal(second.status.playersOnline, 24);
    assert.equal(discordRequests.length, 3); // POST + PATCH(429) + PATCH(200)
    assert.equal(discordRequests[1].method, 'PATCH');
    assert.equal(discordRequests[2].method, 'PATCH');
    assert.equal(discordRequests[2].body.embeds[0].fields[1].value, '24 / 50');

    // 3. Third tick transitions cleanly to Offline when player-stats returns 503
    statsMode = 'offline';
    const third = await bot.tick();
    assert.equal(third.created, false);
    assert.equal(third.status.online, false);
    const offlineReq = discordRequests.at(-1);
    assert.equal(offlineReq.method, 'PATCH');
    assert.equal(offlineReq.body.embeds[0].color, 0xef4444);
    assert.equal(offlineReq.body.embeds[0].fields[0].value, '🔴 Офлайн');

    // 4. Fourth tick recovers when status message was deleted (404 -> POST new message)
    triggerNotFoundOnce = true;
    const fourth = await bot.tick();
    assert.equal(fourth.created, true);
    assert.equal(fourth.messageId, '900000000000000002');
    assert.equal(loadState(stateFile).statusMessageId, '900000000000000002');

    // 5. Verify start/stop lifecycle does not leave hanging timers
    await bot.start();
    await bot.stop();
  } finally {
    await closeServer(mockDiscordServer);
    await closeServer(mockStatsServer);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('discord-client: retries 5xx errors with exponential backoff', async () => {
  let attempts = 0;
  const slept = [];

  const server = http.createServer((req, res) => {
    attempts += 1;
    if (attempts <= 2) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad Gateway' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: '999000000000000001' }));
  });

  const base = await listenServer(server);
  try {
    const client = new DiscordRestClient({
      token: 'test-token-5xx',
      apiBase: base,
      baseBackoffMs: 100,
      sleepImpl: async (ms) => {
        slept.push(ms);
      },
    });

    const msg = await client.createMessage('111111111111111111', { content: 'ping' });
    assert.equal(msg.id, '999000000000000001');
    assert.equal(attempts, 3);
    assert.deepEqual(slept, [100, 200]);
  } finally {
    await closeServer(server);
  }
});
