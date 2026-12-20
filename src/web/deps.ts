import type { SpotifyAccount } from "../account/types.js";
import type { ServiceControl } from "../status/control.js";
import type { Logger } from "../utils/logger.js";
import type { AppliedSettings, InspectedPlaylist, JsonObject } from "./api.js";

export class ConfigConflictError extends Error {
  constructor() {
    super("The configuration changed since it was loaded");
    this.name = "ConfigConflictError";
  }
}

export class PlaylistNotAccessibleError extends Error {
  constructor() {
    super("The playlist does not exist or is private");
    this.name = "PlaylistNotAccessibleError";
  }
}

export interface ConfigAccess {
  read(): Promise<{ readonly raw: JsonObject; readonly etag: string }>;
  write(raw: JsonObject, etag: string): Promise<string>;
}

export interface PasswordStore {
  read(): Promise<{ readonly passwordHash?: string | undefined } | undefined>;
  update(value: { readonly passwordHash: string }): Promise<void>;
}

export interface WebDeps {
  readonly applied: AppliedSettings | undefined;
  readonly staticDir: string;
  readonly log: Logger;
  readonly config: ConfigAccess;
  readonly passwords: PasswordStore;
  readonly service: ServiceControl;
  readonly account: SpotifyAccount;
  assertMusicDir(musicDir: string): void;
  inspect(playlistId: string, signal: AbortSignal): Promise<InspectedPlaylist>;
}
