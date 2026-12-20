import { createHash } from "node:crypto";
import { chmod, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { JsonObject } from "../web/api.js";
import { fileExists, removeIfExists, TEMP_SUFFIX } from "../filesystem/files.js";
import { errorMessage, rootLogger } from "../utils/logger.js";
import { parseConfigText } from "./load.js";
import { ConfigError, parseConfig } from "./schema.js";

export const MISSING_ETAG = "missing";

export interface StoredConfig {
  readonly exists: boolean;
  readonly raw: JsonObject;
  readonly etag: string;
}

export interface PanelConfig extends StoredConfig {
  readonly damaged?: "last-good" | "empty";
}

export class ConfigConflictError extends Error {
  constructor(path: string) {
    super(`"${path}" was changed by someone else in the meantime. Nothing was saved.`);
    this.name = "ConfigConflictError";
  }
}

function etagOf(content: Uint8Array | undefined): string {
  return content === undefined ? MISSING_ETAG : createHash("sha256").update(content).digest("hex");
}

export class ConfigStore {
  private writing: Promise<unknown> = Promise.resolve();
  private lastGood: JsonObject | undefined;

  constructor(readonly path: string) {}

  async read(): Promise<StoredConfig> {
    const content = await this.readBytes();
    const raw = content === undefined ? {} : parseConfigText(content.toString("utf8"), this.path);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new ConfigError(`${this.path}: The configuration must be a JSON object: { "playlists": [ ... ] }`, "");
    }
    this.lastGood = raw as JsonObject;
    return { exists: content !== undefined, raw: raw as JsonObject, etag: etagOf(content) };
  }

  async readForPanel(): Promise<PanelConfig> {
    try {
      return await this.read();
    } catch (error) {
      if (!(error instanceof ConfigError)) {
        throw error;
      }
      const content = await this.readBytes();
      return {
        exists: content !== undefined,
        raw: this.lastGood ?? {},
        etag: etagOf(content),
        damaged: this.lastGood === undefined ? "empty" : "last-good",
      };
    }
  }

  write(raw: JsonObject, etag: string): Promise<string> {
    const replace = (): Promise<string> => this.replace(raw, etag);
    const result = this.writing.then(replace, replace);
    this.writing = result;
    return result;
  }

  private async readBytes(): Promise<Buffer | undefined> {
    try {
      return await readFile(this.path);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return undefined;
      }
      throw new ConfigError(`Cannot read "${this.path}" (${errorMessage(error)})`);
    }
  }

  private async replace(raw: JsonObject, etag: string): Promise<string> {
    parseConfig(raw);
    const content = Buffer.from(`${JSON.stringify(raw, null, 2)}\n`);
    const temp = `${this.path}${TEMP_SUFFIX}`;
    try {
      await writeFile(temp, content);
      await this.keepAccess(temp);
      if (etagOf(await this.readBytes()) !== etag) {
        throw new ConfigConflictError(this.path);
      }
      await rename(temp, this.path);
      this.lastGood = raw;
    } catch (error) {
      await removeIfExists(temp);
      throw error;
    }
    return etagOf(content);
  }

  private async keepAccess(temp: string): Promise<void> {
    const uid = process.getuid?.();
    if (uid === undefined) {
      return;
    }
    const folder = await stat(dirname(this.path));
    const current = (await fileExists(this.path)) ? (await stat(this.path)).mode & 0o777 : 0o644;
    const shared = uid !== 0 && uid !== folder.uid ? 0o060 : 0;
    try {
      await chmod(temp, current | shared);
    } catch (error) {
      rootLogger.debug(`Could not set the permissions of "${this.path}": ${errorMessage(error)}`);
    }
  }
}
