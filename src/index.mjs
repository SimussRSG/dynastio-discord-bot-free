import { loadConfig, sanitizeConfigForLog } from './config.mjs';
import { createLogger } from './logger.mjs';
import { DiscordRestClient } from './discord-client.mjs';
import { StatusBot } from './bot.mjs';

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  logger.info('Configuration loaded', sanitizeConfigForLog(config));

  const discordClient = new DiscordRestClient({
    token: config.discordBotToken,
    apiBase: config.discordApiBase,
    logger,
  });

  const bot = new StatusBot({
    config,
    discordClient,
    logger,
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Received shutdown signal', { signal });
    await bot.stop();
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await bot.start();
}

main().catch((err) => {
  const logger = createLogger('error');
  logger.error('Fatal startup error', { error: err?.message ?? String(err) });
  process.exit(1);
});
