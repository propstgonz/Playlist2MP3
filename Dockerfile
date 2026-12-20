FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build


FROM node:22-alpine AS runtime

ARG YTDLP_VERSION=2026.08.19

RUN apk add --no-cache ffmpeg python3 py3-pip su-exec \
    && pip install --no-cache-dir --break-system-packages "yt-dlp[default]==${YTDLP_VERSION}" \
    && apk del py3-pip

WORKDIR /app
ENV NODE_ENV=production \
    HOME=/tmp/playlist2mp3/home \
    XDG_CACHE_HOME=/tmp/playlist2mp3/cache

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY docker-entrypoint.sh ./

RUN mkdir -p /tmp/playlist2mp3 /config /music && chown -R node:node /tmp/playlist2mp3 /music

ENTRYPOINT ["sh", "/app/docker-entrypoint.sh"]
