import type { AppConfig, PlaylistSettings } from "../types/index.js";
import type { RemovalPreview } from "../web/api.js";
import { playlistDir, sanitizeSegment } from "../filesystem/paths.js";
import { loadManifest } from "../filesystem/manifest.js";
import { errorMessage } from "../utils/logger.js";
import { directoryExists, planFolder, type SyncDeps } from "./syncPlaylist.js";

type PreviewDeps = Pick<SyncDeps, "source" | "musicDir" | "logger">;

async function indexedFiles(dir: string): Promise<string[]> {
  return [...(await loadManifest(dir, false)).tracks.values()];
}

function isUnchanged(playlist: PlaylistSettings, current: AppConfig | undefined): boolean {
  if (current === undefined || current.dryRun) {
    return false;
  }
  return current.playlists.some(
    (known) =>
      known.enabled &&
      known.mode === playlist.mode &&
      known.playlistId === playlist.playlistId &&
      sanitizeSegment(known.name) === sanitizeSegment(playlist.name),
  );
}

async function previewPlaylist(
  playlist: PlaylistSettings,
  next: AppConfig,
  deps: PreviewDeps,
  signal?: AbortSignal,
): Promise<RemovalPreview> {
  const dir = playlistDir(deps.musicDir, playlist.name);
  if (!(await directoryExists(dir))) {
    return { playlist: playlist.name, files: [], unknown: false };
  }
  const logger = deps.logger.child(playlist.name).child("preview");
  try {
    const { tracks, plan } = await planFolder(playlist, { ...deps, logger }, next.fileName, true, signal);
    if (plan.removalsBlocked > 0) {
      const listed = new Set(tracks.map((track) => track.id));
      const files = [...plan.manifest].flatMap(([id, file]) => (listed.has(id) ? [] : [file]));
      return { playlist: playlist.name, files, unknown: true };
    }
    const files = plan.actions.flatMap((action) => (action.kind === "remove" ? [action.file] : []));
    return { playlist: playlist.name, files, unknown: false };
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    logger.warn(`Could not work out which files would be removed: ${errorMessage(error)}`);
    return { playlist: playlist.name, files: await indexedFiles(dir), unknown: true };
  }
}

async function previewRandom(current: AppConfig | undefined, next: AppConfig, musicDir: string): Promise<RemovalPreview[]> {
  const { enabled, mode, name } = next.random;
  const known = current?.dryRun === true ? undefined : current?.random;
  if (!enabled || mode !== "mirror" || (known?.enabled === true && known.mode === mode && known.name === name)) {
    return [];
  }
  const dir = playlistDir(musicDir, name);
  return (await directoryExists(dir)) ? [{ playlist: name, files: await indexedFiles(dir), unknown: true }] : [];
}

export async function previewRemovals(
  current: AppConfig | undefined,
  next: AppConfig,
  deps: PreviewDeps,
  signal?: AbortSignal,
): Promise<readonly RemovalPreview[]> {
  if (next.dryRun) {
    return [];
  }
  const affected = next.playlists.filter((entry) => entry.enabled && entry.mode === "mirror" && !isUnchanged(entry, current));
  const previews = await Promise.all(affected.map((entry) => previewPlaylist(entry, next, deps, signal)));
  return [...previews, ...(await previewRandom(current, next, deps.musicDir))].filter((preview) => preview.files.length > 0);
}
