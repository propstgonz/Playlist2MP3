import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { WebApiAccount } from "./account/account.js";
import { SecretsStore } from "./account/secrets.js";
import { runtimePaths } from "./config/load.js";
import { parseConfig } from "./config/schema.js";
import { ConfigStore } from "./config/store.js";
import { createPipelineOps } from "./downloader/pipeline.js";
import { updateYtDlp } from "./downloader/updater.js";
import { CombinedSource } from "./playlist/combined.js";
import { SpotifyClient } from "./playlist/spotify.js";
import { Service } from "./service.js";
import { APPLIED_VARIABLE } from "./setup/compose.js";
import { isMusicMounted } from "./setup/mount.js";
import { errorMessage, rootLogger } from "./utils/logger.js";
import { startWebServer } from "./web/server.js";
import { parseApplied, webDeps } from "./web/wiring.js";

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

  const secrets = new SecretsStore(join(dirname(paths.configFile), "secrets.json"));
  const account = await WebApiAccount.open({ secrets });
  const source = new CombinedSource(
    new SpotifyClient({ logger: rootLogger.child("spotify") }),
    account,
    () => service.config?.spotify.watchIntervalMs ?? parseConfig({}).spotify.watchIntervalMs,
  );
  const store = new ConfigStore(paths.configFile);
  const service: Service = new Service({
    store,
    source,
    ops: createPipelineOps(),
    musicDir: paths.musicDir,
    tempDir: workDir,
    logger: rootLogger,
    isMusicReady: () => isMusicMounted(paths.musicDir),
    updateDownloader: (signal) => updateYtDlp(rootLogger.child("yt-dlp"), signal),
  });
  let accountStatus = account.state().status;
  account.onChange(() => {
    const { status } = account.state();
    if (status !== accountStatus) {
      accountStatus = status;
      service.syncNow();
    }
  });
  try {
    await service.applyConfig();
  } catch (error) {
    rootLogger.debug(`Configuration not applied at start: ${errorMessage(error)}`);
  }
  const applied = parseApplied(process.env[APPLIED_VARIABLE]);
  const web =
    service.config?.web.enabled === false
      ? undefined
      : await startWebServer(
          webDeps({ applied, staticDir: paths.webDir, log: rootLogger.child("web"), store, secrets, service, account, source }),
          { host: paths.webHost, port: paths.webPort },
        );
  if (web !== undefined) {
    rootLogger.info(`Settings page: http://127.0.0.1:${applied?.port ?? web.port}`);
  }
  await service.run(controller.signal);
  await web?.close();

  await rm(workDir, { recursive: true, force: true });
  rootLogger.info("Shutdown complete");
}

main().catch((error: unknown) => {
  rootLogger.error(`Fatal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exitCode = 1;
});
