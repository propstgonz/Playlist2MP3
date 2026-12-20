import { AccountRequiredError, type WebApiAccount } from "../account/account.js";
import type { SecretsStore } from "../account/secrets.js";
import type { ConfigStore } from "../config/store.js";
import type { CombinedSource } from "../playlist/combined.js";
import { NotPublicError } from "../playlist/embedPage.js";
import { hostFolder } from "../setup/compose.js";
import type { ServiceControl } from "../status/control.js";
import type { Logger } from "../utils/logger.js";
import type { AppliedSettings } from "./api.js";
import { PlaylistNotAccessibleError, type WebDeps } from "./deps.js";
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

export interface WebParts {
  readonly applied: AppliedSettings | undefined;
  readonly staticDir: string;
  readonly log: Logger;
  readonly store: ConfigStore;
  readonly secrets: SecretsStore;
  readonly service: ServiceControl;
  readonly account: WebApiAccount;
  readonly source: Pick<CombinedSource, "inspect">;
}

export function webDeps({ store, secrets, source, ...parts }: WebParts): WebDeps {
  return {
    ...parts,
    config: store,
    passwords: {
      read: () => secrets.read("web"),
      update: async (value) => {
        await secrets.update("web", () => value);
      },
    },
    assertMusicDir: (musicDir) => {
      hostFolder(musicDir);
    },
    inspect: async (playlistId, signal) => {
      try {
        return await source.inspect(playlistId, signal);
      } catch (error) {
        throw error instanceof NotPublicError || error instanceof AccountRequiredError ? new PlaylistNotAccessibleError() : error;
      }
    },
  };
}
