/**
 * Everything that speaks Plex: the plex.tv sign-in (PIN) flow, server
 * discovery, and the few Media Server queries we need.
 *
 * Every response is requested as JSON via `Accept: application/json`, so
 * there is no XML anywhere in this file.
 */

export const PRODUCT = 'Random Album';

const PLEX_TV = 'https://plex.tv';

/** Nothing on this side should wait forever for a slow or black-holed host. */
const REQUEST_TIMEOUT_MS = 8000;

export class PlexError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function deviceHeaders(clientId) {
  const headers = {
    Accept: 'application/json',
    'X-Plex-Product': PRODUCT,
  };
  if (clientId) headers['X-Plex-Client-Identifier'] = clientId;
  return headers;
}

async function plexTv(pathname, { method = 'GET', clientId, token, body, fetchFn }) {
  // Every plex.tv endpoint rejects requests without the client identifier;
  // failing here beats surfacing plex.tv's 400 as if it were our bug.
  if (!clientId) {
    throw new PlexError(
      500,
      'missing_client_id',
      'Internal error: plex.tv request had no client identifier',
    );
  }
  const res = await fetchFn(`${PLEX_TV}${pathname}`, {
    method,
    headers: { ...deviceHeaders(clientId), ...(token ? { 'X-Plex-Token': token } : {}) },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) return { ok: false, status: res.status };
  return { ok: true, data: await res.json() };
}

/** Create a time-limited PIN the user claims at app.plex.tv. */
export async function createPin(clientId, { fetchFn = globalThis.fetch } = {}) {
  const body = new URLSearchParams({
    strong: 'true',
    'X-Plex-Product': PRODUCT,
    'X-Plex-Client-Identifier': clientId,
  });
  const res = await plexTv('/api/v2/pins', {
    method: 'POST',
    clientId,
    body,
    fetchFn,
  });
  if (!res.ok || !res.data.id) {
    throw new PlexError(res.status ?? 502, 'pin_failed', 'Could not create a Plex sign-in code');
  }
  return { id: res.data.id, code: res.data.code };
}

/** The url the user opens to approve the PIN (they return to `forwardUrl`). */
export function buildAuthUrl({ clientId, code, forwardUrl }) {
  const params = new URLSearchParams({
    clientID: clientId,
    code,
    'context[device][product]': PRODUCT,
  });
  if (forwardUrl) params.set('forwardUrl', forwardUrl);
  return `https://app.plex.tv/auth#?${params}`;
}

/** Poll the PIN; `authToken` is null until the user has approved it. */
export async function fetchPin(pin, clientId, { fetchFn = globalThis.fetch } = {}) {
  const res = await plexTv(
    `/api/v2/pins/${pin.id}?${new URLSearchParams({ code: pin.code })}`,
    { clientId, fetchFn },
  );
  if (!res.ok) return { ok: false, status: res.status, authToken: null };
  return { ok: true, authToken: res.data.authToken ?? null };
}

/** 200 = valid token, 401 = rejected; anything else is an outage, not a bad token. */
export async function fetchUser(token, { clientId, fetchFn = globalThis.fetch } = {}) {
  const res = await plexTv('/api/v2/user', { clientId, token, fetchFn });
  if (res.ok) return { ok: true, user: { name: res.data.username ?? res.data.title ?? 'Plex user' } };
  if (res.status === 401) return { ok: false, invalid: true };
  return { ok: false, unreachable: true };
}

/** Every Plex Media Server this account can reach, with usable connections first. */
export async function listServers(token, { clientId, fetchFn = globalThis.fetch } = {}) {
  const res = await plexTv('/api/v2/resources?includeHttps=1&includeRelay=1', {
    clientId,
    token,
    fetchFn,
  });
  if (!res.ok) {
    throw new PlexError(res.status, 'resources_failed', 'Could not list your Plex servers');
  }
  const servers = (Array.isArray(res.data) ? res.data : []).filter((r) => r.provides === 'server');
  const rank = (c) => (c.relay ? 2 : c.local ? 0 : 1);
  return servers.map((server) => ({
    name: server.name,
    connections: [...server.connections]
      .filter((c) => c.uri)
      .sort((a, b) => rank(a) - rank(b)),
  }));
}

async function pmsJson(base, pathname, token, { fetchFn }) {
  const res = await fetchFn(`${base}${pathname}`, {
    headers: { Accept: 'application/json', 'X-Plex-Token': token },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new PlexError(res.status, 'pms_failed', `Plex server refused ${pathname}`);
  return res.json();
}

/** Music libraries (type "artist") on a server. */
export async function getMusicSections(base, token, { fetchFn = globalThis.fetch } = {}) {
  const data = await pmsJson(base, '/library/sections', token, { fetchFn });
  const dirs = data?.MediaContainer?.Directory ?? [];
  return dirs.filter((d) => d.type === 'artist').map((d) => ({ key: d.key, title: d.title }));
}

/**
 * Find a reachable server that has a music library: try every connection
 * (local, then remote, then relay) until one answers with sections.
 */
export async function discoverServer(
  token,
  { clientId, fetchFn = globalThis.fetch } = {},
) {
  const servers = await listServers(token, { clientId, fetchFn });
  if (servers.length === 0) {
    throw new PlexError(404, 'no_servers', 'No Plex servers are shared with this account');
  }
  let sawServer = false;
  for (const server of servers) {
    for (const connection of server.connections) {
      try {
        sawServer = true;
        const sections = await getMusicSections(connection.uri, token, { fetchFn });
        return { base: connection.uri, name: server.name, sections };
      } catch {
        // Try the next connection.
      }
    }
  }
  if (!sawServer) {
    throw new PlexError(502, 'no_connections', 'No reachable connection to any Plex server');
  }
  throw new PlexError(502, 'unreachable', 'Could not reach any of your Plex servers');
}

/**
 * One random album, sorted server-side by `sort=random` over the whole
 * library (the same mechanism Plex's own shuffle UIs use).
 */
export async function getRandomAlbum(base, token, sectionKey, { fetchFn = globalThis.fetch } = {}) {
  const query = new URLSearchParams({
    type: '9',
    sort: 'random',
    'X-Plex-Container-Size': '1',
    'X-Plex-Container-Start': '0',
  });
  const data = await pmsJson(base, `/library/sections/${sectionKey}/all?${query}`, token, {
    fetchFn,
  });
  const container = data?.MediaContainer ?? {};
  // Music items come back as `Metadata`; some server versions emit `Directory`.
  const album = (container.Metadata ?? container.Directory ?? [])[0];
  if (!album) return null;
  return {
    ratingKey: album.ratingKey,
    title: album.title ?? 'Unknown album',
    artist: album.parentTitle ?? 'Unknown artist',
    year: album.year ?? null,
    thumb: album.thumb ?? null,
  };
}

/** Fetch album art straight from the server so the token never reaches the browser. */
export async function fetchArt(base, token, pathname, { fetchFn = globalThis.fetch } = {}) {
  if (!pathname.startsWith('/library/')) {
    throw new PlexError(400, 'bad_path', 'Only /library/ paths are proxied');
  }
  const res = await fetchFn(`${base}${pathname}`, {
    headers: { 'X-Plex-Token': token },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new PlexError(res.status, 'art_failed', 'Album art not found');
  return res;
}
