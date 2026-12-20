import type {
  AppConfig,
  LogLevel,
  MatchingSettings,
  PlaylistSettings,
  RandomSettings,
  SpotifySettings,
  SyncMode,
  WebSettings,
} from "../types/index.js";
import { parseDuration } from "../utils/duration.js";
import { isValidTimezone } from "../utils/logger.js";
import { sanitizeSegment, FILE_NAME_PLACEHOLDERS } from "../filesystem/paths.js";

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly path: string | undefined = undefined,
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

type JsonObject = Record<string, unknown>;

const MODES: readonly SyncMode[] = ["mirror", "incremental"];
const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];
const AUDIO_QUALITIES: readonly string[] = ["best", "320k", "256k", "192k", "160k", "128k", "96k", "64k"];
const CLIENT_ID_PATTERN = /^[0-9a-f]{32}$/i;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export const CONFIG_DEFAULTS = {
  syncInterval: "24h",
  watchInterval: "30s",
  concurrency: 2,
  logLevel: "info",
  dryRun: false,
  defaults: { mode: "mirror", fileName: "{artists} - {title}" },
  audio: { quality: "best" },
  matching: { strict: true, durationToleranceSec: 7, youtubeFallback: true },
  random: { enabled: false, name: "Aleatoria", maxTracks: 50, mode: "mirror" },
  web: { enabled: true, port: 8006, lan: false },
  spotify: { clientId: "", watchInterval: "2m" },
};

interface NumberLimit {
  readonly min: number;
  readonly max: number;
}

interface DurationLimit {
  readonly min: string;
  readonly max: string;
}

const NUMBER_LIMITS = {
  concurrency: { min: 1, max: 16 },
  "matching.durationToleranceSec": { min: 1, max: 60 },
  "random.maxTracks": { min: 1, max: 1000 },
  "web.port": { min: 1, max: 65_535 },
} satisfies Record<string, NumberLimit>;

const DURATION_LIMITS = {
  syncInterval: { min: "1m", max: "20d" },
  watchInterval: { min: "10s", max: "20d" },
  "spotify.watchInterval": { min: "30s", max: "20d" },
} satisfies Record<string, DurationLimit>;

export const CONFIG_OPTIONS = {
  modes: MODES,
  logLevels: LOG_LEVELS,
  audioQualities: AUDIO_QUALITIES,
  fileNamePlaceholders: FILE_NAME_PLACEHOLDERS,
  limits: { ...NUMBER_LIMITS, ...DURATION_LIMITS } as Readonly<Record<string, NumberLimit | DurationLimit>>,
};

const PLAYLIST_URL_PATTERN = /^https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?playlist\/([a-zA-Z0-9]{22})(?:[?#].*)?$/;
const PLAYLIST_URI_PATTERN = /^spotify:playlist:([a-zA-Z0-9]{22})$/;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectAt(parent: JsonObject, key: string, path: string): JsonObject {
  const value = parent[key];
  if (value === undefined) {
    return {};
  }
  if (!isObject(value)) {
    throw new ConfigError(`"${path}" must be an object`, path);
  }
  return value;
}

function rejectUnknownKeys(value: JsonObject, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      const where = path === "" ? key : `${path}.${key}`;
      throw new ConfigError(`Unknown option "${where}". Allowed here: ${allowed.join(", ")}`, where);
    }
  }
}

function stringAt(parent: JsonObject, key: string, path: string, fallback: string): string {
  const value = parent[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`"${path}" must be a non-empty text value`, path);
  }
  return value.trim();
}

function booleanAt(parent: JsonObject, key: string, path: string, fallback: boolean): boolean {
  const value = parent[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    throw new ConfigError(`"${path}" must be true or false`, path);
  }
  return value;
}

function integerAt(
  parent: JsonObject,
  key: string,
  path: string,
  fallback: number,
  limit: NumberLimit,
): number {
  const value = parent[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < limit.min || value > limit.max) {
    throw new ConfigError(`"${path}" must be a whole number between ${limit.min} and ${limit.max}`, path);
  }
  return value;
}

function durationAt(
  parent: JsonObject,
  key: string,
  path: string,
  fallback: string,
  limit: DurationLimit,
  examples: string,
  allowOff: false,
): number;
function durationAt(
  parent: JsonObject,
  key: string,
  path: string,
  fallback: string,
  limit: DurationLimit,
  examples: string,
  allowOff: true,
): number | undefined;
function durationAt(
  parent: JsonObject,
  key: string,
  path: string,
  fallback: string,
  limit: DurationLimit,
  examples: string,
  allowOff: boolean,
): number | undefined {
  const text = stringAt(parent, key, path, fallback).toLowerCase();
  if (allowOff && text === "off") {
    return undefined;
  }
  const ms = parseDuration(text);
  if (ms === undefined || ms < (parseDuration(limit.min) ?? 0) || ms > (parseDuration(limit.max) ?? 0)) {
    throw new ConfigError(
      `"${path}" must be ${allowOff ? '"off" or ' : ""}a duration between ${limit.min} and ${limit.max}, like ${examples} (got "${text}")`,
      path,
    );
  }
  return ms;
}

function oneOf<T extends string>(value: string, allowed: readonly T[], path: string): T {
  const found = allowed.find((option) => option === value.toLowerCase());
  if (found === undefined) {
    throw new ConfigError(`"${path}" must be one of: ${allowed.map((o) => `"${o}"`).join(", ")}`, path);
  }
  return found;
}

export function extractPlaylistId(url: string): string | undefined {
  const trimmed = url.trim();
  return PLAYLIST_URL_PATTERN.exec(trimmed)?.[1] ?? PLAYLIST_URI_PATTERN.exec(trimmed)?.[1];
}

function parseFileNameTemplate(template: string, path: string): string {
  if (!template.includes("{title}")) {
    throw new ConfigError(`"${path}" must contain {title}`, path);
  }
  for (const match of template.matchAll(/\{([^}]*)\}/g)) {
    if (!FILE_NAME_PLACEHOLDERS.includes(match[1] ?? "")) {
      throw new ConfigError(
        `"${path}" uses unknown placeholder {${match[1]}}. Available: ${FILE_NAME_PLACEHOLDERS.map((p) => `{${p}}`).join(", ")}`,
        path,
      );
    }
  }
  return template;
}

function parseMatching(root: JsonObject): MatchingSettings {
  const matching = objectAt(root, "matching", "matching");
  const fallback = CONFIG_DEFAULTS.matching;
  rejectUnknownKeys(matching, ["strict", "durationToleranceSec", "youtubeFallback"], "matching");
  return {
    strict: booleanAt(matching, "strict", "matching.strict", fallback.strict),
    durationToleranceSec: integerAt(
      matching,
      "durationToleranceSec",
      "matching.durationToleranceSec",
      fallback.durationToleranceSec,
      NUMBER_LIMITS["matching.durationToleranceSec"],
    ),
    youtubeFallback: booleanAt(matching, "youtubeFallback", "matching.youtubeFallback", fallback.youtubeFallback),
  };
}

function parseWeb(root: JsonObject): WebSettings {
  const web = objectAt(root, "web", "web");
  const fallback = CONFIG_DEFAULTS.web;
  rejectUnknownKeys(web, ["enabled", "port", "lan"], "web");
  return {
    enabled: booleanAt(web, "enabled", "web.enabled", fallback.enabled),
    port: integerAt(web, "port", "web.port", fallback.port, NUMBER_LIMITS["web.port"]),
    lan: booleanAt(web, "lan", "web.lan", fallback.lan),
  };
}

function parseSpotify(root: JsonObject): SpotifySettings {
  const spotify = objectAt(root, "spotify", "spotify");
  rejectUnknownKeys(spotify, ["clientId", "watchInterval"], "spotify");
  const rawId = spotify["clientId"];
  if (rawId !== undefined && typeof rawId !== "string") {
    throw new ConfigError('"spotify.clientId" must be text', "spotify.clientId");
  }
  const clientId = rawId?.trim() ?? "";
  if (clientId !== "" && !CLIENT_ID_PATTERN.test(clientId)) {
    throw new ConfigError(
      '"spotify.clientId" must be the 32-character Client ID of your Spotify app',
      "spotify.clientId",
    );
  }
  return {
    clientId: clientId === "" ? undefined : clientId,
    watchIntervalMs: durationAt(
      spotify,
      "watchInterval",
      "spotify.watchInterval",
      CONFIG_DEFAULTS.spotify.watchInterval,
      DURATION_LIMITS["spotify.watchInterval"],
      '"2m" or "10m"',
      false,
    ),
  };
}

function parseRandom(root: JsonObject, defaultMode: SyncMode): RandomSettings {
  const random = objectAt(root, "random", "random");
  const fallback = CONFIG_DEFAULTS.random;
  rejectUnknownKeys(random, ["enabled", "name", "maxTracks", "mode"], "random");
  return {
    enabled: booleanAt(random, "enabled", "random.enabled", fallback.enabled),
    name: stringAt(random, "name", "random.name", fallback.name),
    maxTracks: integerAt(random, "maxTracks", "random.maxTracks", fallback.maxTracks, NUMBER_LIMITS["random.maxTracks"]),
    mode: oneOf(stringAt(random, "mode", "random.mode", defaultMode), MODES, "random.mode"),
  };
}

function parsePlaylists(root: JsonObject, defaultMode: SyncMode): PlaylistSettings[] {
  const raw = root["playlists"];
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new ConfigError(`"playlists" must be a list: [ { "name": "...", "url": "..." } ]`, "playlists");
  }
  return raw.map((entry: unknown, index) => {
    const path = `playlists[${index}]`;
    if (!isObject(entry)) {
      throw new ConfigError(`"${path}" must be an object like { "name": "...", "url": "..." }`, path);
    }
    rejectUnknownKeys(entry, ["name", "url", "mode", "enabled"], path);
    if (entry["name"] === undefined || entry["url"] === undefined) {
      throw new ConfigError(`"${path}" needs both "name" and "url"`, path);
    }
    const name = stringAt(entry, "name", `${path}.name`, "");
    const url = stringAt(entry, "url", `${path}.url`, "");
    const playlistId = extractPlaylistId(url);
    if (playlistId === undefined) {
      throw new ConfigError(
        `"${path}.url" is not a Spotify playlist link: "${url}". Expected https://open.spotify.com/playlist/...`,
        `${path}.url`,
      );
    }
    const mode = oneOf(stringAt(entry, "mode", `${path}.mode`, defaultMode), MODES, `${path}.mode`);
    const enabled = booleanAt(entry, "enabled", `${path}.enabled`, true);
    return { name, url, playlistId, mode, enabled };
  });
}

function assertUniqueFolders(entries: readonly { readonly name: string; readonly path: string }[]): void {
  const seen = new Map<string, string>();
  for (const { name, path } of entries) {
    const folder = sanitizeSegment(name).toLowerCase();
    const previous = seen.get(folder);
    if (previous !== undefined) {
      throw new ConfigError(
        `Playlists "${previous}" and "${name}" would share the same folder. Give each one a different name.`,
        path,
      );
    }
    seen.set(folder, name);
  }
}

export function parseConfig(raw: unknown): AppConfig {
  if (!isObject(raw)) {
    throw new ConfigError('The configuration must be a JSON object: { "playlists": [ ... ] }', "");
  }
  rejectUnknownKeys(
    raw,
    [
      "musicDir",
      "web",
      "spotify",
      "syncInterval",
      "watchInterval",
      "concurrency",
      "logLevel",
      "timezone",
      "dryRun",
      "defaults",
      "audio",
      "matching",
      "random",
      "playlists",
    ],
    "",
  );

  const musicDirValue = raw["musicDir"];
  const musicDir = musicDirValue === undefined ? undefined : stringAt(raw, "musicDir", "musicDir", "");
  if (musicDir !== undefined && CONTROL_CHARACTERS.test(musicDir)) {
    throw new ConfigError('"musicDir" must not contain control characters or line breaks', "musicDir");
  }

  const syncIntervalMs = durationAt(
    raw,
    "syncInterval",
    "syncInterval",
    CONFIG_DEFAULTS.syncInterval,
    DURATION_LIMITS.syncInterval,
    '"30m", "6h" or "1d"',
    false,
  );
  const watchIntervalMs = durationAt(
    raw,
    "watchInterval",
    "watchInterval",
    CONFIG_DEFAULTS.watchInterval,
    DURATION_LIMITS.watchInterval,
    '"30s" or "5m"',
    true,
  );

  const timezoneValue = raw["timezone"];
  const timezone =
    timezoneValue === undefined ? undefined : stringAt(raw, "timezone", "timezone", "");
  if (timezone !== undefined && !isValidTimezone(timezone)) {
    throw new ConfigError(`"timezone" is not a valid time zone: "${timezone}" (example: "Europe/Madrid")`, "timezone");
  }

  const defaults = objectAt(raw, "defaults", "defaults");
  rejectUnknownKeys(defaults, ["mode", "fileName"], "defaults");
  const defaultMode = oneOf(
    stringAt(defaults, "mode", "defaults.mode", CONFIG_DEFAULTS.defaults.mode),
    MODES,
    "defaults.mode",
  );

  const audio = objectAt(raw, "audio", "audio");
  rejectUnknownKeys(audio, ["quality"], "audio");
  const audioQuality = stringAt(audio, "quality", "audio.quality", CONFIG_DEFAULTS.audio.quality).toLowerCase();
  if (!AUDIO_QUALITIES.includes(audioQuality)) {
    throw new ConfigError(
      `"audio.quality" must be "best" or a bitrate like "320k", "256k" or "192k"`,
      "audio.quality",
    );
  }

  const playlists = parsePlaylists(raw, defaultMode);
  const random = parseRandom(raw, defaultMode);
  assertUniqueFolders([
    ...playlists.map((p, index) => ({ name: p.name, path: `playlists[${index}].name` })),
    ...(random.enabled ? [{ name: random.name, path: "random.name" }] : []),
  ]);

  return {
    musicDir,
    web: parseWeb(raw),
    spotify: parseSpotify(raw),
    syncIntervalMs,
    watchIntervalMs,
    concurrency: integerAt(raw, "concurrency", "concurrency", CONFIG_DEFAULTS.concurrency, NUMBER_LIMITS.concurrency),
    logLevel: oneOf(stringAt(raw, "logLevel", "logLevel", CONFIG_DEFAULTS.logLevel), LOG_LEVELS, "logLevel"),
    timezone,
    dryRun: booleanAt(raw, "dryRun", "dryRun", CONFIG_DEFAULTS.dryRun),
    fileName: parseFileNameTemplate(
      stringAt(defaults, "fileName", "defaults.fileName", CONFIG_DEFAULTS.defaults.fileName),
      "defaults.fileName",
    ),
    audioQuality,
    matching: parseMatching(raw),
    random,
    playlists,
  };
}
