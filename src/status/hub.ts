import type { AppConfig, PlaylistOrigin } from "../types/index.js";
import { errorMessage, type Logger } from "../utils/logger.js";
import type {
  PlaylistStatus,
  RecentEvent,
  ServicePhase,
  ServiceStatus,
  SyncReporter,
  TrackActivity,
  TrackFailure,
} from "./types.js";

const MAX_RECENT = 50;
const MAX_FAILURES = 200;

interface Entry extends PlaylistStatus {
  readonly syncError: string | undefined;
  readonly checkError: string | undefined;
}

function newEntry(name: string, playlistId: string): Entry {
  return {
    name,
    playlistId,
    syncing: false,
    origin: undefined,
    total: undefined,
    unavailable: undefined,
    pending: 0,
    checkedAt: undefined,
    syncedAt: undefined,
    removalsHeld: false,
    error: undefined,
    failures: [],
    syncError: undefined,
    checkError: undefined,
  };
}

export class StatusHub implements SyncReporter {
  private readonly listeners = new Set<(status: ServiceStatus) => void>();
  private playlists = new Map<string, Entry>();
  private active: readonly TrackActivity[] = [];
  private recent: readonly RecentEvent[] = [];
  private service: Omit<ServiceStatus, "playlists" | "active" | "recent"> = {
    phase: "starting",
    dryRun: false,
    configError: undefined,
    lastFullCheckAt: undefined,
    nextFullCheckAt: undefined,
  };

  constructor(private readonly logger: Logger) {}

  status(): ServiceStatus {
    const playlists = [...this.playlists.values()].map(({ syncError, checkError, ...entry }) => ({
      ...entry,
      error: syncError ?? checkError,
    }));
    return { ...this.service, playlists, active: this.active, recent: this.recent };
  }

  onStatus(listener: (status: ServiceStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setPhase(phase: ServicePhase): void {
    if (this.service.phase !== phase && this.service.phase !== "stopping") {
      this.setService({ phase });
    }
  }

  setConfigError(configError: string | undefined): void {
    if (this.service.configError !== configError) {
      this.setService({ configError });
    }
  }

  setFullCheck(lastFullCheckAt: number | undefined, nextFullCheckAt: number | undefined): void {
    this.setService({ lastFullCheckAt, nextFullCheckAt });
  }

  setConfig(config: AppConfig): void {
    const next = new Map<string, Entry>();
    for (const { name, playlistId } of config.playlists) {
      const known = this.playlists.get(name);
      next.set(name, known?.playlistId === playlistId ? known : newEntry(name, playlistId));
    }
    const random = config.random.enabled && !next.has(config.random.name) ? this.playlists.get(config.random.name) : undefined;
    if (random !== undefined) {
      next.set(random.name, random);
    }
    this.playlists = next;
    this.setService({ dryRun: config.dryRun });
  }

  playlistStarted(name: string, playlistId: string): void {
    const known = this.playlists.get(name);
    const entry = known?.playlistId === playlistId ? known : newEntry(name, playlistId);
    this.playlists.set(name, { ...entry, syncing: true });
    this.notify();
  }

  playlistRead(
    name: string,
    read: {
      readonly origin: PlaylistOrigin;
      readonly total: number;
      readonly unavailable: number;
      readonly pending: number;
      readonly removalsHeld: boolean;
    },
  ): void {
    const { origin, total, unavailable, pending, removalsHeld } = read;
    this.update(name, { origin, total, unavailable, pending, removalsHeld, checkedAt: Date.now(), checkError: undefined, failures: [] });
  }

  trackStarted(playlist: string, track: { readonly trackId: string; readonly label: string }): void {
    this.active = [...this.active, { playlist, trackId: track.trackId, label: track.label, startedAt: Date.now() }];
    this.notify();
  }

  trackFinished(playlist: string, trackId: string, failure?: Omit<TrackFailure, "trackId" | "at">): void {
    this.active = this.active.filter((track) => track.playlist !== playlist || track.trackId !== trackId);
    const entry = this.playlists.get(playlist);
    const failures = entry?.failures ?? [];
    if (failure !== undefined) {
      this.remember("failed", playlist, `${failure.label}: ${failure.reason}`);
    }
    this.update(playlist, {
      pending: Math.max(0, (entry?.pending ?? 0) - 1),
      failures:
        failure === undefined
          ? failures
          : [...failures, { trackId, label: failure.label, stage: failure.stage, reason: failure.reason, at: Date.now() }].slice(-MAX_FAILURES),
    });
  }

  fileChanged(playlist: string, kind: "downloaded" | "removed" | "renamed", text: string): void {
    this.remember(kind, playlist, text);
    this.notify();
  }

  playlistFinished(name: string, error?: string): void {
    this.active = this.active.filter((track) => track.playlist !== name);
    if (error !== undefined) {
      this.remember("error", name, error);
    }
    this.update(name, { syncing: false, syncError: error, ...(error === undefined ? { syncedAt: Date.now() } : {}) });
  }

  playlistChecked(name: string, error?: string): void {
    this.update(name, { checkError: error, ...(error === undefined ? { checkedAt: Date.now() } : {}) });
  }

  private remember(kind: RecentEvent["kind"], playlist: string, text: string): void {
    this.recent = [{ at: Date.now(), kind, playlist, text }, ...this.recent].slice(0, MAX_RECENT);
  }

  private setService(change: Partial<typeof this.service>): void {
    this.service = { ...this.service, ...change };
    this.notify();
  }

  private update(name: string, change: Partial<Entry>): void {
    const entry = this.playlists.get(name);
    if (entry !== undefined) {
      this.playlists.set(name, { ...entry, ...change });
    }
    this.notify();
  }

  private notify(): void {
    if (this.listeners.size === 0) {
      return;
    }
    const status = this.status();
    for (const listener of [...this.listeners]) {
      try {
        listener(status);
      } catch (error) {
        this.logger.warn(`A status listener failed: ${errorMessage(error)}`);
      }
    }
  }
}
