#!/bin/sh
cd "$(dirname "$0")" || exit 1
DIR=$(pwd -W 2>/dev/null || pwd)
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
IMAGE=playlist2mp3-setup:local

fail() {
  echo "ERROR: $1" >&2
  exit 1
}

command -v docker >/dev/null 2>&1 || fail "Docker no esta instalado. Instala Docker Desktop (https://www.docker.com/products/docker-desktop) y vuelve a ejecutar este archivo."
docker info >/dev/null 2>&1 || fail "Docker esta instalado pero no responde. Abre Docker Desktop, espera a que arranque y vuelve a ejecutar este archivo."

docker build -t "$IMAGE" . || fail "No se pudo construir la imagen."

TTY=
[ -t 0 ] && TTY=-i
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) ;;
  *) [ -t 0 ] && [ -t 1 ] && TTY=-it ;;
esac

docker run --rm $TTY -v "$DIR:/project" "$IMAGE" prepare || fail "La preparacion ha fallado. Lee el mensaje de arriba."

docker compose build || fail "No se pudo construir el servicio."
docker compose up -d || fail "No se pudo arrancar el servicio."

echo "Playlist2MP3 en marcha."
[ -f config/.web-url ] && { printf 'Configuracion: '; head -n 1 config/.web-url; }
exit 0
