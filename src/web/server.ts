import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIPv4 } from "node:net";
import { ConfigConflictError } from "../config/store.js";
import { CONFIG_DEFAULTS, CONFIG_OPTIONS, ConfigError, extractPlaylistId, parseConfig } from "../config/schema.js";
import { loadManifest } from "../filesystem/manifest.js";
import { fileInDir, playlistDir, sanitizeSegment } from "../filesystem/paths.js";
import type { AppConfig } from "../types/index.js";
import { errorMessage } from "../utils/logger.js";
import type { AppState, AppliedSettings, AuthView, JsonObject, SaveResponse, StartSetting } from "./api.js";
import { IMMUTABLE_PREFIX, loadAssets, sendAsset, type Assets } from "./assets.js";
import { WebAuth } from "./auth.js";
import { PlaylistNotAccessibleError, type WebDeps } from "./deps.js";
import { EventStream } from "./events.js";
import {
  assertJsonContent,
  assertSameOrigin,
  HttpError,
  isJsonObject,
  isLocalHost,
  isPrivateNetworkHost,
  readJsonObject,
  requiredText,
  sendEmpty,
  sendError,
  sendJson,
  sendRedirect,
  setSecurityHeaders,
} from "./http.js";

const SIGN_IN_PAGE = "/acceso";
const PARTIALS_PREFIX = "/partials/";
const COVER_PATH = /^\/covers\/([0-9A-Za-z]{22})\.jpg$/;
const DAMAGED_CONFIG = "config.json has a mistake and could not be read. The previous settings keep working until it is fixed.";
const CLOSE_GRACE_MS = 1_000;
const MAX_CONNECTIONS = 256;

export interface WebServer {
  readonly port: number;
  close(): Promise<void>;
}

interface Exchange {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly query: URLSearchParams;
  readonly session: string | undefined;
  readonly authorized: boolean;
  readonly signal: AbortSignal;
}

interface Route {
  readonly open?: boolean;
  handle(exchange: Exchange): Promise<void> | void;
}

function startSettings(config: AppConfig, applied: AppliedSettings | undefined): StartSetting[] {
  const pending: StartSetting[] = [];
  if (applied === undefined || config.musicDir !== applied.musicDir) {
    pending.push("musicDir");
  }
  if (!config.web.enabled) {
    pending.push("web.enabled");
  }
  if (config.web.port !== applied?.port) {
    pending.push("web.port");
  }
  if (config.web.lan !== applied?.lan) {
    pending.push("web.lan");
  }
  return pending;
}

function toHttpError(error: unknown): HttpError | undefined {
  if (error instanceof HttpError) {
    return error;
  }
  if (error instanceof ConfigError) {
    return new HttpError(422, "invalid-config", error.message, error.path === undefined ? {} : { path: error.path });
  }
  if (error instanceof ConfigConflictError) {
    return new HttpError(409, "conflict", "The configuration changed since this page loaded it. Reload and try again.");
  }
  return undefined;
}

class WebApp {
  readonly auth: WebAuth;
  readonly events: EventStream;
  private readonly lan: boolean;
  private readonly routes: ReadonlyMap<string, Route>;

  constructor(
    private readonly deps: WebDeps,
    private readonly assets: Assets,
    loopbackOnly: boolean,
    private readonly listeningPort: () => number,
  ) {
    this.lan = deps.applied?.lan ?? !loopbackOnly;
    this.auth = new WebAuth(deps.passwords, deps.log, () => this.events.dropInactive());
    this.events = new EventStream(deps.service, (session) => this.isAuthorized(session));
    this.routes = new Map<string, Route>([
      ["GET /api/state", { open: true, handle: (exchange) => this.sendState(exchange) }],
      ["GET /api/events", { handle: ({ response, session }) => this.events.open(response, session) }],
      ["PUT /api/config", { handle: (exchange) => this.saveConfig(exchange) }],
      ["POST /api/playlists/inspect", { handle: (exchange) => this.inspect(exchange) }],
      ["POST /api/sync", { handle: (exchange) => this.syncNow(exchange) }],
      ...(this.lan ? this.passwordRoutes() : []),
    ]);
  }

  async start(): Promise<void> {
    if (this.lan) {
      await this.auth.start();
    }
  }

  async respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    setSecurityHeaders(response);
    try {
      await this.dispatch(request, response);
    } catch (error) {
      const known = toHttpError(error);
      if (known === undefined) {
        this.deps.log.error(`Web request failed (${request.method} ${request.url?.split("?")[0]}): ${errorMessage(error)}`);
      }
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (known?.status === 413) {
        response.setHeader("Connection", "close");
      }
      sendError(response, known ?? new HttpError(500, "internal", "Something went wrong. Look at the logs for details."));
    }
  }

  private async dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const host = (request.headers.host ?? "").toLowerCase();
    if (!(this.lan ? isPrivateNetworkHost(host) : isLocalHost(host))) {
      throw new HttpError(403, "bad-request", `Open this page at ${this.publicAddress()}`);
    }
    const target = request.url ?? "";
    if (!target.startsWith("/")) {
      throw new HttpError(400, "bad-request", "Bad request");
    }
    const queryAt = target.indexOf("?");
    const path = queryAt === -1 ? target : target.slice(0, queryAt);
    const reads = request.method === "GET" || request.method === "HEAD";
    const isApi = path.startsWith("/api/");
    if (!this.lan && reads && !isApi && host.startsWith("localhost")) {
      sendRedirect(response, `http://127.0.0.1${host.slice("localhost".length)}${path}`);
      return;
    }
    const isPartial = path.startsWith(PARTIALS_PREFIX);
    if (isApi || isPartial || !reads) {
      assertSameOrigin(request, host);
    }
    const session = this.lan ? this.auth.sessionOf(request) : undefined;
    const authorized = this.isAuthorized(session);
    if (reads && !isApi) {
      await this.read(request, response, path, isPartial, authorized);
      return;
    }
    const route = this.routes.get(`${request.method} ${path}`);
    if (!authorized && isApi && route?.open !== true) {
      throw new HttpError(401, "sign-in", "Sign in first");
    }
    if (route === undefined) {
      throw new HttpError(404, "not-found", "Not found");
    }
    assertJsonContent(request);
    const gone = new AbortController();
    response.on("close", () => gone.abort());
    const query = new URLSearchParams(queryAt === -1 ? "" : target.slice(queryAt));
    await route.handle({ request, response, query, session, authorized, signal: gone.signal });
  }

  private async read(
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    isPartial: boolean,
    authorized: boolean,
  ): Promise<void> {
    const open = path === SIGN_IN_PAGE || path === `${SIGN_IN_PAGE}/` || path.startsWith(IMMUTABLE_PREFIX);
    if (!authorized && !open) {
      if (isPartial || COVER_PATH.test(path)) {
        throw new HttpError(401, "sign-in", "Sign in first");
      }
      sendRedirect(response, SIGN_IN_PAGE, 303);
      return;
    }
    const cover = COVER_PATH.exec(path)?.[1];
    if (cover !== undefined || path.startsWith("/covers/")) {
      await this.sendCover(response, cover);
      return;
    }
    const asset = this.assets.get(path);
    if (asset !== undefined) {
      sendAsset(request, response, path, asset);
      return;
    }
    if (path.startsWith(IMMUTABLE_PREFIX)) {
      throw new HttpError(404, "not-found", "Not found");
    }
    const panel = await this.panelState(authorized);
    await this.deps.pages(
      request,
      response,
      () => sendError(response, new HttpError(404, "not-found", "Not found")),
      { panel: { auth: panel.auth, lan: this.lan, state: panel.state } },
    );
  }

  private async sendCover(response: ServerResponse, playlistId: string | undefined): Promise<void> {
    const file = playlistId === undefined ? undefined : await this.coverFile(playlistId);
    const image = file === undefined ? undefined : await readFile(file).catch(() => undefined);
    if (image === undefined) {
      throw new HttpError(404, "not-found", "Not found");
    }
    response.setHeader("Cache-Control", "no-cache");
    response.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": image.length });
    response.end(image);
  }

  private async coverFile(playlistId: string): Promise<string | undefined> {
    let config: AppConfig;
    try {
      config = parseConfig((await this.deps.config.read()).raw);
    } catch (error) {
      if (error instanceof ConfigError) {
        return undefined;
      }
      throw error;
    }
    const playlist = config.playlists.find((item) => item.playlistId === playlistId);
    if (playlist === undefined) {
      return undefined;
    }
    const dir = playlistDir(this.deps.musicDir, playlist.name);
    if ((await loadManifest(dir, false)).cover === undefined) {
      return undefined;
    }
    return fileInDir(dir, `${sanitizeSegment(playlist.name)}.jpg`);
  }

  private isAuthorized(session: string | undefined): boolean {
    return !this.lan || (session !== undefined && this.auth.isActive(session));
  }

  private publicPort(): number {
    return this.deps.applied?.port ?? this.listeningPort();
  }

  private publicAddress(): string {
    return `http://127.0.0.1:${this.publicPort()}`;
  }

  private passwordRoutes(): [string, Route][] {
    const signIn = (response: ServerResponse, cookies: readonly string[]): void => {
      response.setHeader("Set-Cookie", cookies);
      sendEmpty(response, 204);
    };
    return [
      [
        "POST /api/auth/setup",
        {
          open: true,
          handle: async ({ request, response, session }) => {
            const body = await readJsonObject(request);
            const code = session === undefined ? requiredText(body, "code") : "";
            signIn(response, await this.auth.setup(request, code, requiredText(body, "password")));
          },
        },
      ],
      [
        "POST /api/auth/login",
        {
          open: true,
          handle: async ({ request, response }) => {
            const body = await readJsonObject(request);
            signIn(response, await this.auth.login(request, requiredText(body, "password")));
          },
        },
      ],
      [
        "POST /api/auth/logout",
        { open: true, handle: ({ response, session }) => signIn(response, this.auth.logout(session)) },
      ],
    ];
  }

  private async sendState({ response, authorized }: Exchange): Promise<void> {
    const { auth, state } = await this.panelState(authorized);
    sendJson(response, 200, state ?? ({ auth } satisfies Pick<AppState, "auth">));
  }

  private async panelState(authorized: boolean): Promise<{ readonly auth: AuthView; readonly state: AppState | undefined }> {
    const auth: AuthView = {
      required: this.lan,
      passwordSet: this.lan && (await this.auth.hasPassword()),
      signedIn: authorized,
    };
    if (!authorized) {
      return { auth, state: undefined };
    }
    const { raw, etag, damaged } = await this.deps.config.read();
    const status = this.deps.service.status();
    const state: AppState = {
      auth,
      config: raw,
      etag,
      defaults: CONFIG_DEFAULTS,
      options: CONFIG_OPTIONS,
      applied: this.deps.applied,
      needsStart: this.startSettingsOf(raw),
      status: damaged === undefined || status.configError !== undefined ? status : { ...status, configError: DAMAGED_CONFIG },
    };
    return { auth, state };
  }

  private startSettingsOf(raw: JsonObject): StartSetting[] {
    try {
      return startSettings(parseConfig(raw), this.deps.applied);
    } catch (error) {
      if (error instanceof ConfigError) {
        return [];
      }
      throw error;
    }
  }

  private async saveConfig({ request, response, signal }: Exchange): Promise<void> {
    const body = await readJsonObject(request);
    const raw = body["config"];
    const etag = requiredText(body, "etag");
    if (!isJsonObject(raw)) {
      throw new HttpError(400, "bad-request", '"config" must be an object');
    }
    const config = parseConfig(raw);
    this.assertMusicDir(config.musicDir);
    const current = await this.deps.config.read();
    if (current.damaged === "empty") {
      throw new HttpError(
        409,
        "invalid-config",
        "config.json has a mistake and could not be read, so saving here could lose your playlists. Fix the file by hand and reload this page.",
      );
    }
    if (current.etag !== etag) {
      throw new ConfigConflictError("config.json");
    }
    if (body["confirmRemovals"] !== true) {
      const removals = (await this.deps.service.previewRemovals(config, signal)).filter(
        (preview) => preview.unknown || preview.files.length > 0,
      );
      if (removals.length > 0) {
        throw new HttpError(428, "confirm-removals", "Saving this deletes downloaded songs", { removals });
      }
    }
    const saved: SaveResponse = {
      etag: await this.writeConfig(raw, etag),
      needsStart: startSettings(config, this.deps.applied),
    };
    sendJson(response, 200, saved);
  }

  private async writeConfig(raw: JsonObject, etag: string): Promise<string> {
    const saved = await this.deps.config.write(raw, etag);
    this.events.configSaved(saved);
    try {
      await this.deps.service.applyConfig();
    } catch (error) {
      this.deps.log.error(`The configuration was saved but could not be applied yet: ${errorMessage(error)}`);
    }
    return saved;
  }

  private assertMusicDir(musicDir: string | undefined): void {
    try {
      if (musicDir !== undefined) {
        this.deps.assertMusicDir(musicDir);
      }
    } catch (error) {
      throw new ConfigError(errorMessage(error), "musicDir");
    }
  }

  private async inspect({ request, response, signal }: Exchange): Promise<void> {
    const playlistId = extractPlaylistId(requiredText(await readJsonObject(request), "url"));
    if (playlistId === undefined) {
      throw new HttpError(400, "bad-request", "That is not a Spotify playlist link");
    }
    try {
      sendJson(response, 200, await this.deps.inspect(playlistId, signal));
    } catch (error) {
      if (error instanceof PlaylistNotAccessibleError) {
        throw new HttpError(
          404,
          "not-accessible",
          "The playlist does not exist or is private. Make it public in Spotify and paste the link again.",
        );
      }
      this.deps.log.warn(`Spotify could not be read for the web: ${errorMessage(error)}`);
      throw new HttpError(502, "spotify-unavailable", "Spotify did not answer. Try again in a moment.");
    }
  }

  private async syncNow({ response }: Exchange): Promise<void> {
    try {
      await this.deps.service.applyConfig();
    } catch (error) {
      this.deps.log.warn(`The configuration could not be read again: ${errorMessage(error)}`);
    }
    this.deps.service.syncNow();
    sendEmpty(response, 202);
  }
}

export async function startWebServer(
  deps: WebDeps,
  { host, port }: { readonly host: string; readonly port: number },
): Promise<WebServer | undefined> {
  const { log } = deps;
  let listeningPort = port;
  let app: WebApp | undefined;
  const server = createServer(
    { headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 5_000 },
    (request, response) => {
      void app?.respond(request, response);
    },
  );
  server.maxConnections = MAX_CONNECTIONS;
  try {
    const assets = await loadAssets(deps.staticDir);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    listeningPort = typeof address === "object" && address !== null ? address.port : port;
    server.on("error", (error) => log.error(`Web server error: ${errorMessage(error)}`));
    app = new WebApp(deps, assets, isIPv4(host) && host.startsWith("127."), () => listeningPort);
    await app.start();
  } catch (error) {
    app?.events.close();
    server.close();
    log.error(`The web could not start on port ${port}: ${errorMessage(error)}. Synchronization continues without it.`);
    return undefined;
  }
  const { events } = app;
  return {
    port: listeningPort,
    close: () =>
      new Promise((resolve) => {
        const force = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
        server.close(() => {
          clearTimeout(force);
          resolve();
        });
        events.close();
      }),
  };
}
