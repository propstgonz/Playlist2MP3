# Playlist2MP3

[![CI](https://github.com/propstgonz/Playlist2MP3/actions/workflows/ci.yml/badge.svg)](https://github.com/propstgonz/Playlist2MP3/actions/workflows/ci.yml)

A small background program that keeps folders on your computer full of MP3s from your Spotify playlists. You give it playlist links, and it takes care of everything else: it notices within seconds when you change a playlist on Spotify, downloads the songs that are missing, and (if you want) deletes the ones you removed from the playlist, so each folder is an exact copy.

It works hard to download **the same version you hear on Spotify**: it looks on YouTube Music first, checks the duration, artist and title, and refuses live versions, covers, remixes, karaoke, sped-up edits and similar unless the Spotify track itself is one of those.

You don't need a Spotify account, a paid subscription, or any technical knowledge — just follow the steps below.

## What you need first

- **A Windows, Mac, or Linux computer** (or a home server). These instructions use Windows; only how you open a terminal changes elsewhere.
- **Docker Desktop.** The only program you need to install. It runs this project in a self-contained "box" (a *container*).
  1. Download it from [docker.com/products/docker-desktop](https://www.docker.com/products/docker-desktop/).
  2. Run the installer with the default options.
  3. Open Docker Desktop and wait until it says it's running (a whale icon appears near your clock).

Everything else (the downloader, the audio converter) is already bundled inside the project.

## Step 1 — Get the project

On the project's GitHub page, either:

- click the green **Code** button → **Download ZIP**, then right-click the ZIP → **Extract All...**, or
- if you use Git: `git clone https://github.com/propstgonz/Playlist2MP3.git`

You'll end up with a folder named `Playlist2MP3`.

## Step 2 — Open a terminal inside that folder

1. Open the `Playlist2MP3` folder in File Explorer.
2. Click the address bar at the top, type `cmd` and press **Enter**. A black window opens, already in the right folder. Keep it open.

## Step 3 — Tell it where to save the music (`.env`)

1. Copy `.env.example` and rename the copy to `.env` (with the dot, nothing after it).
2. Open `.env` with **Notepad** and change `MUSIC_HOST_DIR` to the folder where you want your MP3s, e.g. `C:/Users/YourName/Music/Playlist`. On Windows and Mac, Docker creates it if it doesn't exist. On Linux, create it yourself first (`mkdir -p /path/to/music`). The container writes as the user that owns that folder, so files stay yours (or your NAS or Jellyfin user's); if the folder belongs to root it uses uid 1000, so run `sudo chown 1000:1000 /path/to/music` in that case.
3. Save and close.

That is the only setting in `.env`. Inside the container that folder is always called `/music` — that's an internal path of the container, not a folder on your computer, and you never need to type it anywhere.

## Step 4 — Choose your playlists (`config/config.json`)

1. Open the `config` folder, copy `config.example.json` and rename the copy to `config.json`.
2. Open `config.json` with **Notepad**. The only part you really need is the list of playlists:
   ```json
   {
     "playlists": [
       { "name": "Rock", "url": "https://open.spotify.com/playlist/37i9dQZF1DWXRqgorJj26U" }
     ]
   }
   ```
   - `url` — in Spotify, right-click the playlist → **Share** → **Copy link to playlist**, and paste it here. The playlist must be **public**.
   - `name` — the name of the folder where its MP3s go.
3. Save and close.

**Tip:** for your very first run, set `"dryRun": true`. The program then only *tells you* in the log what it would download, rename or delete, without touching anything. When it looks right, set it back to `false` and run `docker compose restart`.

## Step 5 — Start it

In the terminal from Step 2:

```bash
docker compose up -d --build
```

The first time takes a few minutes. Then it starts right away: it reads your playlists and begins downloading. To watch what it's doing:

```bash
docker compose logs -f
```

Open the folder you set as `MUSIC_HOST_DIR`: you'll see one subfolder per playlist, with the MP3s, the playlist cover and a `.m3u` file that opens the playlist in Spotify's order in any music player.

The first download takes a while: about 4 minutes for 20 songs with the default settings. When the log says `Next full check in ... min, watching for playlist changes every 30 s`, everything is in place. To see it work, add a song to the playlist on Spotify: within about 30 seconds the log says `The playlist changed on Spotify, synchronizing it now`.

## Everyday use

- **Add or remove a playlist:** edit `config/config.json`. There's no need to restart: the file is read again at the start of every full check. If you made a mistake in the file, the log tells you exactly where, and the previous settings keep working.
- **Apply a change right now** instead of waiting for the next full check: `docker compose restart`
- **Update to a new version:** get the new files (`git pull`, or download the ZIP again and keep your `.env` and `config/config.json`), then run `docker compose up -d --build`.
- **Stop it:** `docker compose down` — **start it again:** `docker compose up -d`
- **See what it's doing in detail:** set `"logLevel": "debug"`. For every song you'll see which YouTube results were considered, their score, and why each one was accepted or rejected.

## All the options

Everything is optional except `playlists`. Values shown are the defaults.

```json
{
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
    { "name": "Rock", "url": "https://open.spotify.com/playlist/...", "mode": "incremental" }
  ]
}
```

| Option | What it does |
|---|---|
| `watchInterval` | How often it asks Spotify whether a playlist changed (`10s` to `20d`, or `off`). It is one tiny request per playlist; only a playlist that changed is synchronized, right away. |
| `syncInterval` | How often it does a full check of everything, changed or not: `30m`, `6h`, `1d`... (between `1m` and `20d`). This is also when `config.json` is read again. |
| `concurrency` | How many songs are downloaded at the same time, across all playlists (1–16). |
| `logLevel` | `debug` shows every detail; `info`, `warn`, `error` show less. |
| `timezone` | Time zone for the log timestamps, e.g. `Europe/Madrid`. Default: UTC. |
| `dryRun` | `true`: only report what would happen, change nothing. |
| `defaults.mode` | `mirror`: exact copy — adds new songs **and deletes** the ones no longer in the playlist (or no longer playable on Spotify). `incremental`: only adds, never deletes. |
| `defaults.fileName` | File name pattern. Placeholders: `{artists}`, `{artist}` (first one), `{title}`, `{album}`, `{year}`. Must contain `{title}`. Changing it renames existing files, it doesn't download them again. |
| `audio.quality` | `best` (VBR V0, the highest MP3 quality) or a fixed bitrate: `320k`, `256k`, `192k`, `160k`, `128k`, `96k`, `64k`. |
| `matching.strict` | `true`: if no faithful version is found, the song is skipped and the log explains why (it's retried on the next full check, or when the playlist changes). `false`: the closest result is downloaded anyway and flagged as a doubtful match. |
| `matching.durationToleranceSec` | Maximum difference in seconds from the Spotify duration (1–60). |
| `matching.youtubeFallback` | Also search regular YouTube when YouTube Music has no faithful match. |
| `random.enabled` | Every full check, pick a random public Spotify playlist and save it in its own folder. |
| `random.name` | Folder name for the random playlist. |
| `random.maxTracks` | Maximum songs taken from each random playlist (1–1000). |
| `random.mode` | `mirror` replaces the folder with each new random playlist; `incremental` keeps adding to it. |
| `playlists[].mode` | Overrides `defaults.mode` for one playlist. |

## Good to know

- **Your own files are safe.** In each playlist folder there's a hidden index file (`.playlist2mp3.json`) listing the MP3s the program manages: the ones it downloaded, plus the ones already there whose name matched a song in the playlist. Only those can ever be renamed, retagged or deleted; any other MP3, or any non-MP3 file, is never touched. Don't delete the index file unless you want the program to forget which files it owns.
- **Upgrading from an older version:** the first time it runs on an existing folder, MP3s whose name matches a song in the playlist are adopted into the index instead of being downloaded again. From then on they are treated like the rest: in `mirror` mode they are deleted if the song leaves the playlist.
- **Each playlist is one album in your music player.** Every MP3 is tagged with the playlist name as album, "Various Artists" as album artist and its Spotify position as track number, which is updated when you reorder the playlist (only the moved songs are retagged, nothing is downloaded again). The song's real Spotify album is kept in a `SPOTIFY_ALBUM` tag. MP3s already in the folder are retagged once.
- **Playlist cover.** The Spotify playlist image is saved next to the m3u as `<playlist name>.jpg`. Jellyfin uses that file as the album image even when the folder holds a `Folder.jpg` made by Windows. It is updated when you change the cover on Spotify. A `<playlist name>.jpg` you put there yourself is never replaced.
- **Jellyfin.** After upgrading, run *Scan Media Library* once; if an album still shows an old name, artist or image, use *Refresh metadata* with *Replace all metadata* and *Replace existing images* on it. MP3s that are not in the folder index (ones you added yourself) keep their own tags.
- **Always the latest version.** Songs you add, remove or reorder on Spotify, and a new cover, reach the folder within `watchInterval` plus the download time. If a sync is already running, the change is picked up as soon as it ends. If Spotify can't be reached it tries again less and less often, at least once an hour.
- **Nothing is deleted when in doubt.** If Spotify's full list is unavailable (the fallback source stops at 100 songs and can be out of date) or comes back empty, no files are removed that cycle.
- **Restart-safe.** A song only counts as done once the finished MP3 is in place. If the container stops halfway, the next run picks up exactly where it left off.
- Songs that Spotify marks as unavailable (removed from its catalog or local files) can't be downloaded; the log says how many there are.
- This relies on how Spotify's and YouTube's public pages work today. If they change, it may stop working until the project is updated. The YouTube downloader (yt-dlp) updates itself once a day, so YouTube changes are usually picked up without doing anything.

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

Paths inside the container are fixed; for local runs they can be overridden with `CONFIG_FILE` (default `/config/config.json`), `MUSIC_DIR` (default `/music`) and `TEMP_DIR` (default `/tmp/playlist2mp3`).

How a cycle works:

1. Read and validate `config/config.json` (keep the previous config if the new one is invalid).
2. For every playlist, in parallel: fetch the full track list from Spotify, load the folder index, build a plan (download / rename / keep / remove), apply it, download the missing songs through a global concurrency limit, and write the `.m3u`.
3. Log a summary and wait `syncInterval`. Meanwhile, every `watchInterval`, compare each playlist's Spotify revision with the one last synchronized and run step 2 for the ones that differ.

Project layout:

- `src/index.ts` — main loop, config reload, shutdown.
- `src/config/` — `config.json` validation and defaults.
- `src/playlist/` — anonymous Spotify client: full playlist pages, embed fallback, random playlist search, query hash discovery.
- `src/resolver/` — YouTube Music / YouTube search via `yt-dlp` and the matching rules (`match.ts`).
- `src/downloader/` — `yt-dlp` audio download to MP3 and the per-song pipeline.
- `src/audio/` — ID3 tags and cover art.
- `src/filesystem/` — safe names, folder index, atomic file operations.
- `src/sync/` — the plan (pure logic), per-playlist execution, the cycle and the watcher.
- `src/types/`, `src/utils/` — shared types, logger, retry, concurrency, durations.
- `tests/` — unit and integration tests.

## Disclaimer

For personal, offline backups of playlists you already have legitimate access to. Not affiliated with, endorsed by, or supported by Spotify or YouTube. You're responsible for complying with their Terms of Service and with the copyright law in your jurisdiction.
