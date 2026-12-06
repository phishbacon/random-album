import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  PlexError,
  buildAuthUrl,
  createPin,
  discoverServer,
  fetchArt,
  fetchPin,
  fetchUser,
  getMusicSections,
  getRandomAlbum,
} from './plex.mjs';
import { createSpotifyLookup, resolveApple } from './links.mjs';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function firstForwardedValue(header) {
  const [first] = String(header ?? '').split(',');
  const value = first.trim();
  return value || null;
}

/** Where plex.tv should send the browser back to, as the proxy knows it. */
function forwardUrlFor(req) {
  const proto = firstForwardedValue(req.headers['x-forwarded-proto']) ?? 'http';
  const host =
    firstForwardedValue(req.headers['x-forwarded-host']) ??
    req.headers.host ??
    'localhost';
  return `${proto}://${host}/`;
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) {
      throw new PlexError(413, 'too_large', 'Request body too large');
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new PlexError(400, 'bad_request', 'Request body must be JSON');
  }
}

/**
 * The whole HTTP surface: static page, sign-in endpoints, and the random
 * album endpoint. Plex access is kept server-side; the browser only ever
 * sees the resulting JSON.
 */
export function createApp({ env = process.env, store, fetchFn = globalThis.fetch } = {}) {
  const persisted = store.get();
  const clientId = env.PLEX_CLIENT_ID ?? persisted.clientId ?? randomUUID();
  if (persisted.clientId !== clientId) store.set({ clientId });

  const spotifyLookup = createSpotifyLookup({
    clientId: env.SPOTIFY_CLIENT_ID,
    clientSecret: env.SPOTIFY_CLIENT_SECRET,
    fetchFn,
  });

  const state = {
    token: env.PLEX_TOKEN ?? persisted.token ?? null,
    user: persisted.user ?? null,
    libraryKey: persisted.libraryKey ?? null,
    pin: null,
    base: null,
    serverName: null,
    sections: null,
  };

  function persistCredentials() {
    if (env.PLEX_TOKEN) return; // env wins; there is nothing to store.
    store.set({ token: state.token, user: state.user });
  }

  async function status() {
    if (state.pin) {
      const pin = await fetchPin(state.pin, clientId, { fetchFn });
      if (pin.ok && pin.authToken) {
        const user = await fetchUser(pin.authToken, { clientId, fetchFn });
        state.pin = null;
        state.token = pin.authToken;
        state.user = user.ok ? user.user.name : 'Plex user';
        persistCredentials();
      } else if (!pin.ok) {
        state.pin = null;
        return { authed: Boolean(state.token), user: state.user, pin: 'expired' };
      }
    }
    return { authed: Boolean(state.token), user: state.user, pin: state.pin ? 'pending' : null };
  }

  async function ensureLibrary() {
    if (state.sections) return;
    if (env.PLEX_URL) {
      state.base = env.PLEX_URL;
      state.serverName = env.PLEX_URL;
      state.sections = await getMusicSections(state.base, state.token, { fetchFn });
    } else {
      const found = await discoverServer(state.token, { clientId, fetchFn });
      state.base = found.base;
      state.serverName = found.name;
      state.sections = found.sections;
    }
    if (state.sections.length === 0) {
      throw new PlexError(404, 'no_music_library', 'No music library found on your Plex server');
    }
  }

  function dropServerCache() {
    state.base = null;
    state.serverName = null;
    state.sections = null;
  }

  /**
   * The chosen library wins; otherwise every music library is equally
   * likely. A stale choice (library removed, different server) falls back
   * rather than failing the draw.
   */
  function pickSection() {
    const chosen = state.sections.find((s) => s.key === state.libraryKey);
    if (chosen) return { section: chosen, selected: chosen.key };
    const section = state.sections[Math.floor(Math.random() * state.sections.length)];
    return { section, selected: null };
  }

  async function randomAlbum(res) {
    if (!state.token) {
      throw new PlexError(401, 'auth_required', 'Sign in with Plex to browse your library');
    }
    await ensureLibrary();
    const { section, selected } = pickSection();
    const album = await getRandomAlbum(state.base, state.token, section.key, { fetchFn });
    if (!album) {
      throw new PlexError(404, 'no_albums', `${section.title} has no albums`);
    }
    const [apple, spotify] = await Promise.all([
      resolveApple(album, fetchFn),
      spotifyLookup(album),
    ]);
    sendJson(res, 200, {
      album: {
        ...album,
        art: album.thumb ? `/api/art?path=${encodeURIComponent(album.thumb)}` : null,
      },
      server: state.serverName,
      library: section.title,
      libraries: state.sections,
      selected,
      links: { apple, spotify },
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/api/auth/status') {
      return sendJson(res, 200, await status());
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/start') {
      const pin = await createPin(clientId, { fetchFn });
      state.pin = pin;
      const forwardUrl = forwardUrlFor(req);
      return sendJson(res, 200, {
        authUrl: buildAuthUrl({ clientId, code: pin.code, forwardUrl }),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      state.pin = null;
      state.token = null;
      state.user = null;
      dropServerCache();
      persistCredentials();
      return sendJson(res, 200, { authed: false });
    }
    if (req.method === 'POST' && url.pathname === '/api/library') {
      const body = await readJsonBody(req);
      const key = body.key == null ? null : String(body.key);
      if (key !== null) {
        if (!state.token) {
          throw new PlexError(401, 'auth_required', 'Sign in with Plex first');
        }
        await ensureLibrary();
        if (!state.sections.some((section) => section.key === key)) {
          throw new PlexError(400, 'unknown_library', 'That library is not on your Plex server');
        }
        state.libraryKey = key;
      } else {
        state.libraryKey = null;
      }
      store.set({ libraryKey: state.libraryKey });
      return sendJson(res, 200, { selected: state.libraryKey });
    }
    if (req.method === 'GET' && url.pathname === '/api/album') {
      return await randomAlbum(res);
    }
    if (req.method === 'GET' && url.pathname === '/api/art') {
      if (!state.base) {
        throw new PlexError(401, 'auth_required', 'Sign in with Plex to browse your library');
      }
      const response = await fetchArt(state.base, state.token, url.searchParams.get('path') ?? '', {
        fetchFn,
      });
      res.writeHead(200, {
        'content-type': response.headers.get('content-type') ?? 'image/jpeg',
        'cache-control': 'private, max-age=86400',
      });
      return res.end(Buffer.from(await response.arrayBuffer()));
    }

    if (req.method === 'GET' && STATIC_FILES.has(url.pathname)) {
      const [file, type] = STATIC_FILES.get(url.pathname);
      const body = await readFile(path.join(PUBLIC_DIR, file));
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
      return res.end(body);
    }

    throw new PlexError(404, 'not_found', 'Not found');
  }

  return http.createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (err) {
      if (!(err instanceof PlexError)) {
        // Server went away (moved IP, restarted): retry discovery next time.
        dropServerCache();
        console.error(err);
        return sendJson(res, 502, {
          error: 'unreachable',
          message: 'Could not reach your Plex server',
        });
      }
      sendJson(res, err.status, { error: err.code, message: err.message });
    }
  });
}
