import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runtimePaths } from "./config/load.js";
import { ConfigStore } from "./config/store.js";
import { createPipelineOps } from "./downloader/pipeline.js";
import { updateYtDlp } from "./downloader/updater.js";
import { SpotifyClient } from "./playlist/spotify.js";
import { Service } from "./service.js";
import { APPLIED_VARIABLE } from "./setup/compose.js";
import { isMusicMounted } from "./setup/mount.js";
import { errorMessage, rootLogger } from "./utils/logger.js";
import { WebSecrets } from "./web/secrets.js";
import { startWebServer, type WebServer } from "./web/server.js";
import { loadPages, parseApplied, webDeps } from "./web/wiring.js";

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

  const store = new ConfigStore(paths.configFile);
  const source = new SpotifyClient({ logger: rootLogger.child("spotify") });
  const service = new Service({
    store,
    source,
    ops: createPipelineOps(),
    musicDir: paths.musicDir,
    tempDir: workDir,
    logger: rootLogger,
    isMusicReady: () => isMusicMounted(paths.musicDir),
    updateDownloader: (signal) => updateYtDlp(rootLogger.child("yt-dlp"), signal),
  });
  try {
    await service.applyConfig();
  } catch (error) {
    rootLogger.debug(`Configuration not applied at start: ${errorMessage(error)}`);
  }
  async function startWeb(): Promise<WebServer | undefined> {
    const log = rootLogger.child("web");
    const pages = await loadPages(join(paths.webDir, "server", "entry.mjs"), log);
    if (pages === undefined) {
      return undefined;
    }
    const applied = parseApplied(process.env[APPLIED_VARIABLE]);
    const server = await startWebServer(
      webDeps({
        applied,
        staticDir: join(paths.webDir, "client"),
        musicDir: paths.musicDir,
        pages,
        log,
        store,
        passwords: new WebSecrets(join(dirname(paths.configFile), "secrets.json"), log),
        service,
        source,
      }),
      { host: paths.webHost, port: paths.webPort },
    );
    if (server !== undefined) {
      const port = applied?.port ?? server.port;
      rootLogger.info(
        applied?.lan === true
          ? `Settings page: open http://<IP of this computer>:${port} from any device of the local network`
          : `Settings page: http://127.0.0.1:${port} (only on this computer; from another one, use an SSH tunnel or turn on "web": { "lan": true })`,
      );
    }
    return server;
  }
  const web = service.config?.web.enabled === false ? undefined : await startWeb();
  await service.run(controller.signal);
  await web?.close();

  await rm(workDir, { recursive: true, force: true });
  rootLogger.info("Shutdown complete");
}

main().catch((error: unknown) => {
  rootLogger.error(`Fatal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exitCode = 1;
});
