export type Json = Record<string, unknown>;

export interface PlaylistEntry {
  readonly index: number;
  readonly name: string;
  readonly url: string;
  readonly playlistId: string | undefined;
  readonly mode: string | undefined;
  readonly enabled: boolean;
}

export function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getPath(root: unknown, path: string): unknown {
  let node = root;
  for (const key of path.split(".")) {
    if (!isObject(node)) {
      return undefined;
    }
    node = node[key];
  }
  return node;
}

export function setPath(root: Json, path: string, value: unknown): void {
  const keys = path.split(".");
  const last = keys.pop() ?? path;
  let node = root;
  for (const key of keys) {
    const next = node[key];
    if (!isObject(next)) {
      node[key] = {};
    }
    node = node[key] as Json;
  }
  if (value === undefined) {
    delete node[last];
  } else {
    node[last] = value;
  }
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function playlistIdOf(url: string): string | undefined {
  return /playlist[/:]([a-zA-Z0-9]{22})/.exec(url)?.[1];
}

export function canonicalUrl(playlistId: string): string {
  return `https://open.spotify.com/playlist/${playlistId}`;
}

export function playlistsOf(config: unknown): PlaylistEntry[] {
  const raw = getPath(config, "playlists");
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.flatMap((entry: unknown, index) => {
    if (!isObject(entry)) {
      return [];
    }
    const url = text(entry["url"]) ?? "";
    return [
      {
        index,
        name: text(entry["name"]) ?? "",
        url,
        playlistId: playlistIdOf(url),
        mode: text(entry["mode"]),
        enabled: entry["enabled"] !== false,
      },
    ];
  });
}

export function defaultMode(config: unknown, defaults: unknown): string {
  return text(getPath(config, "defaults.mode")) ?? text(getPath(defaults, "defaults.mode")) ?? "mirror";
}

export function coverPath(playlistId: string | undefined): string | undefined {
  return playlistId === undefined ? undefined : `/covers/${playlistId}.jpg`;
}

const IMAGE_HOSTS = ["i.scdn.co", "mosaic.scdn.co", "image-cdn-ak.spotifycdn.com", "image-cdn-fa.spotifycdn.com"];

export function spotifyImage(url: string | undefined): string | undefined {
  if (url === undefined) {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && IMAGE_HOSTS.includes(parsed.hostname) ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}
