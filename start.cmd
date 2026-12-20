@echo off
setlocal DisableDelayedExpansion
set "DIR=%~dp0"
set "DIR=%DIR:~0,-1%"
set "IMAGE=playlist2mp3-setup:local"
cd /d "%DIR%" || goto fail_cd

where docker >nul 2>&1 || goto no_docker
docker info >nul 2>&1 || goto no_engine

docker build -t %IMAGE% . || goto fail_build

set "TTY="
for /f %%i in ('%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "[Console]::IsInputRedirected" 2^>nul') do if /i "%%i"=="False" set "TTY=-it"
docker run --rm %TTY% -v "%DIR%:/project" %IMAGE% prepare || goto fail_prepare

docker compose build || goto fail_compose
docker compose up -d || (ping -n 4 127.0.0.1 >nul & docker compose up -d) || goto fail_compose

echo.
echo Playlist2MP3 en marcha.
for /f "tokens=2 delims=:" %%p in ('docker compose port playlist2mp3 8006 2^>nul') do echo Configuracion: http://127.0.0.1:%%p
set "RC=0"
goto end

:fail_cd
echo ERROR: no se pudo entrar en la carpeta del programa.
goto fail
:no_docker
echo ERROR: Docker no esta instalado. Instala Docker Desktop (https://www.docker.com/products/docker-desktop) y vuelve a ejecutar este archivo.
goto fail
:no_engine
echo ERROR: Docker esta instalado pero no responde. Abre Docker Desktop, espera a que arranque y vuelve a ejecutar este archivo.
goto fail
:fail_build
echo ERROR: no se pudo construir la imagen.
goto fail
:fail_prepare
echo ERROR: la preparacion ha fallado. Lee el mensaje de arriba.
goto fail
:fail_compose
echo ERROR: no se pudo arrancar el servicio. Si arriba dice que el puerto esta ocupado, cambia "port" en config\config.json, dentro de "web", y vuelve a ejecutar este archivo.
:fail
set "RC=1"
:end
if not defined P2M_NOPAUSE pause
exit /b %RC%
