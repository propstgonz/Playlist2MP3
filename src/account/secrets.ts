import { open, rename } from "node:fs/promises";
import { TEMP_SUFFIX, readTextIfExists, removeIfExists } from "../filesystem/files.js";
import { rootLogger, type Logger } from "../utils/logger.js";

const OWNER_ONLY = 0o600;

export interface SpotifySecret {
  readonly clientId: string;
  readonly name: string;
  readonly authorizedAt: number;
  readonly refreshToken?: string | undefined;
}

export interface WebSecret {
  readonly passwordHash: string;
}

export interface Secrets {
  readonly spotify: SpotifySecret;
  readonly web: WebSecret;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const IS_VALID: { readonly [K in keyof Secrets]: (value: Record<string, unknown>) => boolean } = {
  spotify: (value) =>
    typeof value["clientId"] === "string" &&
    typeof value["name"] === "string" &&
    typeof value["authorizedAt"] === "number" &&
    (value["refreshToken"] === undefined || typeof value["refreshToken"] === "string"),
  web: (value) => typeof value["passwordHash"] === "string",
};

function parse(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function sectionOf<K extends keyof Secrets>(all: Record<string, unknown>, section: K): Secrets[K] | undefined {
  const value = all[section];
  return isObject(value) && IS_VALID[section](value) ? (value as unknown as Secrets[K]) : undefined;
}

export class SecretsStore {
  private readonly path: string;
  private readonly logger: Logger;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(path: string, logger: Logger = rootLogger.child("secrets")) {
    this.path = path;
    this.logger = logger;
  }

  read<K extends keyof Secrets>(section: K): Promise<Secrets[K] | undefined> {
    return this.enqueue(async () => sectionOf(await this.load(), section));
  }

  update<K extends keyof Secrets>(
    section: K,
    change: (current: Secrets[K] | undefined) => Secrets[K] | undefined,
  ): Promise<Secrets[K] | undefined> {
    return this.enqueue(async () => {
      const all = await this.load();
      const current = sectionOf(all, section);
      const next = change(current);
      if (next !== current || (next === undefined && section in all)) {
        await this.save({ ...all, [section]: next });
      }
      return next;
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async load(): Promise<Record<string, unknown>> {
    const text = await readTextIfExists(this.path);
    if (text === undefined) {
      return {};
    }
    const parsed = parse(text);
    if (parsed === undefined) {
      const aside = `${this.path}.corrupt-${Date.now()}`;
      await rename(this.path, aside);
      this.logger.warn(`The secrets file was unreadable and was set aside as ${aside}. Connect the account and set the password again`);
      return {};
    }
    return parsed;
  }

  private async save(secrets: Record<string, unknown>): Promise<void> {
    const temp = `${this.path}${TEMP_SUFFIX}`;
    await removeIfExists(temp);
    try {
      const file = await open(temp, "wx", OWNER_ONLY);
      try {
        await file.writeFile(`${JSON.stringify(secrets, null, 2)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, this.path);
    } catch (error) {
      await removeIfExists(temp);
      throw error;
    }
  }
}
