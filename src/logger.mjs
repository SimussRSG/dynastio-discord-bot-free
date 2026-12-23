const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function maskSecret(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return '';
  }
  if (value.length <= 8) {
    return '***';
  }
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

function redactValue(key, value) {
  if (typeof value === 'string' && /token|secret|password|authorization|key/i.test(key)) {
    return maskSecret(value);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const copy = {};
    for (const [k, v] of Object.entries(value)) {
      copy[k] = redactValue(k, v);
    }
    return copy;
  }
  return value;
}

export function createLogger(level = 'info', sink = console) {
  const minLevel = LEVELS[String(level).toLowerCase()] ?? LEVELS.info;

  function emit(lvl, msg, meta = undefined) {
    if (LEVELS[lvl] < minLevel) return;
    const entry = {
      ts: new Date().toISOString(),
      level: lvl,
      msg,
    };
    if (meta && typeof meta === 'object') {
      entry.meta = redactValue('meta', meta);
    }
    const line = JSON.stringify(entry);
    if (lvl === 'error') {
      sink.error(line);
    } else if (lvl === 'warn') {
      sink.warn(line);
    } else {
      sink.log(line);
    }
  }

  return {
    debug: (msg, meta) => emit('debug', msg, meta),
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
  };
}
