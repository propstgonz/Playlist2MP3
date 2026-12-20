import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIPv4 } from "node:net";
import { LoginError, type LoginProblem } from "../account/account.js";
import type { LoginResult } from "../account/types.js";
import { ConfigConflictError } from "../config/store.js";
import { CONFIG_DEFAULTS, CONFIG_OPTIONS, ConfigError, extractPlaylistId, parseConfig } from "../config/schema.js";
import type { AppConfig } from "../types/index.js";
import { errorMessage } from "../utils/logger.js";
import type { AppState, AppliedSettings, JsonObject, SaveResponse, StartSetting } from "./api.js";
import { loadAssets, sendAsset, type Assets } from "./assets.js";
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

const ACCOUNT_PLAYLISTS_MAX_AGE_MS = 60_000;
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

function parsePastedCallback(text: string): LoginResult {
  const url = URL.canParse(text.trim()) ? new URL(text.trim()) : undefined;
  if (
    url === undefined ||
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== "/callback" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new HttpError(400, "bad-request", "Paste the whole address, starting with http://127.0.0.1 and containing /callback");
  }
  return loginResult(url.searchParams);
}

function loginResult(query: URLSearchParams): LoginResult {
  return {
    code: query.get("code") ?? undefined,
    state: query.get("state") ?? undefined,
    error: query.get("error") ?? undefined,
  };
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
    this.events = new EventStream(deps.service, deps.account, (session) => this.isAuthorized(session));
    this.routes = new Map<string, Route>([
      ["GET /callback", { open: true, handle: (exchange) => this.finishLogin(exchange) }],
      ["GET /api/state", { open: true, handle: (exchange) => this.sendState(exchange) }],
      ["GET /api/events", { handle: ({ response, session }) => this.events.open(response, session) }],
      ["PUT /api/config", { handle: (exchange) => this.saveConfig(exchange) }],
      ["POST /api/playlists/inspect", { handle: (exchange) => this.inspect(exchange) }],
      ["GET /api/account/playlists", { handle: (exchange) => this.sendAccountPlaylists(exchange) }],
      ["POST /api/account/login", { handle: (exchange) => this.beginLogin(exchange) }],
      ["POST /api/account/callback", { handle: (exchange) => this.finishPastedLogin(exchange) }],
      ["DELETE /api/account", { handle: (exchange) => this.disconnectAccount(exchange) }],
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
    if (!(this.lan ? isPrivateNetworkHost(host) : isLocalHost(host, this.publicPort()))) {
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
    if (!this.lan && reads && !isApi && path !== "/callback" && host.startsWith("localhost")) {
      sendRedirect(response, `${this.publicAddress()}${path}`);
      return;
    }
    if (isApi || !reads) {
      assertSameOrigin(request, host);
    }
    const asset = reads ? this.assets.get(path) : undefined;
    if (asset !== undefined) {
      sendAsset(request, response, asset);
      return;
    }
    const session = this.lan ? this.auth.sessionOf(request) : undefined;
    const authorized = this.isAuthorized(session);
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
    const auth = {
      required: this.lan,
      passwordSet: this.lan && (await this.auth.hasPassword()),
      signedIn: authorized,
    };
    if (!authorized) {
      sendJson(response, 200, { auth } satisfies Pick<AppState, "auth">);
      return;
    }
    const { raw, etag } = await this.deps.config.read();
    const state: AppState = {
      auth,
      config: raw,
      etag,
      defaults: CONFIG_DEFAULTS,
      options: CONFIG_OPTIONS,
      applied: this.deps.applied,
      needsStart: this.startSettingsOf(raw),
      redirectUri: this.redirectUri(),
      account: this.deps.account.state(),
      status: this.deps.service.status(),
    };
    sendJson(response, 200, state);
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
    if ((await this.deps.config.read()).etag !== etag) {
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
      if (!(error instanceof PlaylistNotAccessibleError)) {
        throw this.spotifyUnavailable(error);
      }
      if (this.deps.account.state().status !== "connected") {
        throw new HttpError(409, "account-needed", "The playlist does not exist or is private. Connect Spotify to open private playlists.");
      }
      throw new HttpError(404, "not-accessible", "The playlist does not exist or your account cannot open it");
    }
  }

  private async sendAccountPlaylists({ response }: Exchange): Promise<void> {
    const { account } = this.deps;
    if (account.state().status !== "connected") {
      throw new HttpError(409, "account-needed", "Connect your Spotify account first");
    }
    try {
      sendJson(response, 200, { playlists: await account.playlists(ACCOUNT_PLAYLISTS_MAX_AGE_MS) });
    } catch (error) {
      throw this.spotifyUnavailable(error);
    }
  }

  private spotifyUnavailable(error: unknown): HttpError {
    this.deps.log.warn(`Spotify could not be read for the web: ${errorMessage(error)}`);
    const account = this.deps.account.state();
    const blockedMs = account.status === "connected" ? (account.blockedUntil ?? 0) - Date.now() : 0;
    return blockedMs > 0
      ? new HttpError(503, "spotify-unavailable", "Spotify asks to wait before more requests", {
          retryAfterSec: Math.ceil(blockedMs / 1000),
        })
      : new HttpError(502, "spotify-unavailable", "Spotify did not answer. Try again in a moment.");
  }

  private async beginLogin({ request, response }: Exchange): Promise<void> {
    const body = await readJsonObject(request);
    const { raw, etag } = await this.deps.config.read();
    const current = parseConfig(raw).spotify.clientId;
    let clientId = current;
    if (body["clientId"] !== undefined) {
      const spotify = isJsonObject(raw["spotify"]) ? raw["spotify"] : {};
      const next = { ...raw, spotify: { ...spotify, clientId: requiredText(body, "clientId").trim() } };
      clientId = parseConfig(next).spotify.clientId;
      if (clientId !== undefined && clientId !== current) {
        await this.writeConfig(next, etag);
      }
    }
    if (clientId === undefined) {
      throw new ConfigError("Enter the Client ID of your Spotify app", "spotify.clientId");
    }
    sendJson(response, 200, this.deps.account.beginLogin(clientId, this.redirectUri()));
  }

  private redirectUri(): string {
    return `${this.publicAddress()}/callback`;
  }

  private async completeLogin(result: LoginResult): Promise<LoginProblem | undefined> {
    try {
      await this.deps.account.completeLogin(result);
      return undefined;
    } catch (error) {
      const secrets = [result.code, result.state].filter((value) => value !== undefined && value !== "");
      const reason = secrets.reduce<string>((text, secret) => text.replaceAll(secret ?? "", "***"), errorMessage(error));
      this.deps.log.warn(`The Spotify account was not connected: ${reason}`);
      return error instanceof LoginError ? error.problem : "failed";
    }
  }

  private async finishLogin({ response, query }: Exchange): Promise<void> {
    const problem = await this.completeLogin(loginResult(query));
    sendRedirect(response, problem === undefined ? "/#/account" : `/#/account?error=${problem}`);
  }

  private async finishPastedLogin({ request, response }: Exchange): Promise<void> {
    const result = parsePastedCallback(requiredText(await readJsonObject(request), "url"));
    const problem = await this.completeLogin(result);
    if (problem !== undefined) {
      throw new HttpError(400, "login-failed", "Spotify did not connect the account. Start again.", { reason: problem });
    }
    sendJson(response, 200, this.deps.account.state());
  }

  private async disconnectAccount({ response }: Exchange): Promise<void> {
    await this.deps.account.logout();
    sendEmpty(response, 204);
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
