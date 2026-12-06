# Random Album

Pulls one random album out of your Plex library and gives you links to it on
Apple Music and Spotify when it's there.

## How it works

- **Random album** — asks the Plex Media Server for one album with
  `sort=random`, the same server-side shuffle its own clients use, so it picks
  across your whole library without downloading it.
- **Sign in with Plex** — the official plex.tv PIN flow: the app creates a PIN,
  you approve it at `app.plex.tv`, and it stores the access token. No password
  or token is ever typed into this app. (`PLEX_TOKEN` skips the flow if you'd
  rather supply a token.)
- **Apple Music** — the keyless iTunes Search API first (documented, fast);
  when it has no match — common for stream-only albums the iTunes store
  doesn't sell — it falls back to Apple Music's own web search, the same
  catalog you see in the browser. A link appears only on a real match.
- **Spotify** — the search API behind your own app's client credentials, so
  that link is exact too. Without credentials the Spotify button is hidden.
- **Album art** — proxied through the app, so the Plex token never reaches
  your browser.
- **Pick a library** — when you have several music libraries, a picker above
  the album limits draws to one of them and the choice is remembered;
  "All music libraries" draws evenly across them.

## Run it

```sh
pnpm start
```

Open <http://localhost:3000> (or the machine's LAN address, e.g.
`http://10.0.0.14:3000` — set `HOST=0.0.0.0` in `.env` to listen beyond
loopback), click **Sign in with Plex**, approve the sign-in in the window that
opens, and **Another random album** draws again.

`pnpm start` runs `node --env-file-if-exists=.env src/server.mjs`, so a `.env`
(see `.env.example`) is picked up if present. With no configuration the app
discovers your servers through plex.tv on first sign-in.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Set `0.0.0.0` to reach it from other machines |
| `PORT` | `3000` | HTTP port |
| `DATA_DIR` | `./data` | Where the Plex client id and token are written |
| `PLEX_TOKEN` | – | Skip the sign-in flow with an existing `X-Plex-Token` |
| `PLEX_URL` | – | Skip server discovery, e.g. `http://192.168.1.10:32400` |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | – | Enables the Spotify link ([dashboard](https://developer.spotify.com/dashboard)) |

Which library draws come from is chosen in the UI (stored in `DATA_DIR` as
`libraryKey`).

## Behind a reverse proxy

The app assumes nothing about its own origin: every link it returns is
relative, and the one absolute URL it builds — plex.tv's post sign-in return
— honours `X-Forwarded-Proto` and `X-Forwarded-Host`, so TLS termination in
front of it just works. Nothing depends on the client IP, so
`X-Forwarded-For` is irrelevant.

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host              $host;
    proxy_set_header X-Forwarded-Proto  $scheme;
    proxy_set_header X-Forwarded-Host   $host;
}
```

Give the upstream a timeout headroom above 30 seconds: a draw can take ~20s
when both storefront lookups are slow (each is capped at 8s).

## Docker

```sh
docker build -t random-album .
docker run -p 3000:3000 -v random-album-data:/data random-album
```

The named volume keeps your Plex sign-in across container recreation. The
container listens on `0.0.0.0:3000` and runs as a non-root user.

## Tests

```sh
pnpm test     # or: node --test
```

Protocol tests cover the plex.tv PIN flow, server discovery, the
`sort=random` query, the storefront matching rules, and the HTTP contract
end-to-end against a fake Plex server — no network or credentials required.

## Continuous integration

`.github/workflows/container.yml` runs the tests, then builds the container
and pushes it to `ghcr.io/<owner>/random-album` on every push to the default
branch and on version tags. Pull requests build without pushing.
