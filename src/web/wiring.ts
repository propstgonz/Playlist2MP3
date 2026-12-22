import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ConfigStore } from "../config/store.js";
import { NotPublicError } from "../playlist/embedPage.js";
import type { SpotifyClient } from "../playlist/spotify.js";
import { hostFolder } from "../setup/compose.js";
import type { ServiceControl } from "../status/control.js";
import { errorMessage, type Logger } from "../utils/logger.js";
import type { AppliedSettings } from "./api.js";
import { PlaylistNotAccessibleError, type PageHandler, type PasswordStore, type WebDeps } from "./deps.js";
import { isJsonObject } from "./http.js";

export function parseApplied(text: string | undefined): AppliedSettings | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text ?? "null");
  } catch {
    return undefined;
  }
  if (!isJsonObject(value) || typeof value["port"] !== "number" || typeof value["lan"] !== "boolean") {
    return undefined;
  }
  const musicDir = value["musicDir"];
  return { musicDir: typeof musicDir === "string" ? musicDir : undefined, port: value["port"], lan: value["lan"] };
}

function isPageHandler(value: unknown): value is PageHandler {
  return typeof value === "function";
}

export async function loadPages(entry: string, log: Logger): Promise<PageHandler | undefined> {
  try {
    const module: unknown = await import(pathToFileURL(resolve(entry)).href);
    const handler: unknown = isJsonObject(module) ? module["handler"] : undefined;
    if (isPageHandler(handler)) {
      return handler;
    }
    log.error(`The web panel build at ${entry} exports no handler. Build it again with "npm run build:web".`);
  } catch (error) {
    log.error(
      `The web panel is not built or cannot be loaded (${entry}): ${errorMessage(error)}. ` +
        `Build it with "npm run build:web". Synchronization continues without the web.`,
    );
  }
  return undefined;
}

export interface WebParts {
  readonly applied: AppliedSettings | undefined;
  readonly staticDir: string;
  readonly musicDir: string;
  readonly pages: PageHandler;
  readonly log: Logger;
  readonly store: ConfigStore;
  readonly passwords: PasswordStore;
  readonly service: ServiceControl;
  readonly source: Pick<SpotifyClient, "inspect">;
}

export function webDeps({ store, source, ...parts }: WebParts): WebDeps {
  return {
    ...parts,
    config: { read: () => store.readForPanel(), write: (raw, etag) => store.write(raw, etag) },
    assertMusicDir: (musicDir) => {
      hostFolder(musicDir);
    },
    inspect: async (playlistId, signal) => {
      try {
        return await source.inspect(playlistId, signal);
      } catch (error) {
        throw error instanceof NotPublicError ? new PlaylistNotAccessibleError() : error;
      }
    },
  };
}
