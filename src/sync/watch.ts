import type { AppConfig, PlaylistSettings, PlaylistSummary } from "../types/index.js";
import { abortableSleep } from "../utils/duration.js";
import { errorMessage, type Logger } from "../utils/logger.js";
import type { SyncReporter } from "../status/types.js";
import type { PlaylistSource } from "../playlist/spotify.js";

const MAX_BACKOFF_MS = 3_600_000;

interface Backoff {
  readonly revision: string | undefined;
  readonly misses: number;
  readonly until: number;
}

export class PlaylistWatcher {
  private readonly source: PlaylistSource;
  private readonly logger: Logger;
  private readonly synced = new Map<string, string>();
  private readonly backoffs = new Map<string, Backoff>();

  constructor(source: PlaylistSource, logger: Logger, private readonly reporter?: SyncReporter) {
    this.source = source;
    this.logger = logger;
  }

  record(summaries: readonly PlaylistSummary[]): void {
    for (const { name, revision } of summaries) {
      if (revision !== undefined) {
        this.synced.set(name, revision);
        if (this.backoffs.get(name)?.revision === undefined) {
          this.backoffs.delete(name);
        }
      }
    }
  }

  async findChanged(
    playlists: readonly PlaylistSettings[],
    intervalMs: number,
    signal?: AbortSignal,
  ): Promise<PlaylistSettings[]> {
    const changed: PlaylistSettings[] = [];
    if (!this.source.getRevision) {
      return changed;
    }
    for (const playlist of playlists.filter((entry) => entry.enabled)) {
      const logger = this.logger.child(playlist.name);
      const previous = this.backoffs.get(playlist.name);
      const waiting = previous !== undefined && Date.now() < previous.until;
      const unreachable = previous !== undefined && previous.revision === undefined;
      if (waiting && unreachable) {
        continue;
      }
      let revision: string;
      try {
        revision = await this.source.getRevision(playlist.playlistId, signal);
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        const message = `Could not check the playlist for changes: ${errorMessage(error)}`;
        if (unreachable) {
          logger.debug(message);
        } else {
          logger.warn(`${message}. Trying again less and less often, at least once an hour`);
        }
        this.postpone(playlist.name, undefined, intervalMs);
        this.reporter?.playlistChecked(playlist.name, errorMessage(error));
        continue;
      }
      this.reporter?.playlistChecked(playlist.name);
      if (unreachable) {
        logger.info("Checking the playlist for changes works again");
      }
      if (revision === this.synced.get(playlist.name)) {
        this.backoffs.delete(playlist.name);
        continue;
      }
      if (waiting && previous?.revision === revision) {
        continue;
      }
      this.postpone(playlist.name, revision, intervalMs);
      logger.info("The playlist changed on Spotify, synchronizing it now");
      changed.push(playlist);
    }
    return changed;
  }

  private postpone(name: string, revision: string | undefined, intervalMs: number): void {
    const previous = this.backoffs.get(name);
    const misses = previous !== undefined && previous.revision === revision ? previous.misses + 1 : 1;
    this.backoffs.set(name, { revision, misses, until: Date.now() + Math.min(intervalMs * 2 ** misses, MAX_BACKOFF_MS) });
  }
}

export async function watchPlaylists(
  config: AppConfig,
  watcher: PlaylistWatcher,
  synchronize: (playlists: readonly PlaylistSettings[]) => Promise<void>,
  until: number,
  signal?: AbortSignal,
): Promise<void> {
  const interval = config.watchIntervalMs;
  for (let remaining = until - Date.now(); remaining > 0; remaining = until - Date.now()) {
    await abortableSleep(Math.min(remaining, interval ?? remaining), signal);
    if (interval === undefined || Date.now() >= until) {
      continue;
    }
    const changed = await watcher.findChanged(config.playlists, interval, signal);
    if (changed.length > 0) {
      await synchronize(changed);
    }
  }
}
