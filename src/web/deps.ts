import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServiceControl } from "../status/control.js";
import type { Logger } from "../utils/logger.js";
import type { AppliedSettings, InspectedPlaylist, JsonObject, PanelLocals } from "./api.js";

export class PlaylistNotAccessibleError extends Error {
  constructor() {
    super("The playlist does not exist or is private");
    this.name = "PlaylistNotAccessibleError";
  }
}

export interface ConfigAccess {
  read(): Promise<{ readonly raw: JsonObject; readonly etag: string; readonly damaged?: "last-good" | "empty" }>;
  write(raw: JsonObject, etag: string): Promise<string>;
}

export interface PasswordStore {
  read(): Promise<{ readonly passwordHash?: string | undefined } | undefined>;
  update(value: { readonly passwordHash: string }): Promise<void>;
}

export type PageHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  next: () => void,
  locals: { readonly panel: PanelLocals },
) => Promise<void> | void;

export interface WebDeps {
  readonly applied: AppliedSettings | undefined;
  readonly staticDir: string;
  readonly musicDir: string;
  readonly pages: PageHandler;
  readonly log: Logger;
  readonly config: ConfigAccess;
  readonly passwords: PasswordStore;
  readonly service: ServiceControl;
  assertMusicDir(musicDir: string): void;
  inspect(playlistId: string, signal: AbortSignal): Promise<InspectedPlaylist>;
}
