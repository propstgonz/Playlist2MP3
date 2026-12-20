import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AppConfig, PlaylistOrigin, PlaylistSummary, SpotifyTrack, SyncMode } from "../types/index.js";
import { errorMessage, type Logger } from "../utils/logger.js";
import { runWithSemaphore, type Semaphore } from "../utils/concurrency.js";
import { fileInDir, playlistDir, sanitizeSegment } from "../filesystem/paths.js";
import {
  fileExists,
  listMp3Files,
  purgeTempFiles,
  recoverInterruptedRenames,
  removeIfExists,
  renameNoOverwrite,
  writeFileAtomic,
  writeIfChanged,
} from "../filesystem/files.js";
import {
  emptyManifest,
  loadManifest,
  manifestPath,
  serializeManifest,
  type LoadedManifest,
  type TagState,
} from "../filesystem/manifest.js";
import { runTrackPipeline, type PipelineOps } from "../downloader/pipeline.js";
import type { PlaylistFetchResult, PlaylistSource } from "../playlist/spotify.js";
import type { SyncReporter } from "../status/types.js";
import { buildM3u, buildPlan, type PlanAction, type SyncPlan } from "./plan.js";

export interface SyncTarget {
  readonly name: string;
  readonly playlistId: string;
  readonly mode: SyncMode;
  readonly maxTracks?: number;
}

export interface SyncDeps {
  readonly config: AppConfig;
  readonly source: PlaylistSource;
  readonly semaphore: Semaphore;
  readonly ops: PipelineOps;
  readonly musicDir: string;
  readonly tempDir: string;
  readonly logger: Logger;
  readonly reporter?: SyncReporter;
  readonly wantedMode?: (target: SyncTarget) => SyncMode | undefined;
}

export interface FolderPlan {
  readonly dir: string;
  readonly fetched: PlaylistFetchResult;
  readonly tracks: readonly SpotifyTrack[];
  readonly origin: PlaylistOrigin;
  readonly revision: string | undefined;
  readonly complete: boolean;
  readonly held: boolean;
  readonly listIsStale: boolean;
  readonly loaded: LoadedManifest;
  readonly plan: SyncPlan;
}

function label(track: SpotifyTrack): string {
  return `${track.artists.join(", ")} - ${track.title}`;
}

function describeAction(action: PlanAction): string {
  switch (action.kind) {
    case "download":
      return `download  ${label(action.track)} -> "${action.file}"`;
    case "rename":
      return `rename    "${action.from}" -> "${action.to}"`;
    case "keep":
      return `${action.adopted ? "adopt" : "keep"}      "${action.file}"`;
    case "remove":
      return `remove    "${action.file}" (id=${action.trackId})`;
  }
}

export async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function imageKey(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

interface CoverState {
  readonly cover: string | undefined;
  readonly coverHash: string | undefined;
}

function hashOf(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

async function syncCover(
  dir: string,
  fileName: string,
  url: string | undefined,
  owned: CoverState,
  dryRun: boolean,
  ops: PipelineOps,
  logger: Logger,
): Promise<CoverState> {
  if (url === undefined) {
    return owned;
  }
  const path = join(dir, fileName);
  const exists = await fileExists(path);
  if (exists && (owned.cover === undefined || imageKey(owned.cover) === imageKey(url))) {
    return owned;
  }
  if (exists && owned.coverHash !== undefined && hashOf(await readFile(path)) !== owned.coverHash) {
    return { cover: undefined, coverHash: undefined };
  }
  if (dryRun) {
    logger.info(`[dry run] would save the playlist cover to "${fileName}"`);
    return owned;
  }
  const image = await ops.fetchImage(url, logger);
  if (image === undefined) {
    return owned;
  }
  try {
    await writeFileAtomic(path, image);
  } catch (error) {
    logger.warn(`Could not save the playlist cover: ${errorMessage(error)}`);
    return owned;
  }
  logger.info(`Playlist cover saved to "${fileName}"`);
  return { cover: url, coverHash: hashOf(image) };
}

function emptySummary(name: string, error: string): PlaylistSummary {
  return { name, total: 0, unavailable: 0, downloaded: 0, renamed: 0, removed: 0, unchanged: 0, failed: 0, error };
}

export async function planFolder(
  target: SyncTarget,
  deps: Pick<SyncDeps, "source" | "musicDir" | "logger">,
  fileNameTemplate: string,
  readOnly: boolean,
  signal?: AbortSignal,
): Promise<FolderPlan> {
  const { logger } = deps;
  const dir = playlistDir(deps.musicDir, target.name);
  const exists = await directoryExists(dir);
  if (!exists && !readOnly) {
    await mkdir(dir, { recursive: true });
  }

  const fetched = await deps.source.getPlaylist(target.playlistId, signal);
  const tracks = target.maxTracks === undefined ? fetched.tracks : fetched.tracks.slice(0, target.maxTracks);
  logger.info(
    `Spotify: ${tracks.length} tracks` +
      (fetched.unavailable > 0 ? `, ${fetched.unavailable} unavailable on Spotify (not downloaded)` : "") +
      (fetched.source === "embed" ? " [embed list]" : ""),
  );

  const loaded = exists ? await loadManifest(dir, !readOnly) : emptyManifest("missing");
  if (loaded.status === "corrupt") {
    logger.warn(
      readOnly
        ? "The folder index is unreadable; it would be set aside and rebuilt from the files on disk"
        : "The folder index was unreadable; it was set aside and is being rebuilt from the files on disk",
    );
  }
  if (exists && !readOnly) {
    const recovered = await recoverInterruptedRenames(dir);
    if (recovered > 0) {
      logger.info(`Recovered ${recovered} files left halfway through a rename by an interrupted run`);
    }
    const purged = await purgeTempFiles(dir);
    if (purged > 0) {
      logger.info(`Removed ${purged} unfinished temporary files left by an interrupted run`);
    }
  }
  const diskFiles = exists ? await listMp3Files(dir) : [];

  const origin = fetched.origin ?? "anonymous";
  const accountFailing = fetched.degraded === true || deps.source.accountSession?.() === "failing";
  const held = loaded.source === "account" && origin === "anonymous" && accountFailing;
  const listIsCurrent = fetched.source === "full" || target.maxTracks !== undefined;
  const trusted = (fetched.complete && listIsCurrent) || tracks.length < fetched.tracks.length;
  const complete = !held && trusted;
  const listIsStale = held || fetched.source === "embed";
  if (held) {
    logger.warn("This playlist is normally read with your Spotify account, which is not answering. Until it does, songs are only added.");
  } else if (!complete) {
    logger.warn("The track list may be incomplete or out of date. Nothing will be removed this cycle.");
  }

  const plan = buildPlan({
    tracks,
    manifest: loaded.tracks,
    diskFiles,
    mode: target.mode,
    complete,
    fileNameTemplate,
    renames: !listIsStale,
    retained: new Set(loaded.source === "account" && origin === "anonymous" ? fetched.unavailableIds : []),
  });
  return { dir, fetched, tracks, origin, revision: trusted ? fetched.revision : undefined, complete, held, listIsStale, loaded, plan };
}

export async function syncPlaylist(
  target: SyncTarget,
  deps: SyncDeps,
  signal?: AbortSignal,
): Promise<PlaylistSummary> {
  deps.reporter?.playlistStarted(target.name, target.playlistId);
  const summary = await syncFolder(target, deps, signal);
  deps.reporter?.playlistFinished(target.name, summary.error);
  return summary;
}

async function syncFolder(target: SyncTarget, deps: SyncDeps, signal?: AbortSignal): Promise<PlaylistSummary> {
  const { config, reporter } = deps;
  const logger = deps.logger.child(target.name);
  const dryRun = config.dryRun;

  try {
    const { dir, fetched, tracks, origin, revision, complete, held, listIsStale, loaded, plan } = await planFolder(
      target,
      { ...deps, logger },
      config.fileName,
      dryRun,
      signal,
    );
    for (const action of plan.actions) {
      logger.debug(`plan: ${describeAction(action)}`);
    }
    if (plan.removalsBlocked > 0) {
      logger.warn(`${plan.removalsBlocked} files no longer in the playlist were kept because the track list may be incomplete`);
    }

    if (plan.retained > 0) {
      logger.info(`${plan.retained} files are kept: their songs are still in the playlist, but only your Spotify account could play them`);
    }

    const downloads = plan.actions.flatMap((a) => (a.kind === "download" ? [a] : []));
    const renames = plan.actions.flatMap((a) => (a.kind === "rename" ? [a] : []));
    const removals = plan.actions.flatMap((a) => (a.kind === "remove" ? [a] : []));
    reporter?.playlistRead(target.name, {
      origin,
      total: tracks.length,
      unavailable: fetched.unavailable,
      pending: downloads.length,
      removalsHeld: held || plan.removalsBlocked > 0,
    });
    const adopted = plan.actions.filter((a) => a.kind === "keep" && a.adopted).length;
    const unchanged = plan.actions.filter((a) => a.kind === "keep").length;
    const positions = new Map(tracks.map((track) => [track.id, track.position]));
    const wantedTag = (id: string): TagState => {
      const listed = positions.get(id);
      const stored = loaded.tags.get(id)?.position;
      return { album: target.name, position: listIsStale ? (stored ?? listed) : (listed ?? stored) };
    };
    const retagIds = [...plan.manifest.keys()].filter((id) => {
      const current = loaded.tags.get(id);
      const wanted = wantedTag(id);
      return current === undefined || current.album !== wanted.album || current.position !== wanted.position;
    });

    if (dryRun) {
      for (const action of [...downloads, ...renames, ...removals]) {
        logger.info(`[dry run] would ${describeAction(action)}`);
      }
      logger.info(
        `[dry run] ${downloads.length} to download, ${renames.length} to rename, ${removals.length} to remove, ${unchanged} unchanged (${adopted} adopted), ${retagIds.length} to retag`,
      );
      await syncCover(dir, `${sanitizeSegment(target.name)}.jpg`, held ? undefined : fetched.coverUrl, loaded, true, deps.ops, logger);
      return {
        name: target.name,
        total: tracks.length,
        unavailable: fetched.unavailable,
        downloaded: downloads.length,
        renamed: renames.length,
        removed: removals.length,
        unchanged,
        failed: 0,
        revision,
        error: undefined,
      };
    }

    const manifest = new Map(plan.manifest);
    const tags = new Map(loaded.tags);
    const source = complete && tracks.length > 0 && plan.retained === 0 ? origin : loaded.source;
    let coverState: CoverState = { cover: loaded.cover, coverHash: loaded.coverHash };
    let saving: Promise<unknown> = Promise.resolve();
    const persist = (): Promise<unknown> => {
      const write = (): Promise<boolean> =>
        writeIfChanged(manifestPath(dir), serializeManifest(manifest, { tags, source, ...coverState }));
      saving = saving.then(write, write);
      return saving;
    };

    let renamed = 0;
    for (const action of renames) {
      try {
        if (await renameNoOverwrite(fileInDir(dir, action.from), fileInDir(dir, action.to))) {
          renamed += 1;
          logger.info(`Renamed: "${action.from}" -> "${action.to}"`);
          reporter?.fileChanged(target.name, "renamed", `${action.from} -> ${action.to}`);
          continue;
        }
        logger.warn(`Could not rename "${action.from}": "${action.to}" already exists`);
      } catch (error) {
        logger.warn(`Could not rename "${action.from}": ${errorMessage(error)}`);
      }
      manifest.set(action.track.id, action.from);
    }
    const wantedMode = (): SyncMode | undefined => (deps.wantedMode === undefined ? target.mode : deps.wantedMode(target));
    let removed = 0;
    let spared = 0;
    for (const action of removals) {
      if (wantedMode() !== "mirror") {
        manifest.set(action.trackId, action.file);
        spared += 1;
        continue;
      }
      try {
        await removeIfExists(fileInDir(dir, action.file));
        removed += 1;
        logger.info(`Removed: "${action.file}" (no longer in the Spotify playlist)`);
        reporter?.fileChanged(target.name, "removed", action.file);
      } catch (error) {
        manifest.set(action.trackId, action.file);
        logger.warn(`Could not remove "${action.file}": ${errorMessage(error)}`);
      }
    }
    if (spared > 0) {
      logger.info(`${spared} files were not removed because the settings changed meanwhile`);
    }
    if (adopted > 0) {
      logger.info(`Adopted ${adopted} existing files into the folder index`);
    }
    let retagged = 0;
    for (const id of retagIds) {
      if (signal?.aborted) {
        break;
      }
      const file = manifest.get(id);
      if (file === undefined) {
        continue;
      }
      const wanted = wantedTag(id);
      try {
        await deps.ops.retag(fileInDir(dir, file), wanted.album, wanted.position);
        tags.set(id, wanted);
        retagged += 1;
      } catch (error) {
        logger.warn(`Could not update the tags of "${file}": ${errorMessage(error)}`);
      }
    }
    if (retagged > 0) {
      logger.info(`Album "${target.name}" and track numbers updated on ${retagged} files`);
    }
    await persist();

    logger.info(`${downloads.length} new tracks to download`);
    let downloaded = 0;
    let failed = 0;
    let skipped = 0;
    await runWithSemaphore(
      deps.semaphore,
      downloads,
      async (action) => {
        if (wantedMode() === undefined) {
          skipped += 1;
          return;
        }
        const trackId = action.track.id;
        const name = label(action.track);
        reporter?.trackStarted(target.name, { trackId, label: name });
        const outcome = await runTrackPipeline(
          action.track,
          fileInDir(dir, action.file),
          {
            album: target.name,
            tempDir: deps.tempDir,
            audioQuality: config.audioQuality,
            matching: config.matching,
            logger,
            signal,
            enrich: deps.source.enrich?.bind(deps.source),
          },
          deps.ops,
        );
        if (outcome.status === "failed") {
          failed += 1;
          if (!signal?.aborted) {
            reporter?.trackFinished(target.name, trackId, { label: name, stage: outcome.stage, reason: outcome.reason });
          }
          return;
        }
        if (outcome.status === "exists" && [...manifest.values()].includes(action.file)) {
          failed += 1;
          const reason = `"${action.file}" still belongs to another song`;
          logger.warn(`Not saved: ${name}, because ${reason}`);
          reporter?.trackFinished(target.name, trackId, { label: name, stage: "saving", reason });
          return;
        }
        manifest.set(action.track.id, action.file);
        if (outcome.status === "downloaded") {
          tags.set(action.track.id, { album: target.name, position: action.track.position });
        } else {
          tags.delete(action.track.id);
        }
        await persist();
        if (outcome.status === "downloaded") {
          downloaded += 1;
          logger.info(`Downloaded: ${name}${outcome.doubtful ? " (doubtful match)" : ""}`);
          reporter?.fileChanged(target.name, "downloaded", name);
        }
        reporter?.trackFinished(target.name, trackId);
      },
      signal,
    );
    await saving;
    if (skipped > 0) {
      logger.info(`${skipped} songs were not downloaded because the settings changed meanwhile`);
    }

    if (!held) {
      await writeIfChanged(join(dir, `${sanitizeSegment(target.name)}.m3u`), buildM3u(tracks, manifest));
      coverState = await syncCover(dir, `${sanitizeSegment(target.name)}.jpg`, fetched.coverUrl, coverState, false, deps.ops, logger);
      await persist();
    }

    logger.info(
      `Done: ${downloaded} downloaded, ${renamed} renamed, ${removed} removed, ${unchanged} unchanged, ${failed} failed`,
    );
    return {
      name: target.name,
      total: tracks.length,
      unavailable: fetched.unavailable,
      downloaded,
      renamed,
      removed,
      unchanged,
      failed,
      revision,
      error: undefined,
    };
  } catch (error) {
    const reason = signal?.aborted ? "interrupted by shutdown" : errorMessage(error);
    logger.error(`Synchronization failed: ${reason}`);
    return emptySummary(target.name, reason);
  }
}
