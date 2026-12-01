export function safeWebUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? value : null;
  } catch {
    return null;
  }
}

export function statusId(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !['x.com', 'twitter.com'].includes(url.hostname) || url.username || url.password || url.port) return null;
    return /^\/(?:[A-Za-z0-9_]{1,15}\/status|i\/(?:web\/)?status)\/(\d{1,30})(?:\/(?:photo|video)\/\d+)?\/?$/.exec(url.pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

export function cleanShareUrl(value: unknown, expectedPostId: string): unknown {
  if (typeof value !== 'string' || statusId(value) !== expectedPostId) return value;
  const fragmentAt = value.indexOf('#');
  const body = fragmentAt < 0 ? value : value.slice(0, fragmentAt);
  const fragment = fragmentAt < 0 ? '' : value.slice(fragmentAt);
  const queryAt = body.indexOf('?');
  if (queryAt < 0) return value;
  let changed = false;
  const kept = body.slice(queryAt + 1).split('&').filter((part) => {
    try {
      const key = decodeURIComponent(part.split('=', 1)[0]!.replace(/\+/g, ' '));
      if (key === 'a' || key === 's') {
        changed = true;
        return false;
      }
    } catch {}
    return true;
  });
  return changed ? body.slice(0, queryAt) + (kept.length ? `?${kept.join('&')}` : '') + fragment : value;
}
