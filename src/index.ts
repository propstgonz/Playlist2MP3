import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AppConfig, PlaylistSettings } from "./types/index.js";
import { ConfigError, loadConfig, runtimePaths } from "./config/load.js";
import { isMusicMounted, MUSIC_NOT_MOUNTED } from "./setup/mount.js";
import { abortableSleep } from "./utils/duration.js";
import { configureLogger, errorMessage, rootLogger } from "./utils/logger.js";
import { SpotifyClient } from "./playlist/spotify.js";
import { createPipelineOps } from "./downloader/pipeline.js";
import { UPDATE_INTERVAL_MS, updateYtDlp } from "./downloader/updater.js";
import { describeCycle, runCycle } from "./sync/cycle.js";
import { PlaylistWatcher, watchPlaylists } from "./sync/watch.js";

function applyLogging(config: AppConfig): void {
  configureLogger({ level: config.logLevel, timezone: config.timezone });
}

function describeWatch(config: AppConfig): string {
  return config.watchIntervalMs === undefined
    ? "not watching for changes in between"
    : `watching for playlist changes every ${Math.round(config.watchIntervalMs / 1000)} s`;
}

function describeConfig(config: AppConfig): void {
  rootLogger.info(
    `Settings: full check every ${Math.round(config.syncIntervalMs / 60_000)} min, ${describeWatch(config)}, concurrency ${config.concurrency}, ` +
      `log ${config.logLevel}, quality ${config.audioQuality}, strict matching ${config.matching.strict}` +
      (config.dryRun ? ", DRY RUN (nothing is written)" : ""),
  );
  for (const playlist of config.playlists) {
    rootLogger.info(`Playlist: ${playlist.name} [${playlist.mode}] ${playlist.url}`);
  }
  if (config.random.enabled) {
    rootLogger.info(`Random playlist: ${config.random.name} [${config.random.mode}], up to ${config.random.maxTracks} tracks`);
  }
}

function active(config: AppConfig): AppConfig {
  return { ...config, playlists: config.playlists.filter((playlist) => playlist.enabled) };
}

async function reloadConfig(path: string, previous: AppConfig): Promise<AppConfig> {
  try {
    const next = await loadConfig(path);
    applyLogging(next);
    if (JSON.stringify(next) !== JSON.stringify(previous)) {
      rootLogger.info("Configuration changed, applying it from this cycle on");
      describeConfig(next);
    }
    return next;
  } catch (error) {
    rootLogger.error(`${errorMessage(error)} - keeping the previous configuration`);
    return previous;
  }
}

async function main(): Promise<void> {
  const paths = runtimePaths();
  let config: AppConfig;
  try {
    config = await loadConfig(paths.configFile);
  } catch (error) {
    if (error instanceof ConfigError) {
      rootLogger.error(`Configuration error: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  applyLogging(config);
  rootLogger.info(`Playlist2MP3 starting (config ${paths.configFile}, music ${paths.musicDir})`);
  describeConfig(config);

  const controller = new AbortController();
  const shutdown = (signalName: string): void => {
    if (!controller.signal.aborted) {
      rootLogger.info(`Received ${signalName}, stopping`);
      controller.abort();
    }
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  if (!(await isMusicMounted(paths.musicDir))) {
    rootLogger.error(MUSIC_NOT_MOUNTED);
    while (!controller.signal.aborted) {
      await abortableSleep(config.syncIntervalMs, controller.signal).catch((error: unknown) => {
        rootLogger.debug(`Wait interrupted: ${errorMessage(error)}`);
      });
    }
    return;
  }

  const workDir = join(paths.tempDir, ".playlist2mp3-work");
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });

  const deps = {
    source: new SpotifyClient({ logger: rootLogger.child("spotify") }),
    ops: createPipelineOps(),
    musicDir: paths.musicDir,
    tempDir: workDir,
    logger: rootLogger,
  };

  let first = true;
  let lastUpdateAt = Number.NEGATIVE_INFINITY;
  const watcher = new PlaylistWatcher(deps.source, rootLogger);
  const synchronize = async (only?: readonly PlaylistSettings[]): Promise<void> => {
    if (!config.dryRun && Date.now() - lastUpdateAt >= UPDATE_INTERVAL_MS) {
      lastUpdateAt = Date.now();
      await updateYtDlp(rootLogger.child("yt-dlp"), controller.signal);
    }
    if (controller.signal.aborted) {
      return;
    }
    try {
      const summary = await runCycle(active(config), deps, controller.signal, only);
      watcher.record(summary.playlists);
      rootLogger.info(describeCycle(summary, config.dryRun));
    } catch (error) {
      if (!controller.signal.aborted) {
        rootLogger.error(`Cycle crashed unexpectedly: ${errorMessage(error)}`);
      }
    }
  };
  while (!controller.signal.aborted) {
    if (!first) {
      config = await reloadConfig(paths.configFile, config);
    }
    first = false;
    await synchronize();
    if (controller.signal.aborted) {
      break;
    }
    rootLogger.info(`Next full check in ${Math.round(config.syncIntervalMs / 60_000)} min, ${describeWatch(config)}`);
    try {
      await watchPlaylists(active(config), watcher, synchronize, Date.now() + config.syncIntervalMs, controller.signal);
    } catch (error) {
      rootLogger.debug(`Wait interrupted: ${errorMessage(error)}`);
      break;
    }
  }

  await rm(workDir, { recursive: true, force: true });
  rootLogger.info("Shutdown complete");
}

main().catch((error: unknown) => {
  rootLogger.error(`Fatal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exitCode = 1;
});
