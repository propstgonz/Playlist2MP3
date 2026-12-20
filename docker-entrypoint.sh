#!/bin/sh
set -eu

uid=$(stat -c %u /music)
gid=$(stat -c %g /music)
if [ "$uid" = 0 ]; then
  uid=1000
  gid=1000
fi

mkdir -p "$HOME" "$XDG_CACHE_HOME"
for dir in /tmp/playlist2mp3 /opt/yt-dlp; do
  if [ -d "$dir" ] && [ "$(stat -c %u:%g "$dir")" != "$uid:$gid" ]; then
    chown -R "$uid:$gid" "$dir"
  fi
done
chown "$uid:$gid" "$HOME" "$XDG_CACHE_HOME"

exec su-exec "$uid:$gid" node /app/dist/index.js
