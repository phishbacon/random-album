import assert from 'node:assert/strict';
import test from 'node:test';
import { header, stubFetch } from './helpers.mjs';
import { buildAuthUrl, createPin, discoverServer, fetchPin, getRandomAlbum, listServers } from '../src/plex.mjs';

test('createPin posts a strong pin carrying our identity', async () => {
  const restore = stubFetch(async (request) => {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, 'https://plex.tv/api/v2/pins');
    const form = new URLSearchParams(String(request.body));
    assert.equal(form.get('strong'), 'true');
    assert.equal(form.get('X-Plex-Client-Identifier'), 'client-1');
    assert.equal(header(request, 'x-plex-product'), 'Random Album');
    assert.equal(header(request, 'accept'), 'application/json');
    return { body: { id: 42, code: 'abc123' } };
  });
  try {
    assert.deepEqual(await createPin('client-1'), { id: 42, code: 'abc123' });
  } finally {
    restore();
  }
});

test('buildAuthUrl carries client, code, forward url and product context', () => {
  const url = buildAuthUrl({
    clientId: 'client-1',
    code: 'abc123',
    forwardUrl: 'http://localhost:3000/',
  });
  assert.ok(url.startsWith('https://app.plex.tv/auth#?'));
  const params = new URLSearchParams(url.slice(url.indexOf('#?') + 2));
  assert.equal(params.get('clientID'), 'client-1');
  assert.equal(params.get('code'), 'abc123');
  assert.equal(params.get('forwardUrl'), 'http://localhost:3000/');
  assert.equal(params.get('context[device][product]'), 'Random Album');
});

test('fetchPin reports pending until the user claims it', async () => {
  let claimed = false;
  const restore = stubFetch(async (request) => {
    assert.ok(request.url.startsWith('https://plex.tv/api/v2/pins/42'));
    assert.ok(request.url.includes('code=abc123'));
    assert.equal(header(request, 'x-plex-client-identifier'), 'client-1');
    return { body: { authToken: claimed ? 'user-token' : null } };
  });
  try {
    assert.deepEqual(await fetchPin({ id: 42, code: 'abc123' }, 'client-1'), {
      ok: true,
      authToken: null,
    });
    claimed = true;
    assert.equal((await fetchPin({ id: 42, code: 'abc123' }, 'client-1')).authToken, 'user-token');
  } finally {
    restore();
  }
});

test('discoverServer walks connections local-first and skips a dead one', async () => {
  const tried = [];
  const restore = stubFetch(async (request) => {
    if (request.url.startsWith('https://plex.tv/api/v2/resources')) {
      return {
        body: [
          {
            provides: 'server',
            name: 'NAS',
            connections: [
              { uri: 'https://abc.plex.direct:32400', local: false, relay: false },
              { uri: 'https://relay.plex.tv:32400', local: false, relay: true },
              { uri: 'http://10.0.0.5:32400', local: true, relay: false },
            ],
          },
        ],
      };
    }
    const base = new URL(request.url).origin;
    tried.push(base);
    if (base === 'http://10.0.0.5:32400') return { status: 500, body: {} };
    return {
      body: {
        MediaContainer: {
          Directory: [
            { key: '1', type: 'artist', title: 'Music' },
            { key: '2', type: 'movie', title: 'Films' },
          ],
        },
      },
    };
  });
  try {
    const found = await discoverServer('user-token', { clientId: 'client-1' });
    assert.equal(found.base, 'https://abc.plex.direct:32400');
    assert.deepEqual(found.sections, [{ key: '1', title: 'Music' }]);
    assert.deepEqual(tried, ['http://10.0.0.5:32400', 'https://abc.plex.direct:32400']);
  } finally {
    restore();
  }
});

test('discoverServer surfaces a real failure instead of an empty result', async () => {
  const restore = stubFetch(async (request) => {
    if (request.url.startsWith('https://plex.tv/api/v2/resources')) {
      return { body: [{ provides: 'server', name: 'NAS', connections: [{ uri: 'http://10.0.0.5:32400' }] }] };
    }
    return { status: 500, body: {} };
  });
  try {
    await assert.rejects(discoverServer('user-token', { clientId: 'client-1' }), /Could not reach any of your Plex servers/);
  } finally {
    restore();
  }
});

test('every plex.tv request carries the client identifier', async () => {
  const seen = [];
  const restore = stubFetch(async (request) => {
    seen.push(header(request, 'x-plex-client-identifier'));
    return { body: [] };
  });
  try {
    await listServers('user-token', { clientId: 'client-1' });
    assert.deepEqual(seen, ['client-1'], 'resources request must be identified');
    // Forgetting the identifier is a loud local error, not plex.tv's 400.
    await assert.rejects(listServers('user-token'), /no client identifier/);
  } finally {
    restore();
  }
});

test('getRandomAlbum asks the server for one album in random order', async () => {
  const restore = stubFetch(async (request) => {
    const url = new URL(request.url);
    assert.equal(url.origin + url.pathname, 'http://plex.test/library/sections/1/all');
    assert.equal(url.searchParams.get('type'), '9');
    assert.equal(url.searchParams.get('sort'), 'random');
    assert.equal(url.searchParams.get('X-Plex-Container-Size'), '1');
    assert.equal(header(request, 'x-plex-token'), 'user-token');
    assert.equal(header(request, 'accept'), 'application/json');
    return {
      body: {
        MediaContainer: {
          Metadata: [
            {
              ratingKey: '9001',
              title: 'Dummy',
              parentTitle: 'Jimi Hendrix',
              year: 1967,
              thumb: '/library/metadata/9001/thumb/1700000000',
            },
          ],
        },
      },
    };
  });
  try {
    assert.deepEqual(await getRandomAlbum('http://plex.test', 'user-token', '1'), {
      ratingKey: '9001',
      title: 'Dummy',
      artist: 'Jimi Hendrix',
      year: 1967,
      thumb: '/library/metadata/9001/thumb/1700000000',
    });
  } finally {
    restore();
  }
});

test('getRandomAlbum returns null for an empty library', async () => {
  const restore = stubFetch(async () => ({ body: { MediaContainer: { size: 0 } } }));
  try {
    assert.equal(await getRandomAlbum('http://plex.test', 'user-token', '1'), null);
  } finally {
    restore();
  }
});
