import { access } from "node:fs/promises";
import { errorMessage, type Logger } from "../utils/logger.js";
import { runCommand } from "../utils/process.js";
import type { CommandRunner } from "../resolver/search.js";

export const YTDLP_PIP = "/opt/yt-dlp/bin/pip";
export const UPDATE_INTERVAL_MS = 86_400_000;
const UPDATE_TIMEOUT_MS = 300_000;
const VERSION_TIMEOUT_MS = 30_000;

export interface UpdaterDeps {
  readonly pip: string;
  readonly runPip: CommandRunner;
  readonly runYtDlp: CommandRunner;
}

const DEFAULT_DEPS: UpdaterDeps = {
  pip: YTDLP_PIP,
  runPip: (args, options) => runCommand(YTDLP_PIP, args, options),
  runYtDlp: (args, options) => runCommand("yt-dlp", args, options),
};

export async function updateYtDlp(logger: Logger, signal?: AbortSignal, deps: UpdaterDeps = DEFAULT_DEPS): Promise<void> {
  try {
    await access(deps.pip);
  } catch (error) {
    logger.debug(`Automatic yt-dlp update not available here (${errorMessage(error)})`);
    return;
  }
  try {
    const version = async (): Promise<string> =>
      (await deps.runYtDlp(["--version"], { timeoutMs: VERSION_TIMEOUT_MS, signal })).trim();
    const before = await version().catch((error: unknown) => {
      logger.warn(`The installed yt-dlp does not run, reinstalling it: ${errorMessage(error)}`);
      return undefined;
    });
    await deps.runPip(
      [
        "install",
        before === undefined ? "--ignore-installed" : "--upgrade",
        "--quiet",
        "--no-cache-dir",
        "--disable-pip-version-check",
        "--timeout",
        "15",
        "--retries",
        "1",
        "yt-dlp[default]",
      ],
      { timeoutMs: UPDATE_TIMEOUT_MS, signal },
    );
    const after = await version();
    if (before === undefined) {
      logger.info(`yt-dlp ${after} reinstalled`);
    } else if (after !== before) {
      logger.info(`yt-dlp updated ${before} -> ${after}`);
    } else {
      logger.info(`yt-dlp ${after}, no newer version found`);
    }
  } catch (error) {
    if (signal?.aborted) {
      return;
    }
    logger.warn(`Could not update yt-dlp, keeping the installed version: ${errorMessage(error)}`);
  }
}
