# Playlist2MP3

[![CI](https://github.com/propstgonz/Playlist2MP3/actions/workflows/ci.yml/badge.svg)](https://github.com/propstgonz/Playlist2MP3/actions/workflows/ci.yml)

A small background program that keeps folders on your computer full of MP3s from your Spotify playlists. You give it playlist links in a web page, and it takes care of everything else: it notices within seconds when you change a playlist on Spotify, downloads the songs that are missing, and (if you want) deletes the ones you removed from the playlist, so each folder is an exact copy.

It works hard to download **the same version you hear on Spotify**: it looks on YouTube Music first, checks the duration, artist and title, and refuses live versions, covers, remixes, karaoke, sped-up edits and similar unless the Spotify track itself is one of those.

Public playlists need no Spotify account, no paid subscription and no technical knowledge. Private playlists need you to connect your account once (see [Private playlists](#private-playlists-optional-spotify-account)).

## What you need first

- **A Windows, Mac, or Linux computer** (or a home server).
- **Docker Desktop.** The only program you need to install. It runs this project in a self-contained "box" (a *container*).
  1. Download it from [docker.com/products/docker-desktop](https://www.docker.com/products/docker-desktop/).
  2. Run the installer with the default options.
  3. Open Docker Desktop and wait until it says it's running (a whale icon appears near your clock).

Everything else (the downloader, the audio converter) is already bundled inside the project.

## Start from zero

1. **Get the project.** On the project's GitHub page, either click the green **Code** button, then **Download ZIP**, then right-click the ZIP and choose **Extract All...**, or run `git clone https://github.com/propstgonz/Playlist2MP3.git`. You end up with a folder named `Playlist2MP3`.
2. **Run the start file** inside that folder:
   - **Windows:** double click `start.cmd`, or in PowerShell opened in the folder run `.\start.cmd`.
   - **Linux and Mac:** in a terminal opened in the folder run `./start.sh`.
3. **Say where the music goes.** The first time it asks for a folder. Type the full path, for example `C:/Users/Ana/Music/Playlist` (Windows), `/Users/ana/Music/Playlist` (Mac) or `/home/ana/Music/Playlist` (Linux). Docker creates it if it doesn't exist. Network folders (`\\server\share`) and `/` are refused. If you use Linux and the folder belongs to root, the container writes as uid 1000: run `sudo chown 1000:1000 /path/to/music`.
4. **Open [http://127.0.0.1:8006](http://127.0.0.1:8006)** (the script prints the address at the end). Use `127.0.0.1`: Spotify's login does not accept `localhost`.
5. In the page, go to **Playlists** and paste your playlist links.

The first start takes a few minutes while the image is built; later starts take seconds. Start files can be run as many times as you like: they only rebuild what changed. They print their messages in Spanish.

The first download takes a while: about 4 minutes for 20 songs with the default settings. To see what it's doing, use the **Actividad** screen or:

```bash
docker compose logs -f
```

When the log says `Next full check in ... min, watching for playlist changes every 30 s`, everything is in place. Add a song to the playlist on Spotify and within about 30 seconds the log says `The playlist changed on Spotify, synchronizing it now`.

In your music folder you get one subfolder per playlist, with the MP3s, the playlist cover and a `.m3u` file that opens the playlist in Spotify's order in any music player.

## The web page

It is in Spanish. Screens, in the menu at the top:

| Screen | What it is for |
|---|---|
| **Primeros pasos** | Checklist: choose the music folder, add playlists, optionally connect your Spotify account. |
| **Actividad** | What is happening now, last and next full check, state of each playlist, songs that failed (with the stage and the reason), latest events. **Sincronizar ahora** forces a check without waiting. |
| **Playlists** | Add a playlist by pasting its link (**Añadir playlist**): the page shows its name and song count before adding. Folder name and what to do with changes (`Copia exacta` = mirror, `Solo añadir` = incremental) are chosen here. With a connected account, **Elegir de mi cuenta** lists your own playlists. Each playlist can be paused (**Pausar** / **Reanudar**), edited (**Editar**) or removed (**Quitar**). |
| **Cuenta** | Connect, renew or disconnect your Spotify account for private playlists. |
| **Ajustes** | Every option of `config.json`, with its default and limits. Only what you change is saved (**Guardar cambios**, or **Descartar cambios**). |
| **Cerrar sesión** | Only appears when [network access](#access-from-the-local-network) is on. Ends your session on this page. |

Banners at the top tell you about problems: no music folder, an error in `config.json` (the previous settings keep working), dry-run mode on, held deletions, or settings waiting for a new start.

### What applies at once and what needs a new start

Everything you save in the page is written to `config/config.json` and applied immediately: you don't wait for the next full check and you don't restart anything. A sync that is already running finishes first, so nothing is cut halfway; a playlist you pause stops before its next song. If you edit `config.json` by hand instead, it is read again when you press **Sincronizar ahora**, at the start of every full check (every `syncInterval`) or when the program restarts.

Only these settings need you to run `start.cmd` or `./start.sh` again, because they change how the container is created. The page tells you when one is pending, and meanwhile keeps using the old value:

- **Music folder** (`musicDir`). The songs you already have are not moved: move the folders yourself first, or everything is downloaded again into the new one.
- **Port** of the page (`web.port`)
- **Access from the network** (`web.lan`)
- **Turning the page off or on** (`web.enabled`). If you turn it off, the only way back is to set `"web": { "enabled": true }` in `config/config.json` by hand and run the start file again.

### What is safe to click

- **Removing a playlist** only stops syncing it. The MP3s already in its folder are never deleted.
- **Renaming** a playlist's folder creates a new folder and downloads every song again. The old folder is left alone.
- Any change that would **delete files** (for example switching a playlist to mirror, pointing its folder at another playlist, or turning off the dry run) shows the list of files first ("Se borrarán archivos") and only goes ahead if you confirm with **Guardar y borrar**.
- **Modo de prueba** (`dryRun`) is a good first run: nothing is downloaded, renamed or deleted, and the log only says what would happen. Turn it off with the banner button **Desactivar modo de prueba**.

## Private playlists (optional Spotify account)

Public playlists work without any account. For private or collaborative playlists you connect your own Spotify account, once.

**What it needs**

- A Spotify **Premium** account for the person who creates the small Spotify "app" (the app owner). Spotify limits an app in this mode to **5 users**; each user who logs in must be added in the app's User Management.
- The app must use the **Web API** and have exactly this Redirect URI, with the port you chose: `http://127.0.0.1:8006/callback`. Spotify does not accept `localhost` here, so always write `127.0.0.1`. If you changed `web.port`, use that port in the address.

**Steps** (the **Cuenta** screen shows them with your exact address and a copy button)

1. Open [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) and log in.
2. Press **Create app**. Any name and description.
3. In **Redirect URI** paste `http://127.0.0.1:8006/callback` and press **Add**.
4. In "Which API/SDKs are you planning to use" tick **Web API**, accept the terms and press **Save**.
5. Open the app's **Settings** and copy the **Client ID** (32 letters and numbers).
6. Paste it in the **Cuenta** screen, press **Guardar y continuar con Spotify**, and accept on Spotify's page. Your Spotify password is only typed on Spotify's own page.

**How long it lasts.** The login lasts **180 days**. The page warns you before it expires and then shows **Renovar permiso**; press it and log in again.

**If it fails or expires.** Nothing is deleted. The private playlists stop updating, deletions are held, and songs are only added until you connect again. Public playlists keep working.

**Logging out.** **Cerrar sesión de Spotify** in **Cuenta** pauses the private playlists. Public ones go back to being read without the account, and a song that is still in the playlist but only your account could play is kept. You can connect again whenever you want.

**Opening the page from another computer.** After you accept on Spotify, the browser goes to `http://127.0.0.1:.../callback`, which only exists on the machine running Playlist2MP3. If that page does not load, copy the full address from your browser's address bar (it starts with `http://127.0.0.1` and contains `/callback`) and paste it in the **Cuenta** screen box "Dirección de la página", then press **Enviar dirección**.

**What it reads.** Public playlists, and playlists made by Spotify itself (Daily Mix, Discover Weekly, and so on), are read without the account. Your own, followed and collaborative playlists are read with it. **"Liked Songs" is not supported** (it is not a playlist with a link). If you want it, put those songs into a normal playlist.

**Honest notice.** Spotify's developer terms do not allow apps that facilitate downloading its content. The audio here comes from YouTube, not from Spotify, but Spotify could still withdraw the app, and the app is tied to your own account. Use it at your own risk. If you only use public playlists, none of this applies: no account, no app.

## Access from the local network

By default the page only opens on the same computer (`127.0.0.1`). To open it from your phone or another computer, turn on **Permitir el acceso desde la red** (`web.lan`) in **Ajustes** and run `start.cmd` or `./start.sh` again. Then open `http://<IP of the computer>:8006`.

- The page asks for a **password**. The first time, create it with a one-time code that is printed in the logs: run `docker compose logs` and look for the line "The web has no password yet. Create it with this one-time code". The password needs 8 to 256 characters.
- The page uses plain **HTTP** (no encryption). Use it only on networks you trust, and never expose the port to the internet.
- **Forgot the password:** delete the `"web"` section of `config/secrets.json` (keep the `"spotify"` one if you have it) and run `docker compose restart`. A new one-time code is printed.

## Everyday use

- **Add or remove a playlist, change any option:** use the page. It applies at once.
- **Stop it:** `docker compose down`. **Start it again:** `docker compose up -d`, or run the start file again.
- **See what it's doing in detail:** set **Detalle del registro** to `Todo el detalle` (`"logLevel": "debug"`). For every song you'll see which YouTube results were considered, their score, and why each one was accepted or rejected.
- **Update to a new version:** get the new files (`git pull`, or download the ZIP again and keep your `config` folder), then run `start.cmd` or `./start.sh`.

## Updating from a version that used `.env`

Older versions kept the music folder in a `.env` file and had no web page. To update:

1. Get the new version (`git pull`, or download the ZIP and copy your `config` folder and `.env` into it).
2. Run `start.cmd` or `./start.sh`.

The start file reads the music folder from your `.env`, saves it as `musicDir` in `config/config.json`, and keeps a copy of the old file as `.env.bak` (`.env.bak.2` and so on if one exists). If `.env` had other lines, they stay in `.env`. Because the folder is the same, the songs already there are recognized and **not downloaded again**. If your `.env` used a variable such as `${HOME}`, the script asks you to write the full path in `musicDir` instead.

**Going back to the old version:** get the old version again (`git checkout <old version>`), delete `docker-compose.override.yml`, rename `.env.bak` to `.env`, and remove the `musicDir`, `web` and `spotify` keys, and any `enabled` inside `playlists`, from `config/config.json` (the old version rejects keys it doesn't know). Then run `docker compose up -d --build`.

## Reference

### `config/` files

| File | What it is |
|---|---|
| `config.json` | Your settings. Written by the page, or by hand. Copy it from `config.example.json` if you prefer. Unknown keys are rejected. Not uploaded to git. |
| `config.example.json` | A complete example with all the defaults. |
| `secrets.json` | Created by the program. Holds your Spotify login and the page password hash. **Never share it, attach it to an issue, or upload it**: whoever has it can read your private playlists. It is ignored by git. A damaged one is kept aside as `secrets.json.corrupt-*`. |

In the project folder, `docker-compose.override.yml` is **generated** by the start file from `config.json` (music folder, port, network access). Don't edit it: changes are lost. If you already have your own override file, the start file stops and asks you to rename it.

### All the options of `config.json`

Everything is optional. Values shown are the defaults, except `musicDir` and `playlists`.

```json
{
  "musicDir": "C:/Users/Ana/Music/Playlist",
  "web": { "enabled": true, "port": 8006, "lan": false },
  "spotify": { "clientId": "", "watchInterval": "2m" },
  "syncInterval": "24h",
  "watchInterval": "30s",
  "concurrency": 2,
  "logLevel": "info",
  "timezone": "Europe/Madrid",
  "dryRun": false,
  "defaults": { "mode": "mirror", "fileName": "{artists} - {title}" },
  "audio": { "quality": "best" },
  "matching": { "strict": true, "durationToleranceSec": 7, "youtubeFallback": true },
  "random": { "enabled": false, "name": "Aleatoria", "maxTracks": 50, "mode": "mirror" },
  "playlists": [
    { "name": "Rock", "url": "https://open.spotify.com/playlist/37i9dQZF1DWXRqgorJj26U", "mode": "incremental" }
  ]
}
```

| Option | Default | What it does |
|---|---|---|
| `musicDir` | none | Folder of your computer where the music goes. Full path, with `/`. Needs the start file again. |
| `web.enabled` | `true` | Turns the page on or off. Needs the start file again. |
| `web.port` | `8006` | Port of the page, 1 to 65535. Needs the start file again. |
| `web.lan` | `false` | `true`: reachable from your local network with a password. Needs the start file again. |
| `spotify.clientId` | empty | Client ID of your Spotify app (32 letters and numbers). Set it from the **Cuenta** screen. |
| `spotify.watchInterval` | `2m` | How often private playlists are checked for changes (`30s` to `20d`). |
| `watchInterval` | `30s` | How often it asks Spotify whether a public playlist changed (`10s` to `20d`, or `off`). One tiny request per playlist; only a changed playlist is synchronized, right away. |
| `syncInterval` | `24h` | How often it does a full check of everything, changed or not: `30m`, `6h`, `1d`... (`1m` to `20d`). |
| `concurrency` | `2` | How many songs are downloaded at the same time, across all playlists (1 to 16). |
| `logLevel` | `info` | `debug`, `info`, `warn` or `error`. |
| `timezone` | UTC | Time zone for the log timestamps, e.g. `Europe/Madrid`. |
| `dryRun` | `false` | `true`: only report what would happen, change nothing. |
| `defaults.mode` | `mirror` | `mirror`: exact copy, adds new songs **and deletes** the ones no longer in the playlist (or no longer playable on Spotify). `incremental`: only adds, never deletes. |
| `defaults.fileName` | `{artists} - {title}` | File name pattern. Placeholders: `{artists}`, `{artist}` (first one), `{title}`, `{album}`, `{year}`. Must contain `{title}`. Changing it renames existing files, it doesn't download them again. |
| `audio.quality` | `best` | `best` (VBR V0, the highest MP3 quality) or a fixed bitrate: `320k`, `256k`, `192k`, `160k`, `128k`, `96k`, `64k`. |
| `matching.strict` | `true` | `true`: if no faithful version is found, the song is skipped and the log explains why (it's retried on the next full check, or when the playlist changes). `false`: the closest result is downloaded anyway and flagged as doubtful. |
| `matching.durationToleranceSec` | `7` | Maximum difference in seconds from the Spotify duration (1 to 60). |
| `matching.youtubeFallback` | `true` | Also search regular YouTube when YouTube Music has no faithful match. |
| `random.enabled` | `false` | Every full check, pick a random public Spotify playlist and save it in its own folder. |
| `random.name` | `Aleatoria` | Folder name for the random playlist. |
| `random.maxTracks` | `50` | Maximum songs taken from each random playlist (1 to 1000). |
| `random.mode` | `defaults.mode` | `mirror` replaces the folder with each new random playlist; `incremental` keeps adding to it. |
| `playlists[].name` | required | Name of the folder where its MP3s go. Two playlists cannot share a folder name. |
| `playlists[].url` | required | `https://open.spotify.com/playlist/...` or `spotify:playlist:...`. |
| `playlists[].mode` | `defaults.mode` | Overrides `defaults.mode` for one playlist. |
| `playlists[].enabled` | `true` | `false` pauses the playlist (the **Pausar** button). |

Durations are written like `30s`, `5m`, `6h`, `1d`.

## Good to know

- **Your own files are safe.** In each playlist folder there's a hidden index file (`.playlist2mp3.json`) listing the MP3s the program manages: the ones it downloaded, plus the ones already there whose name matched a song in the playlist. Only those can ever be renamed, retagged or deleted; any other MP3, or any non-MP3 file, is never touched. Don't delete the index file unless you want the program to forget which files it owns.
- **Existing folders:** the first time it runs on a folder that already has MP3s, those whose name matches a song in the playlist are adopted into the index instead of being downloaded again. From then on they are treated like the rest: in `mirror` mode they are deleted if the song leaves the playlist.
- **Each playlist is one album in your music player.** Every MP3 is tagged with the playlist name as album, "Various Artists" as album artist and its Spotify position as track number, which is updated when you reorder the playlist (only the moved songs are retagged, nothing is downloaded again). The song's real Spotify album is kept in a `SPOTIFY_ALBUM` tag. MP3s already in the folder are retagged once.
- **Playlist cover.** The Spotify playlist image is saved next to the m3u as `<playlist name>.jpg`. Jellyfin uses that file as the album image even when the folder holds a `Folder.jpg` made by Windows. It is updated when you change the cover on Spotify. A `<playlist name>.jpg` you put there yourself is never replaced.
- **Jellyfin.** After upgrading, run *Scan Media Library* once; if an album still shows an old name, artist or image, use *Refresh metadata* with *Replace all metadata* and *Replace existing images* on it. MP3s that are not in the folder index (ones you added yourself) keep their own tags.
- **Always the latest version.** Songs you add, remove or reorder on Spotify, and a new cover, reach the folder within `watchInterval` plus the download time. If a sync is already running, the change is picked up as soon as it ends. If Spotify can't be reached it tries again less and less often, at least once an hour.
- **Nothing is deleted when in doubt.** If Spotify's full list is unavailable (the fallback source stops at 100 songs and can be out of date), comes back empty, or your Spotify login is failing, no files are removed that cycle.
- **Restart-safe.** A song only counts as done once the finished MP3 is in place. If the container stops halfway, the next run picks up exactly where it left off.
- Songs that Spotify marks as unavailable (removed from its catalog or local files) can't be downloaded; the log says how many there are.
- This relies on how Spotify's and YouTube's public pages work today. If they change, it may stop working until the project is updated. The YouTube downloader (yt-dlp) updates itself once a day, so YouTube changes are usually picked up without doing anything.

## Security and limits

- The program inside the container listens on port 8006, and only if the page is enabled. The start file publishes it on your computer as `127.0.0.1:<port>` (this computer only), or `0.0.0.0:<port>` if `web.lan` is on (your whole network). Nothing else is exposed.
- Without network access there is no password: anyone who can use your computer can open the page. With it, there is a password, a limit on wrong attempts, and sessions of 30 days. Traffic is plain HTTP.
- The page only accepts requests addressed to `127.0.0.1` (or to a private-network address with `web.lan`) and from its own pages.
- The program only writes in your music folder, in `config/` and in its own temporary folder. It never touches files that are not in its index.
- There is no telemetry and nothing is sent anywhere except to Spotify and YouTube to read playlists and download songs. `config/secrets.json` stays on your computer.

## Troubleshooting

| What you see | What to do |
|---|---|
| The start file says Docker is not installed or does not respond | Install Docker Desktop, open it, wait until it says it is running, and run the start file again. |
| The page does not open | Check that the container runs: `docker compose ps`. Use `http://127.0.0.1:8006` (not `localhost`, not another address), with the port you set. If you turned the page off (`web.enabled`), set it back to `true` in `config/config.json` and run the start file. If the page is on but you changed `web.port` or `web.lan`, run the start file again. |
| The banner says the music folder is not found, or the log says it is not connected | Run `start.cmd` or `./start.sh` and choose the folder. Don't start it with `docker compose up` alone: the folder is connected by the file the start file generates. |
| The port is already in use | Another program uses it. Change **Puerto** in **Ajustes** (or `web.port`), run the start file again, and use the new port also in your Spotify app's Redirect URI. |
| After accepting on Spotify, the login page does not load | Normal when you use another computer. Copy the whole address from the browser and paste it in the box "Dirección de la página" in **Cuenta** (see above). |
| Spotify says the user cannot use the app, or login fails | The app owner needs Premium, the user must be added in the app's User Management (max 5), the Redirect URI must be exactly `http://127.0.0.1:<port>/callback`, and the Client ID must be the right one. |
| A private playlist cannot be read | Connect your account in **Cuenta** (it may have expired: **Renovar permiso**). A playlist must be yours, followed by you, or collaborative; "Liked Songs" cannot be used. |
| `config.json` is invalid | A banner shows the error and the previous settings keep working. Fix the comma, quote or option it names (use `/` instead of `\` in paths) and save; or delete `config.json` and start again from `config.example.json`. |
| I do not see the one-time code of the network password | `docker compose logs` and look for "one-time code". It is printed each time the program starts while there is no password. |
| I forgot the network password | See [Access from the local network](#access-from-the-local-network). |

## For developers

```bash
npm install
npm run typecheck
npm test                 # fully offline: no network calls, no real downloads
npm run dev              # needs yt-dlp, ffmpeg and node on PATH; see env vars below
npm run check:match -- "Queen - Bohemian Rhapsody 5:54"
npm run check:match -- https://open.spotify.com/playlist/<id> 20
```

`check:match` searches for real (no download) and prints every candidate with its score and rejection reasons, so you can verify which version would be picked for a song or for the first N songs of a playlist.

Paths inside the container are fixed; for local runs they can be overridden with `CONFIG_FILE` (default `/config/config.json`), `MUSIC_DIR` (default `/music`), `TEMP_DIR` (default `/tmp/playlist2mp3`), `WEB_DIR` (default `web`), `WEB_HOST` (default `127.0.0.1`; the image sets `0.0.0.0`) and `WEB_PORT` (default `8006`).

How a cycle works:

1. Read and validate `config/config.json` (keep the previous config if the new one is invalid).
2. For every playlist, in parallel: fetch the full track list from Spotify, load the folder index, build a plan (download / rename / keep / remove), apply it, download the missing songs through a global concurrency limit, and write the `.m3u`.
3. Log a summary and wait `syncInterval`. Meanwhile, every `watchInterval`, compare each playlist's Spotify revision with the one last synchronized and run step 2 for the ones that differ.

Project layout:

- `src/index.ts` — startup, web server, shutdown. `src/service.ts` — the main loop and config reload.
- `src/config/` — `config.json` validation, defaults and the config store.
- `src/setup/` — what `start.cmd` and `start.sh` run (`prepare`): asks for the folder, migrates `.env`, generates `docker-compose.override.yml`.
- `src/web/`, `web/` — the settings page: HTTP server, API, password and the static front end.
- `src/account/` — Spotify account login (Web API) and `secrets.json`.
- `src/status/` — live status shown in the page.
- `src/playlist/` — Spotify access: anonymous client (full playlist pages, embed fallback, random playlist search, query hash discovery) and the combined public/account source.
- `src/resolver/` — YouTube Music / YouTube search via `yt-dlp` and the matching rules (`match.ts`).
- `src/downloader/` — `yt-dlp` audio download to MP3 and the per-song pipeline.
- `src/audio/` — ID3 tags and cover art.
- `src/filesystem/` — safe names, folder index, atomic file operations.
- `src/sync/` — the plan (pure logic), per-playlist execution, the cycle and the watcher.
- `src/types/`, `src/utils/` — shared types, logger, retry, concurrency, durations.
- `tests/` — unit and integration tests.

## Disclaimer

For personal, offline backups of playlists you already have legitimate access to. Not affiliated with, endorsed by, or supported by Spotify or YouTube. You're responsible for complying with their Terms of Service and with the copyright law in your jurisdiction.
