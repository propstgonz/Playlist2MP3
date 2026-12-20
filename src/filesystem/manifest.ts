import { rename } from "node:fs/promises";
import { join } from "node:path";
import type { PlaylistOrigin } from "../types/index.js";
import { readTextIfExists } from "./files.js";

export const MANIFEST_FILE = ".playlist2mp3.json";

export interface TagState {
  readonly album: string;
  readonly position: number | undefined;
}

export interface LoadedManifest {
  readonly tracks: Map<string, string>;
  readonly tags: Map<string, TagState>;
  readonly cover: string | undefined;
  readonly coverHash: string | undefined;
  readonly source: PlaylistOrigin | undefined;
  readonly status: "loaded" | "missing" | "corrupt";
}

interface ManifestEntry {
  readonly file: string;
  readonly album?: string;
  readonly position?: number;
}

interface ManifestFile {
  readonly version: 1;
  readonly source?: PlaylistOrigin;
  readonly cover?: string;
  readonly coverHash?: string;
  readonly tracks: Record<string, ManifestEntry>;
}

export interface ManifestExtras {
  readonly tags?: ReadonlyMap<string, TagState>;
  readonly cover?: string | undefined;
  readonly coverHash?: string | undefined;
  readonly source?: PlaylistOrigin | undefined;
}

type ParsedManifest = Omit<LoadedManifest, "status">;

export function emptyManifest(status: LoadedManifest["status"]): LoadedManifest {
  return { tracks: new Map(), tags: new Map(), cover: undefined, coverHash: undefined, source: undefined, status };
}

function parseManifest(text: string): ParsedManifest | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || !("tracks" in parsed)) {
    return undefined;
  }
  const { tracks: rawTracks, cover, coverHash, source } = parsed as {
    tracks: unknown;
    cover?: unknown;
    coverHash?: unknown;
    source?: unknown;
  };
  if (typeof rawTracks !== "object" || rawTracks === null) {
    return undefined;
  }
  const tracks = new Map<string, string>();
  const tags = new Map<string, TagState>();
  for (const [id, entry] of Object.entries(rawTracks)) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const { file, album, position } = entry as { file?: unknown; album?: unknown; position?: unknown };
    if (typeof file !== "string" || file === "" || file.includes("/") || file.includes("\\")) {
      continue;
    }
    tracks.set(id, file);
    if (typeof album === "string") {
      tags.set(id, { album, position: typeof position === "number" && Number.isInteger(position) ? position : undefined });
    }
  }
  return {
    tracks,
    tags,
    cover: typeof cover === "string" ? cover : undefined,
    coverHash: typeof coverHash === "string" ? coverHash : undefined,
    source: source === "account" || source === "anonymous" ? source : undefined,
  };
}

export async function loadManifest(dir: string, backupCorrupt: boolean): Promise<LoadedManifest> {
  const path = join(dir, MANIFEST_FILE);
  const text = await readTextIfExists(path);
  if (text === undefined) {
    return emptyManifest("missing");
  }
  const parsed = parseManifest(text);
  if (parsed === undefined) {
    if (backupCorrupt) {
      await rename(path, join(dir, `.playlist2mp3.corrupt-${Date.now()}.json`));
    }
    return emptyManifest("corrupt");
  }
  return { ...parsed, status: "loaded" };
}

export function manifestPath(dir: string): string {
  return join(dir, MANIFEST_FILE);
}

export function serializeManifest(tracks: ReadonlyMap<string, string>, extras: ManifestExtras = {}): string {
  const sorted = [...tracks.entries()].sort(([a], [b]) => a.localeCompare(b));
  const entry = (id: string, file: string): ManifestEntry => {
    const tag = extras.tags?.get(id);
    if (tag === undefined) {
      return { file };
    }
    return { file, album: tag.album, ...(tag.position !== undefined ? { position: tag.position } : {}) };
  };
  const body: ManifestFile = {
    version: 1,
    ...(extras.source !== undefined ? { source: extras.source } : {}),
    ...(extras.cover !== undefined ? { cover: extras.cover } : {}),
    ...(extras.coverHash !== undefined ? { coverHash: extras.coverHash } : {}),
    tracks: Object.fromEntries(sorted.map(([id, file]) => [id, entry(id, file)])),
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}
