import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fakeFetch, header } from './helpers.mjs';
import { createApp } from '../src/app.mjs';
import { createStore } from '../src/store.mjs';

const nodeFetch = globalThis.fetch;

const ALBUM = {
  ratingKey: '9001',
  title: 'Dummy',
  parentTitle: 'Jimi Hendrix',
  year: 1967,
  thumb: '/library/metadata/9001/thumb/1700000000',
};

function pmsHandler(options = {}) {
  const { album = ALBUM } = options;
  const sections = options.sections ?? [{ key: '1', title: 'Music', album }];
  return async (request) => {
    const url = new URL(request.url);
    if (url.origin === 'http://plex.test' && url.pathname === '/library/sections') {
      assert.equal(header(request, 'x-plex-token'), 'user-token');
      return {
        body: {
          MediaContainer: {
            Directory: sections.map(({ key, title }) => ({ key, type: 'artist', title })),
          },
        },
      };
    }
    const sectionMatch = url.pathname.match(/^\/library\/sections\/([^/]+)\/all/);
    if (url.origin === 'http://plex.test' && sectionMatch) {
      const section = sections.find((s) => s.key === sectionMatch[1]);
      const found = section?.album ?? null;
      return { body: { MediaContainer: { size: found ? 1 : 0, Metadata: found ? [found] : [] } } };
    }
    if (url.origin === 'http://plex.test' && url.pathname === '/library/metadata/9001/thumb/1700000000') {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    }
    if (url.hostname === 'itunes.apple.com') {
      return {
        body: {
          results: [
            {
              collectionName: 'Dummy (Deluxe Edition)',
              artistName: 'Jimi Hendrix',
              collectionViewUrl: 'https://music.apple.com/us/album/dummy/111',
            },
          ],
        },
      };
    }
    if (request.url.includes('accounts.spotify.com/api/token')) {
      return { body: { access_token: 'spot-token', expires_in: 3600 } };
    }
    if (url.hostname === 'api.spotify.com') {
      return {
        body: {
          albums: {
            items: [
              { name: 'Dummy', artists: [{ name: 'Jimi Hendrix' }], external_urls: { spotify: 'https://open.spotify.com/album/222' } },
            ],
          },
        },
      };
    }
    return null; // Unstubbed: fails the test with the URL.
  };
}

function appFor({ env, handler }) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'random-album-'));
  const store = createStore(path.join(dataDir, 'plex.json'));
  const app = createApp({ env: { ...env }, store, fetchFn: fakeFetch(handler) });
  return { app, store, file: path.join(dataDir, 'plex.json') };
}

async function start(app) {
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  return app.address().port;
}

const baseEnv = {
  PLEX_URL: 'http://plex.test',
  PLEX_TOKEN: 'user-token',
  SPOTIFY_CLIENT_ID: 'id',
  SPOTIFY_CLIENT_SECRET: 'secret',
};

test('serves the app page', async (t) => {
  const { app } = appFor({ env: baseEnv, handler: pmsHandler() });
  const port = await start(app);
  t.after(() => app.close());

  const res = await nodeFetch(`http://127.0.0.1:${port}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(await res.text(), /<h1>Random Album<\/h1>/);
});

test('returns a random album with artwork and storefront links', async (t) => {
  const { app } = appFor({ env: baseEnv, handler: pmsHandler() });
  const port = await start(app);
  t.after(() => app.close());

  const res = await nodeFetch(`http://127.0.0.1:${port}/api/album`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.album, {
    ratingKey: '9001',
    title: 'Dummy',
    artist: 'Jimi Hendrix',
    year: 1967,
    thumb: '/library/metadata/9001/thumb/1700000000',
    art: `/api/art?path=${encodeURIComponent('/library/metadata/9001/thumb/1700000000')}`,
  });
  assert.equal(body.library, 'Music');
  assert.equal(body.links.apple.url, 'https://music.apple.com/us/album/dummy/111');
  assert.equal(body.links.spotify.url, 'https://open.spotify.com/album/222');
});

test('proxies album art without leaking the token to the browser', async (t) => {
  const { app } = appFor({ env: baseEnv, handler: pmsHandler() });
  const port = await start(app);
  t.after(() => app.close());

  // Prime the server cache, then fetch art through the proxy.
  await nodeFetch(`http://127.0.0.1:${port}/api/album`);
  const res = await nodeFetch(
    `http://127.0.0.1:${port}/api/art?path=${encodeURIComponent('/library/metadata/9001/thumb/1700000000')}`,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3]);

  const escaped = await nodeFetch(
    `http://127.0.0.1:${port}/api/art?path=${encodeURIComponent('http://evil.test/steal')}`,
  );
  assert.equal(escaped.status, 400);
});

test('requires sign-in before handing out albums', async (t) => {
  const { app } = appFor({ env: { PLEX_URL: 'http://plex.test' }, handler: pmsHandler() });
  const port = await start(app);
  t.after(() => app.close());

  const res = await nodeFetch(`http://127.0.0.1:${port}/api/album`);
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error, 'auth_required');
  assert.match(body.message, /Sign in/);
});

test('signs in through the plex.tv PIN flow and persists the token', async (t) => {
  let claimed = false;
  const handler = async (request) => {
    if (request.method === 'POST' && request.url === 'https://plex.tv/api/v2/pins') {
      const form = new URLSearchParams(String(request.body));
      assert.equal(form.get('strong'), 'true');
      return { body: { id: 7, code: 'pin-code' } };
    }
    if (request.url.startsWith('https://plex.tv/api/v2/pins/7')) {
      return { body: { authToken: claimed ? 'claimed-token' : null } };
    }
    if (request.url === 'https://plex.tv/api/v2/user') {
      assert.equal(header(request, 'x-plex-token'), 'claimed-token');
      return { body: { username: 'casey' } };
    }
    if (request.url.startsWith('https://plex.tv/api/v2/resources')) {
      assert.equal(header(request, 'x-plex-token'), 'claimed-token');
      assert.equal(header(request, 'x-plex-client-identifier'), store.get().clientId);
      return {
        body: [
          {
            provides: 'server',
            name: 'NAS',
            connections: [{ uri: 'http://plex.test', local: true, relay: false }],
          },
        ],
      };
    }
    return pmsHandler()(request);
  };

  const { app, store, file } = appFor({ env: { PLEX_URL: 'http://plex.test' }, handler });
  const port = await start(app);
  t.after(() => app.close());
  const origin = `http://127.0.0.1:${port}`;

  const started = await nodeFetch(`${origin}/api/auth/start`, { method: 'POST' });
  assert.equal(started.status, 200);
  const { authUrl } = await started.json();
  const params = new URLSearchParams(authUrl.slice(authUrl.indexOf('#?') + 2));
  assert.equal(params.get('code'), 'pin-code');
  assert.equal(params.get('clientID'), store.get().clientId);
  assert.equal(params.get('forwardUrl'), `${origin}/`, 'no proxy: use the host as given');

  const pending = await (await nodeFetch(`${origin}/api/auth/status`)).json();
  assert.deepEqual(pending, { authed: false, user: null, pin: 'pending' });
  claimed = true;
  const done = await (await nodeFetch(`${origin}/api/auth/status`)).json();
  assert.deepEqual(done, { authed: true, user: 'casey', pin: null });
  assert.equal(store.get().token, 'claimed-token');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, 'claimed-token');

  const signedOut = await (await nodeFetch(`${origin}/api/auth/logout`, { method: 'POST' })).json();
  assert.deepEqual(signedOut, { authed: false });
  assert.equal(store.get().token, null);
});

test('reports an empty library instead of an empty album', async (t) => {
  const { app } = appFor({ env: baseEnv, handler: pmsHandler({ album: null }) });
  const port = await start(app);
  t.after(() => app.close());

  const res = await nodeFetch(`http://127.0.0.1:${port}/api/album`);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'no_albums');
});

const TWO_LIBRARIES = [
  {
    key: '1',
    title: 'Music',
    album: { ratingKey: '11', title: 'Music Album', parentTitle: 'Some Artist', year: 2001, thumb: null },
  },
  {
    key: '2',
    title: 'Pimsleur',
    album: { ratingKey: '22', title: 'French Level 4', parentTitle: 'Pimsleur', year: 2020, thumb: null },
  },
];

test('draws only from the chosen music library and remembers it', async (t) => {
  const { app, store, file } = appFor({
    env: baseEnv,
    handler: pmsHandler({ sections: TWO_LIBRARIES }),
  });
  const port = await start(app);
  t.after(() => app.close());
  const origin = `http://127.0.0.1:${port}`;
  const choose = (key) =>
    nodeFetch(`${origin}/api/library`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    });

  // Until a choice is made, every music library is on offer.
  const first = await (await nodeFetch(`${origin}/api/album`)).json();
  assert.deepEqual(first.libraries, [
    { key: '1', title: 'Music' },
    { key: '2', title: 'Pimsleur' },
  ]);
  assert.equal(first.selected, null);

  assert.equal((await choose('2')).status, 200);
  assert.equal(store.get().libraryKey, '2');

  for (let i = 0; i < 3; i++) {
    const data = await (await nodeFetch(`${origin}/api/album`)).json();
    assert.equal(data.library, 'Pimsleur');
    assert.equal(data.selected, '2');
    assert.equal(data.album.title, 'French Level 4');
  }

  // The choice lives on disk, so it survives a restart.
  assert.equal(createStore(file).get().libraryKey, '2');

  // Clearing it returns to drawing across every library.
  await choose(null);
  assert.equal(store.get().libraryKey, null);
  const cleared = await (await nodeFetch(`${origin}/api/album`)).json();
  assert.equal(cleared.selected, null);
  assert.ok(['Music', 'Pimsleur'].includes(cleared.library));
});

test('rejects a library that is not on the server', async (t) => {
  const { app, store } = appFor({
    env: baseEnv,
    handler: pmsHandler({ sections: TWO_LIBRARIES }),
  });
  const port = await start(app);
  t.after(() => app.close());

  const res = await nodeFetch(`http://127.0.0.1:${port}/api/library`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: '999' }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'unknown_library');
  assert.equal(store.get().libraryKey, undefined);
});

test('rejects a malformed library request', async (t) => {
  const { app } = appFor({ env: baseEnv, handler: pmsHandler() });
  const port = await start(app);
  t.after(() => app.close());

  const res = await nodeFetch(`http://127.0.0.1:${port}/api/library`, {
    method: 'POST',
    body: 'not json',
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'bad_request');
});

test('the page and the script agree on element ids', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const script = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, `duplicate ids in index.html: ${ids.join(', ')}`);

  const referenced = [...script.matchAll(/\bel\('([^']+)'\)/g)].map((match) => match[1]);
  assert.ok(referenced.length > 0, 'app.js should reference elements');
  for (const id of referenced) {
    assert.ok(ids.includes(id), `app.js uses #${id}, which index.html does not define`);
  }
});

test('builds the Plex return URL the way the proxy sees it', async (t) => {
  const handler = async (request) => {
    if (request.method === 'POST' && request.url === 'https://plex.tv/api/v2/pins') {
      return { body: { id: 9, code: 'pin-code' } };
    }
    return null;
  };
  const { app } = appFor({ env: { PLEX_URL: 'http://plex.test' }, handler });
  const port = await start(app);
  t.after(() => app.close());

  const res = await nodeFetch(`http://127.0.0.1:${port}/api/auth/start`, {
    method: 'POST',
    headers: {
      // An HTTPS-terminating proxy in front of us, on a non-default host.
      'x-forwarded-proto': 'https, http',
      'x-forwarded-host': 'music.example.com',
    },
  });
  assert.equal(res.status, 200);
  const { authUrl } = await res.json();
  const params = new URLSearchParams(authUrl.slice(authUrl.indexOf('#?') + 2));
  assert.equal(params.get('forwardUrl'), 'https://music.example.com/');
});
