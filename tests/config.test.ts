import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DEFAULTS, CONFIG_OPTIONS, ConfigError, extractPlaylistId, parseConfig } from "../src/config/schema.js";
import { loadConfig, runtimePaths } from "../src/config/load.js";
import { parseDuration } from "../src/utils/duration.js";

const URL_A = "https://open.spotify.com/playlist/1111111111111111111111";
const URL_B = "https://open.spotify.com/playlist/2222222222222222222222?si=abc";

function minimal(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { playlists: [{ name: "Rock", url: URL_A }], ...extra };
}

function rejects(raw: unknown, fragment: string): void {
  assert.throws(
    () => parseConfig(raw),
    (error: unknown) => error instanceof ConfigError && error.message.includes(fragment),
  );
}

test("only playlists are required and everything else has a default", () => {
  const config = parseConfig(minimal());
  assert.equal(config.syncIntervalMs, 86_400_000);
  assert.equal(config.watchIntervalMs, 30_000);
  assert.equal(config.concurrency, 2);
  assert.equal(config.logLevel, "info");
  assert.equal(config.dryRun, false);
  assert.equal(config.fileName, "{artists} - {title}");
  assert.equal(config.audioQuality, "best");
  assert.deepEqual(config.matching, { strict: true, durationToleranceSec: 7, youtubeFallback: true });
  assert.equal(config.random.enabled, false);
  assert.deepEqual(config.playlists, [
    { name: "Rock", url: URL_A, playlistId: "1111111111111111111111", mode: "mirror", enabled: true },
  ]);
});

test("a playlist mode overrides the default mode", () => {
  const config = parseConfig({
    defaults: { mode: "incremental" },
    playlists: [
      { name: "A", url: URL_A },
      { name: "B", url: URL_B, mode: "mirror" },
    ],
  });
  assert.equal(config.playlists[0]?.mode, "incremental");
  assert.equal(config.playlists[1]?.mode, "mirror");
  assert.equal(config.playlists[1]?.playlistId, "2222222222222222222222");
});

test("parses every documented option", () => {
  const config = parseConfig(
    minimal({
      syncInterval: "6h",
      concurrency: 4,
      logLevel: "debug",
      timezone: "Europe/Madrid",
      dryRun: true,
      defaults: { mode: "incremental", fileName: "{artist} - {title} ({year})" },
      audio: { quality: "320k" },
      matching: { strict: false, durationToleranceSec: 10, youtubeFallback: false },
      random: { enabled: true, name: "Sorpresa", maxTracks: 20, mode: "mirror" },
    }),
  );
  assert.equal(config.syncIntervalMs, 6 * 3_600_000);
  assert.equal(config.concurrency, 4);
  assert.equal(config.logLevel, "debug");
  assert.equal(config.timezone, "Europe/Madrid");
  assert.equal(config.dryRun, true);
  assert.equal(config.fileName, "{artist} - {title} ({year})");
  assert.equal(config.audioQuality, "320k");
  assert.deepEqual(config.matching, { strict: false, durationToleranceSec: 10, youtubeFallback: false });
  assert.deepEqual(config.random, { enabled: true, name: "Sorpresa", maxTracks: 20, mode: "mirror" });
  assert.equal(config.playlists[0]?.mode, "incremental");
});

test("errors name the exact option that is wrong", () => {
  rejects(minimal({ concurrency: 0 }), '"concurrency"');
  rejects(minimal({ syncInterval: "10" }), '"syncInterval"');
  rejects(minimal({ syncInterval: "30s" }), '"syncInterval"');
  rejects(minimal({ watchInterval: "5s" }), '"watchInterval"');
  rejects(minimal({ watchInterval: "never" }), '"watchInterval"');
  assert.equal(parseConfig(minimal({ watchInterval: "off" })).watchIntervalMs, undefined);
  assert.equal(parseConfig(minimal({ watchInterval: "5m" })).watchIntervalMs, 300_000);
  rejects(minimal({ logLevel: "verbose" }), '"logLevel"');
  rejects(minimal({ timezone: "Mars/Olympus" }), '"timezone"');
  rejects(minimal({ audio: { quality: "999k" } }), '"audio.quality"');
  rejects(minimal({ defaults: { fileName: "{artists}" } }), "{title}");
  rejects(minimal({ defaults: { fileName: "{title} {genre}" } }), "{genre}");
  rejects({ playlists: [{ name: "A", url: URL_A, mode: "copy" }] }, '"playlists[0].mode"');
  rejects({ playlists: [{ name: "A" }] }, '"playlists[0]" needs both');
  rejects({ playlists: [{ name: "A", url: "https://example.com/x" }] }, '"playlists[0].url"');
  rejects({ playlists: "Rock" }, '"playlists" must be a list');
});

test("unknown options are reported instead of silently ignored", () => {
  rejects(minimal({ concurency: 2 }), 'Unknown option "concurency"');
  rejects(minimal({ matching: { strcit: true } }), 'Unknown option "matching.strcit"');
  rejects({ playlists: [{ name: "A", url: URL_A, dir: "/music" }] }, 'Unknown option "playlists[0].dir"');
});

test("an empty or missing playlist list is valid", () => {
  assert.equal(parseConfig({ playlists: [] }).playlists.length, 0);
  assert.equal(parseConfig({}).playlists.length, 0);
  assert.equal(parseConfig({ random: { enabled: true } }).playlists.length, 0);
});

function pathOf(raw: unknown): string | undefined {
  try {
    parseConfig(raw);
  } catch (error) {
    if (error instanceof ConfigError) {
      return error.path;
    }
  }
  return "no error";
}

test("new options have defaults", () => {
  const config = parseConfig({});
  assert.equal(config.musicDir, undefined);
  assert.deepEqual(config.web, { enabled: true, port: 8006, lan: false });
  assert.deepEqual(config.spotify, { clientId: undefined, watchIntervalMs: 120_000 });
});

test("parses musicDir, web and spotify", () => {
  const clientId = "0123456789abcdef0123456789ABCDEF";
  const config = parseConfig({
    musicDir: " C:/Users/Me/Music ",
    web: { enabled: false, port: 9000, lan: true },
    spotify: { clientId: ` ${clientId} `, watchInterval: "5m" },
  });
  assert.equal(config.musicDir, "C:/Users/Me/Music");
  assert.deepEqual(config.web, { enabled: false, port: 9000, lan: true });
  assert.deepEqual(config.spotify, { clientId, watchIntervalMs: 300_000 });
  assert.equal(parseConfig({ spotify: { clientId: "" } }).spotify.clientId, undefined);
  assert.equal(parseConfig({ spotify: { clientId: "  " } }).spotify.clientId, undefined);
});

test("rejects invalid musicDir, web and spotify values", () => {
  rejects({ musicDir: "" }, '"musicDir"');
  rejects({ musicDir: 5 }, '"musicDir"');
  rejects({ musicDir: "C:/Music\nother" }, "control characters");
  rejects({ web: { port: 0 } }, '"web.port"');
  rejects({ web: { port: 65_536 } }, '"web.port"');
  rejects({ web: { port: 80.5 } }, '"web.port"');
  rejects({ web: { lan: "yes" } }, '"web.lan"');
  rejects({ web: { enabled: 1 } }, '"web.enabled"');
  rejects({ web: { host: "0.0.0.0" } }, 'Unknown option "web.host"');
  rejects({ web: [] }, '"web" must be an object');
  rejects({ spotify: { clientId: "short" } }, '"spotify.clientId"');
  rejects({ spotify: { clientId: "z".repeat(32) } }, '"spotify.clientId"');
  rejects({ spotify: { clientId: 7 } }, '"spotify.clientId"');
  rejects({ spotify: { watchInterval: "10s" } }, '"spotify.watchInterval"');
  rejects({ spotify: { watchInterval: "21d" } }, '"spotify.watchInterval"');
  rejects({ spotify: { watchInterval: "off" } }, '"spotify.watchInterval"');
  rejects({ spotify: { secret: "x" } }, 'Unknown option "spotify.secret"');
});

test("errors carry the path of the option", () => {
  assert.equal(pathOf({ syncInterval: "10" }), "syncInterval");
  assert.equal(pathOf({ watchInterval: "5s" }), "watchInterval");
  assert.equal(pathOf({ concurrency: 0 }), "concurrency");
  assert.equal(pathOf({ defaults: { fileName: "{artists}" } }), "defaults.fileName");
  assert.equal(pathOf({ audio: { quality: "999k" } }), "audio.quality");
  assert.equal(pathOf({ web: { port: 0 } }), "web.port");
  assert.equal(pathOf({ spotify: { clientId: "x" } }), "spotify.clientId");
  assert.equal(pathOf({ playlists: [{ name: "A", url: URL_A }, { name: "B", url: "nope" }] }), "playlists[1].url");
  assert.equal(pathOf({ playlists: [{ name: "A", url: URL_A, mode: "copy" }] }), "playlists[0].mode");
  assert.equal(pathOf({ playlists: [{ name: "A" }] }), "playlists[0]");
  assert.equal(pathOf({ playlists: [{ name: "A", url: URL_A, enabled: "no" }] }), "playlists[0].enabled");
  assert.equal(pathOf({ concurency: 2 }), "concurency");
  assert.equal(pathOf({ matching: { strcit: true } }), "matching.strcit");
  assert.equal(pathOf({ playlists: [{ name: "A", url: URL_A, dir: "/" }] }), "playlists[0].dir");
  assert.equal(
    pathOf({ playlists: [{ name: "Rock", url: URL_A }, { name: "rock", url: URL_B }] }),
    "playlists[1].name",
  );
  assert.equal(pathOf({ playlists: [{ name: "Aleatoria", url: URL_A }], random: { enabled: true } }), "random.name");
});

test("a playlist can be paused with enabled false", () => {
  const config = parseConfig({
    playlists: [
      { name: "A", url: URL_A, enabled: false },
      { name: "B", url: URL_B },
    ],
  });
  assert.equal(config.playlists[0]?.enabled, false);
  assert.equal(config.playlists[1]?.enabled, true);
});

test("CONFIG_DEFAULTS is a valid configuration and matches the parsed defaults", () => {
  const config = parseConfig(CONFIG_DEFAULTS);
  assert.equal(config.syncIntervalMs, 86_400_000);
  assert.equal(config.watchIntervalMs, 30_000);
  assert.equal(config.spotify.watchIntervalMs, 120_000);
  assert.deepEqual(config.web, CONFIG_DEFAULTS.web);
  assert.deepEqual(config.matching, CONFIG_DEFAULTS.matching);
  assert.deepEqual(config.random, CONFIG_DEFAULTS.random);
  assert.equal(config.fileName, CONFIG_DEFAULTS.defaults.fileName);
  assert.deepEqual(config, parseConfig({}));
});

test("CONFIG_OPTIONS describes what the validation enforces", () => {
  assert.deepEqual(CONFIG_OPTIONS.modes, ["mirror", "incremental"]);
  assert.deepEqual(CONFIG_OPTIONS.logLevels, ["debug", "info", "warn", "error"]);
  assert.equal(CONFIG_OPTIONS.audioQualities.length, 8);
  assert.deepEqual(CONFIG_OPTIONS.limits["concurrency"], { min: 1, max: 16 });
  assert.deepEqual(CONFIG_OPTIONS.limits["web.port"], { min: 1, max: 65_535 });
  assert.deepEqual(CONFIG_OPTIONS.limits["syncInterval"], { min: "1m", max: "20d" });
  assert.deepEqual(CONFIG_OPTIONS.limits["spotify.watchInterval"], { min: "30s", max: "20d" });
  for (const quality of CONFIG_OPTIONS.audioQualities) {
    assert.equal(parseConfig({ audio: { quality } }).audioQuality, quality);
  }
  parseConfig({ concurrency: 16 });
  rejects({ concurrency: 17 }, '"concurrency"');
});

test("rejects two playlists that would share a folder", () => {
  rejects({ playlists: [{ name: "Rock", url: URL_A }, { name: "rock", url: URL_B }] }, "same folder");
  rejects({ playlists: [{ name: "Aleatoria", url: URL_A }], random: { enabled: true } }, "same folder");
});

test("accepts Spotify playlist links in their common shapes", () => {
  assert.equal(extractPlaylistId("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x"), "37i9dQZF1DXcBWIGoYBM5M");
  assert.equal(extractPlaylistId("https://open.spotify.com/intl-es/playlist/37i9dQZF1DXcBWIGoYBM5M"), "37i9dQZF1DXcBWIGoYBM5M");
  assert.equal(extractPlaylistId("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M"), "37i9dQZF1DXcBWIGoYBM5M");
  assert.equal(extractPlaylistId("https://open.spotify.com/album/37i9dQZF1DXcBWIGoYBM5M"), undefined);
  assert.equal(extractPlaylistId("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5"), undefined);
  assert.equal(extractPlaylistId("spotify:playlist:37i9dQZF1DXcBWIGoYBM5Mx"), undefined);
});

test("parses human durations", () => {
  assert.equal(parseDuration("30m"), 1_800_000);
  assert.equal(parseDuration("24h"), 86_400_000);
  assert.equal(parseDuration("1d"), 86_400_000);
  assert.equal(parseDuration("1.5h"), 5_400_000);
  assert.equal(parseDuration("90"), undefined);
  assert.equal(parseDuration("soon"), undefined);
});

test("loadConfig reports a missing file, broken JSON and invalid content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "playlist2mp3-config-"));
  try {
    const good = join(dir, "good.json");
    const broken = join(dir, "broken.json");
    const invalid = join(dir, "invalid.json");
    await writeFile(good, `﻿${JSON.stringify(minimal())}`);
    await writeFile(broken, "{ not json");
    await writeFile(invalid, JSON.stringify({ concurrency: 0 }));
    assert.equal((await loadConfig(good)).playlists.length, 1);
    await assert.rejects(loadConfig(join(dir, "missing.json")), (e: unknown) => e instanceof ConfigError && e.message.includes("config.example.json"));
    await assert.rejects(loadConfig(broken), (e: unknown) => e instanceof ConfigError && e.message.includes("not valid JSON"));
    await assert.rejects(loadConfig(invalid), (e: unknown) => e instanceof ConfigError && e.message.includes("invalid.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the example configuration file is valid", async () => {
  const config = await loadConfig(join(process.cwd(), "config", "config.example.json"));
  assert.equal(config.playlists.length > 0, true);
  assert.equal(config.musicDir, "C:/Users/YourName/Music/Playlist");
  assert.equal(config.spotify.clientId, undefined);
});

test("blank path variables fall back to the container defaults", () => {
  assert.deepEqual(runtimePaths({ CONFIG_FILE: "", MUSIC_DIR: "", TEMP_DIR: "" }), {
    configFile: "/config/config.json",
    musicDir: "/music",
    tempDir: "/tmp/playlist2mp3",
    webDir: "web",
    webHost: "127.0.0.1",
    webPort: 8006,
  });
});
