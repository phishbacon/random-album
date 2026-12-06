import assert from 'node:assert/strict';
import test from 'node:test';
import { counter, header, stubFetch } from './helpers.mjs';
import { createSpotifyLookup, matchScore, normalize, parseAppleSearchPage, resolveApple } from '../src/links.mjs';

test('normalize strips accents, punctuation and case', () => {
  assert.equal(normalize('  Beyoncé’s  RENAISSANCE! '), 'beyonce s renaissance');
  assert.equal(normalize('AC/DC'), 'ac dc');
});

test('matchScore only accepts the same album', () => {
  const query = { title: 'Kind of Blue', artist: 'Miles Davis' };
  assert.ok(matchScore(query, { title: 'Kind of Blue', artist: 'Miles Davis' }) > 0);
  assert.ok(matchScore(query, { title: 'Kind of Blue (Remastered)', artist: 'Miles Davis' }) > 0);
  assert.equal(matchScore(query, { title: 'Bitches Brew', artist: 'Miles Davis' }), null);
  assert.equal(matchScore(query, { title: 'Kind of Blue', artist: 'Sonny Rollins' }), null);
});

test('resolveApple picks the real album out of noisy results', async () => {
  const restore = stubFetch(async (request) => {
    assert.ok(request.url.startsWith('https://itunes.apple.com/search?'));
    const params = new URLSearchParams(request.url.split('?')[1]);
    assert.equal(params.get('entity'), 'album');
    assert.ok(params.get('term').includes('Dummy'));
    return {
      body: {
        results: [
          { collectionName: 'Completely Different', artistName: 'Someone Else', collectionViewUrl: 'https://music.apple.com/x/1' },
          { collectionName: 'Dummy (Deluxe Edition)', artistName: 'Jimi Hendrix', collectionViewUrl: 'https://music.apple.com/x/2' },
        ],
      },
    };
  });
  try {
    const link = await resolveApple({ title: 'Dummy', artist: 'Jimi Hendrix' });
    assert.deepEqual(link, { url: 'https://music.apple.com/x/2', name: 'Dummy (Deluxe Edition)' });
  } finally {
    restore();
  }
});

test('resolveApple returns null when the album is not there', async () => {
  const restore = stubFetch(async (request) => {
    if (request.url.startsWith('https://itunes.apple.com/')) {
      return { body: { results: [{ collectionName: 'Other Album', artistName: 'Other Artist', collectionViewUrl: 'https://music.apple.com/x/3' }] } };
    }
    return new Response(applePage([]), { status: 200, headers: { 'content-type': 'text/html' } });
  });
  try {
    assert.equal(await resolveApple({ title: 'Dummy', artist: 'Jimi Hendrix' }), null);
  } finally {
    restore();
  }
});

/** A search page as music.apple.com really ships it: JSON in a script tag. */
function applePage(albums) {
  const payload = {
    data: [
      {
        data: {
          sections: [
            {
              id: 'top-search-section - top',
              itemKind: 'albums',
              items: albums.map((album) => ({
                itemKind: 'albums',
                title: album.title,
                subtitle: `Album\u202f·\u202f${album.artist}`,
                contentDescriptor: { kind: 'album', url: album.url },
              })),
            },
            {
              id: 'square-section - album',
              items: albums.map((album) => ({
                itemKind: 'albums',
                titleLinks: [{ title: album.title }],
                subtitleLinks: [{ title: album.artist }],
                contentDescriptor: { kind: 'album', url: album.url },
              })),
            },
            {
              id: 'bubble-section - artist',
              items: [{ itemKind: 'artist', title: 'Jimi Hendrix', contentDescriptor: { kind: 'artist', url: 'https://music.apple.com/us/artist/jimi-hendrix/1' } }],
            },
          ],
        },
      },
    ],
  };
  return `<!doctype html><html><body><script type="application/json" id="serialized-server-data">${JSON.stringify(payload)}</script></body></html>`;
}

test('parseAppleSearchPage reads albums, artists and nothing else', () => {
  const candidates = parseAppleSearchPage(
    applePage([
      { title: 'Dummy', artist: 'Jimi Hendrix', url: 'https://music.apple.com/us/album/dummy/1' },
    ]),
  );
  assert.equal(candidates.length, 2, 'both album sections yield a candidate');
  assert.deepEqual(candidates[0], {
    url: 'https://music.apple.com/us/album/dummy/1',
    title: 'Dummy',
    name: 'Dummy',
    artist: 'Jimi Hendrix',
  });

  assert.deepEqual(parseAppleSearchPage('<html>no payload</html>'), []);
  assert.deepEqual(parseAppleSearchPage('<script id="serialized-server-data">{not json</script>'), []);
});

test('resolveApple falls back to Apple Music when iTunes has no match', async () => {
  const requested = [];
  const restore = stubFetch(async (request) => {
    requested.push(request.url);
    if (request.url.startsWith('https://itunes.apple.com/')) {
      assert.equal(request.headers.accept, 'application/json');
      return { body: { results: [] } };
    }
    assert.ok(request.url.startsWith('https://music.apple.com/us/search?'));
    return new Response(applePage([
      { title: 'Adrenaline', artist: 'Deftones', url: 'https://music.apple.com/us/album/adrenaline/1099840917' },
      { title: 'Adrenaline', artist: 'Someone Else', url: 'https://music.apple.com/us/album/adrenaline/999' },
    ]), { status: 200, headers: { 'content-type': 'text/html' } });
  });
  try {
    const link = await resolveApple({ title: 'Adrenaline', artist: 'Deftones' });
    assert.deepEqual(link, {
      url: 'https://music.apple.com/us/album/adrenaline/1099840917',
      name: 'Adrenaline',
    });
    assert.equal(requested.length, 2, 'itunes first, apple music second');
  } finally {
    restore();
  }
});

test('resolveApple prefers iTunes and skips the page when it matches', async () => {
  const requested = [];
  const restore = stubFetch(async (request) => {
    requested.push(request.url);
    return {
      body: {
        results: [
          { collectionName: 'Dummy', artistName: 'Jimi Hendrix', collectionViewUrl: 'https://music.apple.com/us/album/dummy/111' },
        ],
      },
    };
  });
  try {
    const link = await resolveApple({ title: 'Dummy', artist: 'Jimi Hendrix' });
    assert.equal(link.url, 'https://music.apple.com/us/album/dummy/111');
    assert.equal(requested.length, 1, 'one request is enough when iTunes matches');
  } finally {
    restore();
  }
});

test('Spotify lookup is disabled without credentials and never calls out', async () => {
  const restore = stubFetch(async () => {
    throw new Error('network should not be used');
  });
  try {
    const lookup = createSpotifyLookup({});
    assert.equal(await lookup({ title: 'Dummy', artist: 'Jimi Hendrix' }), null);
  } finally {
    restore();
  }
});

test('Spotify lookup reuses its token and picks the right album', async () => {
  const tokenCall = counter(async (request) => {
    assert.equal(header(request, 'authorization'), `Basic ${Buffer.from('id:secret').toString('base64')}`);
    return { body: { access_token: 'spot-token', expires_in: 3600 } };
  });
  const searchCall = counter(async (request) => {
    assert.ok(request.url.startsWith('https://api.spotify.com/v1/search?'));
    assert.equal(header(request, 'authorization'), 'Bearer spot-token');
    const params = new URLSearchParams(request.url.split('?')[1]);
    assert.equal(params.get('type'), 'album');
    return {
      body: {
        albums: {
          items: [
            { name: 'Wrong Album', artists: [{ name: 'Jimi Hendrix' }], external_urls: { spotify: 'https://open.spotify.com/wrong' } },
            { name: 'Dummy', artists: [{ name: 'Jimi Hendrix' }], external_urls: { spotify: 'https://open.spotify.com/right' } },
          ],
        },
      },
    };
  });
  const restore = stubFetch(async (request) => {
    if (request.url.includes('accounts.spotify.com/api/token')) return tokenCall(request);
    return searchCall(request);
  });
  try {
    const lookup = createSpotifyLookup({ clientId: 'id', clientSecret: 'secret' });
    assert.equal((await lookup({ title: 'Dummy', artist: 'Jimi Hendrix' })).url, 'https://open.spotify.com/right');
    assert.equal((await lookup({ title: 'Dummy', artist: 'Jimi Hendrix' })).url, 'https://open.spotify.com/right');
    assert.equal(tokenCall.calls.length, 1, 'token should be cached');
    assert.equal(searchCall.calls.length, 2);
  } finally {
    restore();
  }
});

test('Spotify lookup returns null when nothing matches', async () => {
  const restore = stubFetch(async (request) => {
    if (request.url.includes('accounts.spotify.com/api/token')) {
      return { body: { access_token: 'spot-token', expires_in: 3600 } };
    }
    return { body: { albums: { items: [] } } };
  });
  try {
    const lookup = createSpotifyLookup({ clientId: 'id', clientSecret: 'secret' });
    assert.equal(await lookup({ title: 'Dummy', artist: 'Jimi Hendrix' }), null);
  } finally {
    restore();
  }
});
