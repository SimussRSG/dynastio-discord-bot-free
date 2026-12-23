const COLOR_ONLINE = 0x10b981;
const COLOR_OFFLINE = 0xef4444;

export function buildDirectConnectUrl(serverDomain) {
  const cleaned = String(serverDomain ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');

  if (!cleaned) {
    throw new Error('SERVER_DOMAIN is required to build connect URL');
  }

  const hostWithPort = /:\d+$/.test(cleaned) ? cleaned : `${cleaned}:443`;
  return `https://dynast.io/?direct=${hostWithPort}`;
}

export function formatUptime(uptimeSeconds) {
  if (uptimeSeconds === null || uptimeSeconds === undefined || !Number.isFinite(uptimeSeconds)) {
    return '—';
  }
  const total = Math.max(0, Math.floor(uptimeSeconds));
  if (total < 60) {
    return '< 1м';
  }
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);

  const parts = [];
  if (days > 0) parts.push(`${days}д`);
  if (hours > 0 || days > 0) parts.push(`${hours}ч`);
  parts.push(`${minutes}м`);
  return parts.join(' ');
}

function formatTopPlayer(topPlayer) {
  if (!topPlayer || !topPlayer.name) return '—';
  const details = [];
  if (topPlayer.level !== null && topPlayer.level !== undefined) {
    details.push(`ур. ${topPlayer.level}`);
  }
  if (topPlayer.score !== null && topPlayer.score !== undefined) {
    details.push(`${topPlayer.score} очк.`);
  }
  return details.length > 0 ? `${topPlayer.name} (${details.join(', ')})` : topPlayer.name;
}

export function buildStatusPayload(status, config) {
  const isOnline = Boolean(status?.online);
  const label = status?.serverLabel || config.serverLabel || 'Dynast.io Server';
  const playersText =
    status?.maxPlayers > 0
      ? `${status.playersOnline ?? 0} / ${status.maxPlayers}`
      : `${status?.playersOnline ?? 0}`;

  const fields = [
    {
      name: 'Статус',
      value: isOnline ? '🟢 Онлайн' : '🔴 Офлайн',
      inline: true,
    },
    {
      name: 'Игроки',
      value: isOnline ? playersText : status?.maxPlayers > 0 ? `0 / ${status.maxPlayers}` : '0',
      inline: true,
    },
    {
      name: 'Аптайм',
      value: isOnline ? formatUptime(status?.uptimeSeconds) : '—',
      inline: true,
    },
  ];

  if (isOnline) {
    fields.push({
      name: 'Топ игрок',
      value: formatTopPlayer(status?.topPlayer),
      inline: false,
    });
  } else {
    fields.push({
      name: 'Состояние',
      value: 'Сервер временно недоступен. Статус обновляется автоматически.',
      inline: false,
    });
  }

  const embed = {
    title: label,
    color: isOnline ? COLOR_ONLINE : COLOR_OFFLINE,
    fields,
    footer: {
      text: `Обновление каждые ${config.pollIntervalSec}с • ${config.serverDomain}`,
    },
    timestamp: status?.checkedAt || new Date().toISOString(),
  };

  const connectUrl = buildDirectConnectUrl(config.serverDomain);

  return {
    embeds: [embed],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 5,
            label: 'Подключиться',
            url: connectUrl,
          },
        ],
      },
    ],
  };
}
