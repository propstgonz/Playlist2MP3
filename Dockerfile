FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
RUN npm run build


FROM node:22-alpine AS runtime

RUN apk add --no-cache ffmpeg python3 setpriv \
    && python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir --disable-pip-version-check "yt-dlp[default]"

WORKDIR /app
ENV NODE_ENV=production \
    ASTRO_TELEMETRY_DISABLED=1 \
    WEB_HOST=0.0.0.0 \
    PATH=/opt/yt-dlp/bin:$PATH \
    HOME=/tmp/playlist2mp3/home \
    XDG_CACHE_HOME=/tmp/playlist2mp3/cache

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/web/dist ./web/dist
COPY docker-entrypoint.sh ./

RUN mkdir -p /tmp/playlist2mp3 /config /music && chown -R node:node /tmp/playlist2mp3 /music

EXPOSE 8006

ENTRYPOINT ["sh", "/app/docker-entrypoint.sh"]
