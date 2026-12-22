import type { ConfigStore } from "./config/store.js";
import { ConfigError, parseConfig } from "./config/schema.js";
import { UPDATE_INTERVAL_MS } from "./downloader/updater.js";
import { MUSIC_NOT_MOUNTED } from "./setup/mount.js";
import { sanitizeSegment } from "./filesystem/paths.js";
import type { ServiceControl } from "./status/control.js";
import { StatusHub } from "./status/hub.js";
import type { ServicePhase, ServiceStatus } from "./status/types.js";
import { describeCycle, runCycle, type CycleDeps } from "./sync/cycle.js";
import { previewRemovals } from "./sync/preview.js";
import { PlaylistWatcher, watchPlaylists } from "./sync/watch.js";
import type { AppConfig, PlaylistSettings, SyncMode } from "./types/index.js";
import type { SyncTarget } from "./sync/syncPlaylist.js";
import { abortableSleep } from "./utils/duration.js";
import { configureLogger, errorMessage } from "./utils/logger.js";
import type { RemovalPreview } from "./web/api.js";

const RETRY_INTERVAL_MS = 15_000;

export interface ServiceDeps extends Omit<CycleDeps, "reporter" | "wantedMode"> {
  readonly store: ConfigStore;
  readonly isMusicReady: () => Promise<boolean>;
  readonly updateDownloader: (signal: AbortSignal) => Promise<void>;
  readonly retryIntervalMs?: number;
}

function describeWatch(config: AppConfig): string {
  return config.watchIntervalMs === undefined
    ? "not watching for changes in between"
    : `watching for playlist changes every ${Math.round(config.watchIntervalMs / 1000)} s`;
}

function enabledPlaylists(config: AppConfig): PlaylistSettings[] {
  return config.playlists.filter((playlist) => playlist.enabled);
}

export class Service implements ServiceControl {
  private readonly hub: StatusHub;
  private readonly retryIntervalMs: number;
  private accepted: AppConfig | undefined;
  private active: AppConfig | undefined;
  private watcher: PlaylistWatcher;
  private reading: Promise<unknown> = Promise.resolve();
  private readFromFile = false;
  private wake = new AbortController();
  private syncing = false;
  private syncRequested = false;
  private randomRequested = false;
  private musicWarned = false;
  private lastFullCheckAt: number | undefined;
  private lastUpdateAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: ServiceDeps) {
    this.hub = new StatusHub(deps.logger);
    this.watcher = this.newWatcher();
    this.retryIntervalMs = deps.retryIntervalMs ?? RETRY_INTERVAL_MS;
  }

  get config(): AppConfig | undefined {
    return this.accepted;
  }

  status(): ServiceStatus {
    return this.hub.status();
  }

  onStatus(listener: (status: ServiceStatus) => void): () => void {
    return this.hub.onStatus(listener);
  }

  async applyConfig(): Promise<void> {
    const read = (): Promise<unknown> => this.readConfig();
    const result = this.reading.then(read, read);
    this.reading = result;
    const error = await result;
    if (error !== undefined) {
      throw error;
    }
  }

  syncNow(): void {
    this.syncRequested = true;
    this.wake.abort();
  }

  previewRemovals(next: AppConfig, signal?: AbortSignal): Promise<readonly RemovalPreview[]> {
    return previewRemovals(this.accepted, next, this.deps, signal);
  }

  async run(signal: AbortSignal): Promise<void> {
    const stop = (): void => {
      this.hub.setPhase("stopping");
      this.wake.abort();
    };
    signal.addEventListener("abort", stop, { once: true });
    while (!signal.aborted) {
      try {
        await this.turn(signal);
      } catch (error) {
        if (signal.aborted) {
          break;
        }
        this.deps.logger.error(`Unexpected error, trying again in ${Math.round(this.retryIntervalMs / 1000)} s: ${errorMessage(error)}`);
        await this.sleep(this.retryIntervalMs);
      }
    }
  }

  private wantedMode(target: SyncTarget): SyncMode | undefined {
    const next = this.accepted;
    if (next === undefined || next.dryRun) {
      return undefined;
    }
    const folder = sanitizeSegment(target.name);
    const listed = next.playlists.find(
      (playlist) => playlist.enabled && playlist.playlistId === target.playlistId && sanitizeSegment(playlist.name) === folder,
    );
    if (listed !== undefined) {
      return listed.mode;
    }
    const isRandom = target.maxTracks !== undefined && next.random.enabled && sanitizeSegment(next.random.name) === folder;
    return isRandom ? next.random.mode : undefined;
  }

  private newWatcher(): PlaylistWatcher {
    return new PlaylistWatcher(this.deps.source, this.deps.logger, this.hub);
  }

  private async sleep(ms: number): Promise<void> {
    const { signal } = this.wake;
    try {
      await abortableSleep(ms, signal);
    } catch (error) {
      if (!signal.aborted) {
        throw error;
      }
    }
  }

  private async reload(): Promise<void> {
    try {
      await this.applyConfig();
    } catch (error) {
      this.deps.logger.debug(`Configuration not applied: ${errorMessage(error)}`);
    }
  }

  private async readConfig(): Promise<unknown> {
    let next: AppConfig;
    try {
      const stored = await this.deps.store.read();
      if (!stored.exists && this.readFromFile) {
        throw new ConfigError(`"${this.deps.store.path}" is missing`);
      }
      next = parseConfig(stored.raw);
      this.readFromFile = stored.exists;
    } catch (error) {
      const message = errorMessage(error);
      if (message !== this.hub.status().configError) {
        this.deps.logger.error(
          `Configuration error: ${message} - ${this.accepted === undefined ? "waiting for it to be fixed" : "keeping the previous configuration"}`,
        );
      }
      this.hub.setConfigError(message);
      return error;
    }
    this.hub.setConfigError(undefined);
    if (JSON.stringify(next) !== JSON.stringify(this.accepted)) {
      this.accepted = next;
      this.syncNow();
      if (!this.syncing) {
        this.activate();
      }
    }
    return undefined;
  }

  private activate(): void {
    const next = this.accepted;
    const previous = this.active;
    if (next === undefined || next === previous) {
      return;
    }
    this.active = next;
    configureLogger({ level: next.logLevel, timezone: next.timezone });
    if (previous !== undefined) {
      this.deps.logger.info("Configuration changed, applying it now");
    }
    this.describeConfig(next);
    const randomChanged = previous !== undefined && JSON.stringify(previous.random) !== JSON.stringify(next.random);
    this.randomRequested = next.random.enabled && (this.randomRequested || randomChanged);
    this.watcher = this.newWatcher();
    this.hub.setConfig(next);
    this.hub.setFullCheck(this.lastFullCheckAt, this.nextFullCheckAt());
  }

  private nextFullCheckAt(): number | undefined {
    return this.lastFullCheckAt === undefined || this.active === undefined
      ? undefined
      : this.lastFullCheckAt + this.active.syncIntervalMs;
  }

  private isFullCheckDue(): boolean {
    return Date.now() >= (this.nextFullCheckAt() ?? 0);
  }

  private async turn(signal: AbortSignal): Promise<void> {
    this.wake = new AbortController();
    const { logger } = this.deps;
    const musicReady = await this.deps.isMusicReady();
    if (this.isFullCheckDue()) {
      await this.reload();
    }
    if (signal.aborted) {
      return;
    }
    this.activate();
    const config = this.active;

    if (!musicReady) {
      if (!this.musicWarned) {
        this.musicWarned = true;
        logger.error(MUSIC_NOT_MOUNTED);
      }
      await this.idle("no-music-folder");
      return;
    }
    if (config === undefined || (enabledPlaylists(config).length === 0 && !config.random.enabled)) {
      await this.idle("waiting-for-playlists");
      return;
    }
    if (this.isFullCheckDue() || this.randomRequested) {
      this.syncRequested = false;
      this.randomRequested = false;
      await this.synchronize(config, signal);
      if (!signal.aborted) {
        this.lastFullCheckAt = Date.now();
        this.hub.setFullCheck(this.lastFullCheckAt, this.nextFullCheckAt());
        logger.info(`Next full check in ${Math.round(config.syncIntervalMs / 60_000)} min, ${describeWatch(config)}`);
      }
      return;
    }
    if (this.syncRequested) {
      this.syncRequested = false;
      await this.synchronize(config, signal, enabledPlaylists(config));
      return;
    }
    await this.watch(config, signal);
  }

  private async idle(phase: ServicePhase): Promise<void> {
    if (phase !== this.hub.status().phase && phase === "waiting-for-playlists") {
      this.deps.logger.info("There is nothing to synchronize yet, waiting for playlists in the configuration");
    }
    this.hub.setPhase(phase);
    await this.sleep(this.retryIntervalMs);
    if (!this.wake.signal.aborted) {
      await this.reload();
    }
  }

  private async watch(config: AppConfig, signal: AbortSignal): Promise<void> {
    const { signal: woken } = this.wake;
    this.hub.setPhase("watching");
    try {
      await watchPlaylists(
        config,
        this.watcher,
        async (changed) => {
          if (woken.aborted) {
            return;
          }
          await this.synchronize(config, signal, changed);
          this.hub.setPhase("watching");
        },
        this.nextFullCheckAt() ?? 0,
        woken,
      );
    } catch (error) {
      if (!woken.aborted) {
        throw error;
      }
    }
  }

  private async synchronize(config: AppConfig, signal: AbortSignal, only?: readonly PlaylistSettings[]): Promise<void> {
    const { logger } = this.deps;
    this.syncing = true;
    this.hub.setPhase("syncing");
    try {
      if (!config.dryRun && Date.now() - this.lastUpdateAt >= UPDATE_INTERVAL_MS) {
        this.lastUpdateAt = Date.now();
        await this.deps.updateDownloader(signal);
      }
      if (signal.aborted) {
        return;
      }
      const summary = await runCycle(config, { ...this.deps, reporter: this.hub, wantedMode: (target) => this.wantedMode(target) }, signal, only);
      this.watcher.record(summary.playlists);
      logger.info(describeCycle(summary, config.dryRun));
    } catch (error) {
      if (!signal.aborted) {
        logger.error(`Cycle crashed unexpectedly: ${errorMessage(error)}`);
      }
    } finally {
      this.syncing = false;
    }
  }

  private describeConfig(config: AppConfig): void {
    const { logger } = this.deps;
    logger.info(
      `Settings: full check every ${Math.round(config.syncIntervalMs / 60_000)} min, ${describeWatch(config)}, concurrency ${config.concurrency}, ` +
        `log ${config.logLevel}, quality ${config.audioQuality}, strict matching ${config.matching.strict}` +
        (config.dryRun ? ", DRY RUN (nothing is written)" : ""),
    );
    for (const playlist of config.playlists) {
      logger.info(`Playlist: ${playlist.name} [${playlist.mode}] ${playlist.url}${playlist.enabled ? "" : " (paused)"}`);
    }
    if (config.random.enabled) {
      logger.info(`Random playlist: ${config.random.name} [${config.random.mode}], up to ${config.random.maxTracks} tracks`);
    }
  }
}
