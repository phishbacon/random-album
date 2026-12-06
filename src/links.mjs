/**
 * Album lookups for the two storefronts.
 *
 * Apple: the keyless iTunes Search API first (documented, fast), then — when
 * it has no match, which happens for stream-only albums the iTunes store
 * doesn't sell — a fallback to Apple Music's own web search, which is the same
 * catalog the user is looking at. Spotify: the search API behind a
 * client-credentials token. Both return null when nothing plausibly matches,
 * so "if available" really means it.
 */

const REQUEST_TIMEOUT_MS = 8000;

/** Lowercase, strip accents and punctuation, collapse whitespace. */
export function normalize(value) {
  return (value ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** null when the candidate is not the same album, otherwise a higher score wins. */
export function matchScore(query, candidate) {
  const qTitle = normalize(query.title);
  const cTitle = normalize(candidate.title);
  if (!qTitle || !cTitle) return null;
  const titleScore = qTitle === cTitle ? 3 : cTitle.includes(qTitle) || qTitle.includes(cTitle) ? 2 : 0;
  if (titleScore === 0) return null;

  const qArtist = normalize(query.artist);
  const cArtist = normalize(candidate.artist);
  if (qArtist && cArtist) {
    const artistScore =
      qArtist === cArtist ? 3 : cArtist.includes(qArtist) || qArtist.includes(cArtist) ? 2 : 0;
    if (artistScore === 0) return null;
    return titleScore + artistScore;
  }
  return titleScore;
}

function pickBest(query, candidates) {
  let best = null;
  for (const candidate of candidates) {
    if (!candidate?.url) continue;
    const score = matchScore(query, candidate);
    if (score !== null && (!best || score > best.score)) {
      best = { score, ...candidate };
    }
  }
  return best ? { url: best.url, name: best.name ?? null } : null;
}

/** iTunes Search API: the iTunes *store* catalog, which is smaller than Apple Music's. */
async function searchItunes({ title, artist }, fetchFn) {
  const term = new URLSearchParams({ term: `${artist} ${title}`, entity: 'album', limit: '25' });
  const res = await fetchFn(`https://itunes.apple.com/search?${term}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => ({}));
  const results = (data.results ?? [])
    .filter((r) => r.collectionViewUrl)
    .map((r) => ({
      url: r.collectionViewUrl,
      title: r.collectionName,
      artist: r.artistName,
      name: r.collectionName,
    }));
  return pickBest({ title, artist }, results);
}

const STOREFRONT = 'us';
const ARTIST_SEPARATOR = /^album\s*·\s*/i;

/**
 * Pull album candidates out of music.apple.com's search page. The page ships
 * its results as JSON in a `serialized-server-data` script tag; each album
 * item carries its title, an artist subtitle, and the catalog URL.
 * Returns [] when the shape is unexpected — never a half-parsed candidate.
 */
export function parseAppleSearchPage(html) {
  const script = html.match(
    /<script[^>]*id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/,
  );
  if (!script) return [];
  let doc;
  try {
    doc = JSON.parse(script[1]);
  } catch {
    return [];
  }
  const sections = doc?.data?.[0]?.data?.sections ?? [];
  const candidates = [];
  for (const section of sections) {
    for (const item of section.items ?? []) {
      const descriptor = item.contentDescriptor ?? {};
      const isAlbum = item.itemKind === 'albums' || descriptor.kind === 'album';
      const url = descriptor.url ?? item.segue?.destination?.contentDescriptor?.url;
      const title = item.title ?? item.titleLinks?.[0]?.title;
      if (!isAlbum || !url || !title) continue;
      const subtitle = item.subtitle ?? item.subtitleLinks?.[0]?.title;
      const artist = subtitle ? subtitle.replace(ARTIST_SEPARATOR, '') || null : null;
      candidates.push({ url, title, name: title, artist });
    }
  }
  return candidates;
}

async function searchAppleMusic({ title, artist }, fetchFn) {
  const term = new URLSearchParams({ term: `${artist} ${title}` });
  const res = await fetchFn(`https://music.apple.com/${STOREFRONT}/search?${term}`, {
    headers: { Accept: 'text/html', 'Accept-Language': 'en' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const html = await res.text();
  return pickBest({ title, artist }, parseAppleSearchPage(html));
}

/** A storefront outage should cost the link, never the album. */
async function attempt(label, lookup) {
  try {
    return await lookup();
  } catch (error) {
    console.error(`${label} lookup failed:`, error?.message ?? error);
    return null;
  }
}

export async function resolveApple({ title, artist }, fetchFn = globalThis.fetch) {
  const query = { title, artist };
  const itunes = await attempt('iTunes', () => searchItunes(query, fetchFn));
  if (itunes) return itunes;
  return attempt('Apple Music', () => searchAppleMusic(query, fetchFn));
}

export function createSpotifyLookup({ clientId, clientSecret, fetchFn = globalThis.fetch } = {}) {
  if (!clientId || !clientSecret) return async () => null;

  let token = null; // { accessToken, expiresAt }
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

  async function accessToken() {
    if (token && token.expiresAt > Date.now()) return token.accessToken;
    const res = await fetchFn('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basic}`,
      },
      body: new URLSearchParams({ grant_type: 'client_credentials' }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json();
    token = {
      accessToken: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 - 60_000,
    };
    return token.accessToken;
  }

  return async function lookup({ title, artist }) {
    return attempt('Spotify', async () => {
      const accessTokenValue = await accessToken();
      if (!accessTokenValue) return null;
      const query = new URLSearchParams({ q: `${title} ${artist}`, type: 'album', limit: '10' });
      const res = await fetchFn(`https://api.spotify.com/v1/search?${query}`, {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessTokenValue}`,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const results = (data.albums?.items ?? []).map((item) => ({
        url: item.external_urls?.spotify,
        title: item.name,
        artist: (item.artists ?? []).map((a) => a.name).join(' '),
        name: item.name,
      }));
      return pickBest({ title, artist }, results);
    });
  };
}
