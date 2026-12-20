import { rename, writeFile } from "node:fs/promises";
import { readTextIfExists, removeIfExists, TEMP_SUFFIX } from "../filesystem/files.js";
import { errorMessage, type Logger } from "../utils/logger.js";
import type { PasswordStore } from "./deps.js";

const OWNER_ONLY = 0o600;

export class WebSecrets implements PasswordStore {
  constructor(
    private readonly path: string,
    private readonly log: Logger,
  ) {}

  async read(): Promise<{ readonly passwordHash: string } | undefined> {
    const text = await readTextIfExists(this.path);
    if (text === undefined) {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      this.log.warn(`${this.path} is not valid JSON (${errorMessage(error)}); the web has no password until it is created again`);
      return undefined;
    }
    const web: unknown = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "web") : undefined;
    const passwordHash: unknown = typeof web === "object" && web !== null ? Reflect.get(web, "passwordHash") : undefined;
    return typeof passwordHash === "string" ? { passwordHash } : undefined;
  }

  async update({ passwordHash }: { readonly passwordHash: string }): Promise<void> {
    const temp = `${this.path}${TEMP_SUFFIX}`;
    await removeIfExists(temp);
    try {
      await writeFile(temp, `${JSON.stringify({ web: { passwordHash } }, null, 2)}\n`, { mode: OWNER_ONLY, flag: "wx" });
      await rename(temp, this.path);
    } catch (error) {
      await removeIfExists(temp);
      throw error;
    }
  }
}
