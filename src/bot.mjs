import fs from 'node:fs';
import path from 'node:path';
import { buildStatusPayload } from './embed-builder.mjs';
import { getServerStatus } from './status-source.mjs';

export function loadState(stateFile) {
  try {
    if (!fs.existsSync(stateFile)) return {};
    const raw = fs.readFileSync(stateFile, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveState(stateFile, state) {
  const dir = path.dirname(stateFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${stateFile}.tmp`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpFile, stateFile);
}

export class StatusBot {
  constructor({ config, discordClient, logger, statusFetcher = getServerStatus }) {
    this.config = config;
    this.discordClient = discordClient;
    this.logger = logger;
    this.statusFetcher = statusFetcher;

    const persisted = loadState(config.stateFile);
    this.statusMessageId = config.statusMessageId || persisted.statusMessageId || null;
    this.timer = null;
    this.running = false;
    this.inFlightTick = null;
  }

  async tick() {
    if (this.inFlightTick) {
      return this.inFlightTick;
    }

    const run = async () => {
      const status = await this.statusFetcher(this.config, { logger: this.logger });
      const payload = buildStatusPayload(status, this.config);

      const { message, created } = await this.discordClient.upsertStatusMessage(
        this.config.statusChannelId,
        this.statusMessageId,
        payload,
      );

      if (message?.id && message.id !== this.statusMessageId) {
        this.statusMessageId = message.id;
      }

      saveState(this.config.stateFile, {
        statusMessageId: this.statusMessageId,
        lastOnline: status.online,
        lastPlayersOnline: status.playersOnline,
        lastSource: status.source,
        lastUpdatedAt: status.checkedAt,
      });

      this.logger.info('Status message synchronized', {
        action: created ? 'created' : 'edited',
        messageId: this.statusMessageId,
        online: status.online,
        playersOnline: status.playersOnline,
        source: status.source,
      });

      return { status, messageId: this.statusMessageId, created };
    };

    this.inFlightTick = run().finally(() => {
      this.inFlightTick = null;
    });

    return this.inFlightTick;
  }

  #scheduleNext() {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      try {
        await this.tick();
      } catch (err) {
        this.logger.error('Status sync tick failed', {
          error: err?.message ?? String(err),
        });
      } finally {
        this.#scheduleNext();
      }
    }, this.config.pollIntervalSec * 1000);
    this.timer.unref?.();
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.logger.info('Starting Dynast.io Discord status bot', {
      pollIntervalSec: this.config.pollIntervalSec,
      channelId: this.config.statusChannelId,
      messageId: this.statusMessageId,
    });

    try {
      await this.tick();
    } catch (err) {
      this.logger.error('Initial status sync tick failed', {
        error: err?.message ?? String(err),
      });
    }

    this.#scheduleNext();
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightTick) {
      try {
        await this.inFlightTick;
      } catch {
        // Already logged in tick caller
      }
    }
    this.logger.info('Dynast.io Discord status bot stopped cleanly');
  }
}
