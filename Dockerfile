# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim

WORKDIR /app

# microformats-parser is classified as a devDependency but is imported at
# runtime, so install the complete lockfile before switching to production.
COPY package.json package-lock.json ./
RUN npm ci && npm cache clean --force

COPY src ./src

ENV NODE_ENV=production

# Default container timezone. Override it at runtime with `-e TZ=Asia/Hong_Kong`
# or any other IANA timezone name installed in the image.
ENV TZ=UTC

# Default dataDir from luigi.config.json. Mount a host directory at /data, or
# change dataDir in the config and mount your directory at that container path.
RUN mkdir -p /data && chown node:node /data

# Mount the configuration here, or override LUIGI_CONFIG_PATH to point at any
# other path inside the container.
ENV LUIGI_CONFIG_PATH=/app/luigi.config.json

USER node

EXPOSE 8731

# exec keeps node as PID 1 so SIGTERM from `docker stop` reaches the service.
ENTRYPOINT ["sh", "-c", "exec node src/cli.ts serve --config \"$LUIGI_CONFIG_PATH\""]
