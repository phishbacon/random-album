# Zero runtime dependencies: node_modules is never installed, so the image
# is just the runtime plus two directories.
FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data

COPY package.json ./
COPY src ./src
COPY public ./public

# Build-context permissions are not ours to control (umask, CI checkout), so
# make the app readable regardless. Plex sign-in state (client id, access
# token) lives in /data; mount a volume to keep it across container recreation.
RUN chmod -R a+rX /app && mkdir -p /data && chown -R node:node /data

USER node

EXPOSE 3000

CMD ["node", "src/server.mjs"]
