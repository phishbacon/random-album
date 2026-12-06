import path from 'node:path';
import { createApp } from './app.mjs';
import { createStore } from './store.mjs';

const env = process.env;
const dataDir = env.DATA_DIR ?? path.join(process.cwd(), 'data');
const store = createStore(path.join(dataDir, 'plex.json'));

const host = env.HOST ?? '127.0.0.1';
const port = Number(env.PORT ?? 3000);

const server = createApp({ env, store });
server.listen(port, host, () => {
  console.log(`Random Album listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
});
