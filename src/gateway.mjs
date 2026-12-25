import fs from 'node:fs';
import path from 'node:path';
import { buildStatusPayload } from './embed-builder.mjs';
import { getServerStatus } from './status-source.mjs';

const ROLES_PATH = process.env.DYNASTIO_ROLES_PATH || '/root/dyn_private/settings/roles.json';
const BADGES_PATH = process.env.DYNASTIO_BADGES_PATH || '/root/dyn_private/badges.json';
const SERVER_JSON_PATH = process.env.DYNASTIO_SERVER_JSON || '/root/dyn_private/settings/server.json';
const SERVER_API_URL = (process.env.DYNASTIO_API_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');

export const SLASH_COMMANDS = [
  {
    name: 'status',
    description: 'Показать текущий статус и онлайн сервера Dynast.io',
    type: 1,
  },
  {
    name: 'role',
    description: 'Управление игровыми ролями (только для админов)',
    type: 1,
    options: [
      {
        name: 'action',
        description: 'Действие с ролью',
        type: 3,
        required: true,
        choices: [
          { name: 'Выдать роль', value: 'give' },
          { name: 'Снять роль', value: 'remove' },
          { name: 'Список ролей', value: 'list' },
        ],
      },
      {
        name: 'uid',
        description: 'UID игрока (например google:... или discord:...)',
        type: 3,
        required: false,
      },
      {
        name: 'role',
        description: 'Название роли (например moderator, superadmin)',
        type: 3,
        required: false,
      },
    ],
  },
  {
    name: 'badge',
    description: 'Управление значками (бейджами) игроков (только для админов)',
    type: 1,
    options: [
      {
        name: 'action',
        description: 'Действие со значком',
        type: 3,
        required: true,
        choices: [
          { name: 'Выдать значок', value: 'give' },
          { name: 'Снять значок', value: 'remove' },
          { name: 'Список значков', value: 'list' },
        ],
      },
      {
        name: 'uid',
        description: 'UID игрока (например google:... или discord:...)',
        type: 3,
        required: false,
      },
      {
        name: 'badge',
        description: 'ID или название значка',
        type: 3,
        required: false,
      },
    ],
  },
];

function isDiscordAdmin(interaction) {
  try {
    const perms = BigInt(interaction?.member?.permissions ?? '0');
    return (perms & 0x8n) === 0x8n;
  } catch {
    return false;
  }
}

function getOption(interaction, name) {
  const opts = interaction?.data?.options || [];
  const found = opts.find((o) => o.name === name);
  return found ? String(found.value ?? '').trim() : '';
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

async function sendGameCommand(command) {
  const srv = readJsonSafe(SERVER_JSON_PATH, {})?.server || {};
  const password = String(srv.password || '').trim();
  const secret = String(srv.auth_secret || '').trim();
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (password) {
    headers.Authorization = `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`;
  }
  const body = new URLSearchParams({ secret, command }).toString();
  const res = await fetch(`${SERVER_API_URL}/cmd`, { method: 'POST', headers, body });
  return res.ok;
}

async function handleRoleCommand(interaction) {
  if (!isDiscordAdmin(interaction)) {
    return { content: 'У вас нет прав администратора Discord для команды `/role`.', flags: 64 };
  }
  const action = getOption(interaction, 'action');
  const uid = getOption(interaction, 'uid');
  const role = getOption(interaction, 'role');
  const doc = readJsonSafe(ROLES_PATH, { roles: {}, users: {} });

  if (action === 'list') {
    const rolesObj = doc.roles && typeof doc.roles === 'object' ? doc.roles : doc;
    const roleNames = Object.keys(rolesObj).filter((k) => k !== 'users');
    const users = doc.users && typeof doc.users === 'object' ? doc.users : {};
    const userLines = Object.entries(users)
      .slice(0, 15)
      .map(([u, r]) => `• \`${u}\` → **${r}**`);
    return {
      content:
        `**Доступные роли:** ${roleNames.length ? roleNames.map((r) => `\`${r}\``).join(', ') : 'нет'}\n` +
        (userLines.length ? `\n**Назначенные роли:**\n${userLines.join('\n')}` : '\nНазначенных ролей пока нет.'),
      flags: 64,
    };
  }

  if (!uid) {
    return { content: 'Укажите `uid` игрока (например `google:...` или `discord:...`).', flags: 64 };
  }

  if (action === 'give') {
    if (!role) return { content: 'Укажите название роли в параметре `role`.', flags: 64 };
    if (!doc.users || typeof doc.users !== 'object') doc.users = {};
    doc.users[uid] = role;
    writeJsonSafe(ROLES_PATH, doc);
    let gameOk = false;
    try {
      gameOk = await sendGameCommand(`set_role ${uid} ${role}`);
    } catch { /* ignore */ }
    return {
      content: `Роль **${role}** выдана игроку \`${uid}\`${gameOk ? ' и применена на сервере.' : ' (сохранено в roles.json).'}`,
      flags: 64,
    };
  }

  if (action === 'remove') {
    if (doc.users && typeof doc.users === 'object') {
      delete doc.users[uid];
      writeJsonSafe(ROLES_PATH, doc);
    }
    let gameOk = false;
    try {
      gameOk = await sendGameCommand(`set_role ${uid} none`);
    } catch { /* ignore */ }
    return {
      content: `Роль снята с игрока \`${uid}\`${gameOk ? ' и применена на сервере.' : ' (обновлено в roles.json).'}`,
      flags: 64,
    };
  }

  return { content: 'Неизвестное действие.', flags: 64 };
}

async function handleBadgeCommand(interaction) {
  if (!isDiscordAdmin(interaction)) {
    return { content: 'У вас нет прав администратора Discord для команды `/badge`.', flags: 64 };
  }
  const action = getOption(interaction, 'action');
  const uid = getOption(interaction, 'uid');
  const badge = getOption(interaction, 'badge');
  const doc = readJsonSafe(BADGES_PATH, {});

  if (action === 'list') {
    const entries = Object.entries(doc).slice(0, 20);
    if (entries.length === 0) {
      return { content: 'Выданных значков пока нет (`badges.json` пуст).', flags: 64 };
    }
    const lines = entries.map(([u, b]) => `• \`${u}\` → ${Array.isArray(b) ? b.join(', ') : JSON.stringify(b)}`);
    return { content: `**Выданные значки:**\n${lines.join('\n')}`, flags: 64 };
  }

  if (!uid || !badge) {
    return { content: 'Укажите `uid` игрока и `badge` (ID значка).', flags: 64 };
  }

  const current = Array.isArray(doc[uid]) ? [...doc[uid]] : [];
  if (action === 'give') {
    if (!current.includes(badge)) current.push(badge);
    doc[uid] = current;
    writeJsonSafe(BADGES_PATH, doc);
    return { content: `Значок **${badge}** выдан игроку \`${uid}\`.`, flags: 64 };
  }

  if (action === 'remove') {
    const next = current.filter((x) => x !== badge);
    if (next.length > 0) doc[uid] = next;
    else delete doc[uid];
    writeJsonSafe(BADGES_PATH, doc);
    return { content: `Значок **${badge}** снят с игрока \`${uid}\`.`, flags: 64 };
  }

  return { content: 'Неизвестное действие.', flags: 64 };
}

export class DiscordGatewayClient {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    this.ws = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.seq = null;
    this.running = false;
    this.appId = null;
  }

  async #discordFetch(endpoint, { method = 'GET', body } = {}) {
    const res = await fetch(`${this.config.discordApiBase}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bot ${this.config.discordBotToken}`,
        'Content-Type': 'application/json',
        'User-Agent': 'DynastioBotFree/1.0',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Discord API ${res.status} on ${endpoint}: ${txt.slice(0, 180)}`);
    }
    return res.status === 204 ? null : res.json();
  }

  async #registerCommands(appId, guilds) {
    try {
      await this.#discordFetch(`/applications/${appId}/commands`, {
        method: 'PUT',
        body: SLASH_COMMANDS,
      });
      for (const g of guilds || []) {
        if (!g?.id) continue;
        await this.#discordFetch(`/applications/${appId}/guilds/${g.id}/commands`, {
          method: 'PUT',
          body: SLASH_COMMANDS,
        }).catch(() => {});
      }
      this.logger.info('Slash commands registered', {
        commands: SLASH_COMMANDS.map((c) => `/${c.name}`),
        guilds: (guilds || []).length,
      });
    } catch (err) {
      this.logger.error('Failed to register slash commands', { error: err?.message ?? String(err) });
    }
  }

  async #handleInteraction(interaction) {
    if (interaction?.type !== 2) return;
    const cmdName = interaction?.data?.name;
    let data;
    try {
      if (cmdName === 'status') {
        const status = await getServerStatus(this.config, { logger: this.logger });
        data = buildStatusPayload(status, this.config);
      } else if (cmdName === 'role') {
        data = await handleRoleCommand(interaction);
      } else if (cmdName === 'badge') {
        data = await handleBadgeCommand(interaction);
      } else {
        data = { content: `Неизвестная команда: /${cmdName}`, flags: 64 };
      }
    } catch (err) {
      data = { content: `Ошибка выполнения команды: ${err?.message ?? String(err)}`, flags: 64 };
    }

    try {
      await this.#discordFetch(`/interactions/${interaction.id}/${interaction.token}/callback`, {
        method: 'POST',
        body: { type: 4, data },
      });
    } catch (err) {
      this.logger.error('Failed to reply to interaction', { cmdName, error: err?.message ?? String(err) });
    }
  }

  #send(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  #startHeartbeat(intervalMs) {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      this.#send({ op: 1, d: this.seq });
    }, Math.max(5000, Number(intervalMs) || 41250));
  }

  #connect() {
    if (!this.running) return;
    if (typeof WebSocket === 'undefined') {
      this.logger.warn('Global WebSocket unavailable; Gateway presence disabled');
      return;
    }

    const ws = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
    this.ws = ws;

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.s !== null && msg.s !== undefined) this.seq = msg.s;

      if (msg.op === 10) {
        this.#startHeartbeat(msg.d?.heartbeat_interval);
        this.#send({
          op: 2,
          d: {
            token: this.config.discordBotToken,
            intents: 1, // GUILDS (non-privileged)
            properties: { os: 'linux', browser: 'dynastio-bot', device: 'dynastio-bot' },
            presence: {
              status: 'online',
              afk: false,
              activities: [{ name: `${this.config.serverLabel} • Dynast.io`, type: 0 }],
            },
          },
        });
      } else if (msg.op === 1) {
        this.#send({ op: 1, d: this.seq });
      } else if (msg.op === 0) {
        if (msg.t === 'READY') {
          this.appId = msg.d?.application?.id || msg.d?.user?.id;
          this.logger.info('Discord Gateway READY (bot is ONLINE)', {
            user: msg.d?.user?.username,
            guilds: (msg.d?.guilds || []).length,
          });
          if (this.appId) {
            void this.#registerCommands(this.appId, msg.d?.guilds || []);
          }
        } else if (msg.t === 'INTERACTION_CREATE') {
          void this.#handleInteraction(msg.d);
        }
      }
    });

    ws.addEventListener('close', (ev) => {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.logger.warn('Discord Gateway closed', { code: ev.code, reason: ev.reason });
      if (this.running) {
        this.reconnectTimer = setTimeout(() => this.#connect(), 5000);
      }
    });

    ws.addEventListener('error', (err) => {
      this.logger.error('Discord Gateway error', { error: err?.message ?? 'ws_error' });
    });
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.#connect();
  }

  stop() {
    this.running = false;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    try {
      this.ws?.close();
    } catch { /* ignore */ }
  }
}
