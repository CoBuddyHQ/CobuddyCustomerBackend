export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const DEFAULT_STUN_SERVERS: IceServerEntry[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
];

export function resolveConfiguredIceServers(): IceServerEntry[] {
  const servers: IceServerEntry[] = [...DEFAULT_STUN_SERVERS];

  const jsonRaw = (process.env.ICE_SERVERS_JSON || '').trim();
  if (jsonRaw) {
    try {
      const parsed = JSON.parse(jsonRaw);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (entry && entry.urls) {
            servers.push(entry);
          }
        }
      }
    } catch {
      // Ignore malformed optional override and keep defaults
    }
  }

  const turnUrlsRaw = (process.env.TURN_URLS || process.env.TURN_URL || '').trim();
  if (turnUrlsRaw) {
    const urls = turnUrlsRaw
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length > 0) {
      const username = (process.env.TURN_USERNAME || '').trim() || undefined;
      const credential = (process.env.TURN_CREDENTIAL || '').trim() || undefined;
      servers.push({
        urls: urls.length === 1 ? urls[0] : urls,
        ...(username ? { username } : {}),
        ...(credential ? { credential } : {}),
      });
    }
  }

  return servers;
}
