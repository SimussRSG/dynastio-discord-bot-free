import { setTimeout as delay } from 'node:timers/promises';

export class DiscordApiError extends Error {
  constructor(message, { status, code = null, body = null } = {}) {
    super(message);
    this.name = 'DiscordApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export class DiscordRestClient {
  constructor({
    token,
    apiBase = 'https://discord.com/api/v10',
    timeoutMs = 10000,
    maxRetries = 4,
    baseBackoffMs = 500,
    fetchImpl = globalThis.fetch,
    sleepImpl = (ms) => delay(ms),
    logger = null,
  }) {
    if (!token) {
      throw new Error('DiscordRestClient requires a bot token');
    }
    this.token = token;
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.baseBackoffMs = baseBackoffMs;
    this.fetchImpl = fetchImpl;
    this.sleepImpl = sleepImpl;
    this.logger = logger;
    this.bucketResetAt = new Map();
  }

  async #waitForBucket(routeKey) {
    const resetAt = this.bucketResetAt.get(routeKey);
    if (!resetAt) return;
    const waitMs = resetAt - Date.now();
    if (waitMs > 0) {
      this.logger?.debug('Waiting for Discord rate-limit bucket reset', { routeKey, waitMs });
      await this.sleepImpl(waitMs);
    }
    this.bucketResetAt.delete(routeKey);
  }

  #recordRateLimitHeaders(routeKey, headers) {
    const remaining = headers.get('x-ratelimit-remaining');
    const resetAfter = headers.get('x-ratelimit-reset-after');
    if (remaining === '0' && resetAfter) {
      const sec = Number(resetAfter);
      if (Number.isFinite(sec) && sec > 0) {
        this.bucketResetAt.set(routeKey, Date.now() + Math.ceil(sec * 1000));
      }
    }
  }

  #parseRetryAfterMs(headers, body) {
    const headerVal = headers.get('retry-after');
    if (headerVal !== null) {
      const sec = Number(headerVal);
      if (Number.isFinite(sec) && sec >= 0) {
        return Math.max(50, Math.ceil(sec * 1000));
      }
    }
    if (body && typeof body === 'object' && body.retry_after !== undefined) {
      const sec = Number(body.retry_after);
      if (Number.isFinite(sec) && sec >= 0) {
        return Math.max(50, Math.ceil(sec * 1000));
      }
    }
    return 1000;
  }

  async request(method, routePath, body = undefined) {
    const url = `${this.apiBase}${routePath}`;
    const routeKey = `${method}:${routePath.replace(/\/\d{15,22}$/, '/:id')}`;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.#waitForBucket(routeKey);

      let response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: {
            Authorization: `Bot ${this.token}`,
            'Content-Type': 'application/json',
            'User-Agent': 'DynastioDiscordBotFree/1.0.0',
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (attempt < this.maxRetries) {
          const backoffMs = this.baseBackoffMs * 2 ** attempt;
          this.logger?.warn('Discord network/timeout error, retrying', {
            method,
            routePath,
            attempt: attempt + 1,
            backoffMs,
            error: err?.message ?? String(err),
          });
          await this.sleepImpl(backoffMs);
          continue;
        }
        throw new DiscordApiError(`Network error calling Discord API: ${err?.message ?? err}`, {
          status: 0,
        });
      }

      this.#recordRateLimitHeaders(routeKey, response.headers);

      const rawText = await response.text();
      let parsedBody = null;
      if (rawText) {
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          parsedBody = rawText;
        }
      }

      if (response.ok) {
        return parsedBody;
      }

      if (response.status === 429 && attempt < this.maxRetries) {
        const waitMs = this.#parseRetryAfterMs(response.headers, parsedBody);
        this.logger?.warn('Discord API rate limited (429), retrying', {
          method,
          routePath,
          attempt: attempt + 1,
          waitMs,
        });
        await this.sleepImpl(waitMs);
        continue;
      }

      if (response.status >= 500 && response.status < 600 && attempt < this.maxRetries) {
        const backoffMs = this.baseBackoffMs * 2 ** attempt;
        this.logger?.warn('Discord API 5xx error, retrying', {
          method,
          routePath,
          status: response.status,
          attempt: attempt + 1,
          backoffMs,
        });
        await this.sleepImpl(backoffMs);
        continue;
      }

      const discordCode = parsedBody && typeof parsedBody === 'object' ? parsedBody.code ?? null : null;
      const discordMsg =
        parsedBody && typeof parsedBody === 'object' && parsedBody.message
          ? parsedBody.message
          : `HTTP ${response.status}`;

      throw new DiscordApiError(`Discord API error (${response.status}): ${discordMsg}`, {
        status: response.status,
        code: discordCode,
        body: parsedBody,
      });
    }

    throw new DiscordApiError('Discord API request exceeded max retries', { status: 429 });
  }

  async createMessage(channelId, payload) {
    return this.request('POST', `/channels/${channelId}/messages`, payload);
  }

  async editMessage(channelId, messageId, payload) {
    return this.request('PATCH', `/channels/${channelId}/messages/${messageId}`, payload);
  }

  async upsertStatusMessage(channelId, messageId, payload) {
    if (messageId) {
      try {
        const updated = await this.editMessage(channelId, messageId, payload);
        return { message: updated, created: false };
      } catch (err) {
        if (err instanceof DiscordApiError && err.status === 404) {
          this.logger?.warn('Status message not found (404), creating a new message', {
            channelId,
            messageId,
          });
        } else {
          throw err;
        }
      }
    }

    const created = await this.createMessage(channelId, payload);
    return { message: created, created: true };
  }
}
