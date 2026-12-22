import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { runtimePaths } from "./config/load.js";
import { ConfigStore } from "./config/store.js";
import { createPipelineOps } from "./downloader/pipeline.js";
import { updateYtDlp } from "./downloader/updater.js";
import { SpotifyClient } from "./playlist/spotify.js";
import { Service } from "./service.js";
import { isMusicMounted } from "./setup/mount.js";
import { rootLogger } from "./utils/logger.js";

async function main(): Promise<void> {
  const paths = runtimePaths();
  rootLogger.info(`Playlist2MP3 starting (config ${paths.configFile}, music ${paths.musicDir})`);

  const controller = new AbortController();
  const shutdown = (signalName: string): void => {
    if (!controller.signal.aborted) {
      rootLogger.info(`Received ${signalName}, stopping`);
      controller.abort();
    }
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  const workDir = join(paths.tempDir, ".playlist2mp3-work");
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });

  const service = new Service({
    store: new ConfigStore(paths.configFile),
    source: new SpotifyClient({ logger: rootLogger.child("spotify") }),
    ops: createPipelineOps(),
    musicDir: paths.musicDir,
    tempDir: workDir,
    logger: rootLogger,
    isMusicReady: () => isMusicMounted(paths.musicDir),
    updateDownloader: (signal) => updateYtDlp(rootLogger.child("yt-dlp"), signal),
  });
  await service.run(controller.signal);

  await rm(workDir, { recursive: true, force: true });
  rootLogger.info("Shutdown complete");
}

main().catch((error: unknown) => {
  rootLogger.error(`Fatal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exitCode = 1;
});
