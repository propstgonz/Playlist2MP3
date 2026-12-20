import type { PlaylistOrigin, TrackStage } from "../types/index.js";

export type ServicePhase = "starting" | "syncing" | "watching" | "waiting-for-playlists" | "no-music-folder" | "stopping";

export interface TrackFailure {
  readonly trackId: string;
  readonly label: string;
  readonly stage: TrackStage;
  readonly reason: string;
  readonly at: number;
}

export interface TrackActivity {
  readonly playlist: string;
  readonly trackId: string;
  readonly label: string;
  readonly startedAt: number;
}

export interface PlaylistStatus {
  readonly name: string;
  readonly playlistId: string;
  readonly syncing: boolean;
  readonly origin: PlaylistOrigin | undefined;
  readonly total: number | undefined;
  readonly unavailable: number | undefined;
  readonly pending: number;
  readonly checkedAt: number | undefined;
  readonly syncedAt: number | undefined;
  readonly removalsHeld: boolean;
  readonly error: string | undefined;
  readonly failures: readonly TrackFailure[];
}

export interface RecentEvent {
  readonly at: number;
  readonly kind: "downloaded" | "removed" | "renamed" | "failed" | "error";
  readonly playlist: string;
  readonly text: string;
}

export interface ServiceStatus {
  readonly phase: ServicePhase;
  readonly dryRun: boolean;
  readonly configError: string | undefined;
  readonly lastFullCheckAt: number | undefined;
  readonly nextFullCheckAt: number | undefined;
  readonly playlists: readonly PlaylistStatus[];
  readonly active: readonly TrackActivity[];
  readonly recent: readonly RecentEvent[];
}

export interface SyncReporter {
  playlistStarted(name: string, playlistId: string): void;
  playlistRead(
    name: string,
    read: {
      readonly origin: PlaylistOrigin;
      readonly total: number;
      readonly unavailable: number;
      readonly pending: number;
      readonly removalsHeld: boolean;
    },
  ): void;
  trackStarted(playlist: string, track: { readonly trackId: string; readonly label: string }): void;
  trackFinished(playlist: string, trackId: string, failure?: Omit<TrackFailure, "trackId" | "at">): void;
  fileChanged(playlist: string, kind: "downloaded" | "removed" | "renamed", text: string): void;
  playlistFinished(name: string, error?: string): void;
  playlistChecked(name: string, error?: string): void;
}
