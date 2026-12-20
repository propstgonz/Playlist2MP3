#!/bin/sh
set -eu

if [ "${1:-}" = prepare ]; then
  exec node /app/dist/setup/prepare.js
fi

uid=$(stat -c %u /music)
gid=$(stat -c %g /music)
if [ "$uid" = 0 ]; then
  uid=1000
  gid=1000
  if [ -z "$(ls -A /music)" ]; then
    chown "$uid:$gid" /music 2>/dev/null || true
  fi
fi
if [ "$gid" = 0 ]; then
  gid=$uid
fi

mkdir -p "$HOME" "$XDG_CACHE_HOME" /config
for dir in /tmp/playlist2mp3 /opt/yt-dlp; do
  if [ -d "$dir" ] && [ "$(stat -c %u:%g "$dir")" != "$uid:$gid" ]; then
    chown -R "$uid:$gid" "$dir"
  fi
done
chown "$uid:$gid" "$HOME" "$XDG_CACHE_HOME"

config_gid=$(stat -c %g /config)
if [ "$config_gid" = 0 ]; then
  chown "$uid:$gid" /config 2>/dev/null || true
  if [ -f /config/config.json ]; then
    chown "$uid:$gid" /config/config.json 2>/dev/null || true
  fi
  config_gid=$gid
else
  if [ "$(stat -c %u /config)" != "$uid" ]; then
    chmod g+rwxs /config 2>/dev/null || true
  fi
  if [ -f /config/config.json ] && [ "$(stat -c %u /config/config.json)" != "$uid" ]; then
    chgrp "$config_gid" /config/config.json 2>/dev/null || true
    chmod g+rw /config/config.json 2>/dev/null || true
  fi
fi
if [ -f /config/secrets.json ]; then
  chown "$uid:$gid" /config/secrets.json 2>/dev/null || true
  chmod 600 /config/secrets.json 2>/dev/null || true
fi

exec setpriv --reuid="$uid" --regid="$gid" --groups="$gid,$config_gid" node /app/dist/index.js
