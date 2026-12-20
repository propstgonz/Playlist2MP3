import { createHash, randomBytes } from "node:crypto";
import { Semaphore } from "../utils/concurrency.js";
import { abortableSleep, withTimeout } from "../utils/duration.js";
import { errorMessage, rootLogger, type Logger } from "../utils/logger.js";
import { NonRetryableError } from "../utils/retry.js";
import type { SecretsStore, SpotifySecret } from "./secrets.js";
import type { AccountPlaylist, AccountState, LoginResult, LoginStart, SpotifyAccount } from "./types.js";

const ACCOUNTS_URL = "https://accounts.spotify.com";
const API_URL = "https://api.spotify.com/v1";
const SCOPES = "playlist-read-private playlist-read-collaborative";
const SPOTIFY_OWNER_ID = "spotify";
const DEFAULT_NAME = "Spotify account";
const AUTHORIZATION_LIFETIME_MS = 180 * 86_400_000;
const LOGIN_LIFETIME_MS = 600_000;
const MAX_PENDING_LOGINS = 20;
const ACCESS_TOKEN_MARGIN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const MAX_RATE_LIMIT_WAIT_SEC = 60;
const DEFAULT_RATE_LIMIT_WAIT_SEC = 1;
const DEFAULT_QUOTA_WAIT_SEC = 3600;
const PARALLEL_REQUESTS = 2;
const LIBRARY_PAGE_SIZE = 50;

export class AccountRequiredError extends NonRetryableError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AccountRequiredError";
  }
}

export type LoginProblem = "link" | "denied" | "not-allowed" | "client-id" | "failed";

export class LoginError extends Error {
  constructor(
    message: string,
    readonly problem: LoginProblem = "failed",
  ) {
    super(message);
    this.name = "LoginError";
  }
}

export interface WebApiAccountOptions {
  readonly secrets: SecretsStore;
  readonly logger?: Logger;
  readonly accountsUrl?: string;
  readonly apiUrl?: string;
  readonly retryDelayMs?: number;
  readonly now?: () => number;
}

interface TokenResponse {
  readonly access_token?: unknown;
  readonly refresh_token?: unknown;
  readonly expires_in?: unknown;
  readonly error?: unknown;
}

interface PendingLogin {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly verifier: string;
  readonly expiresAt: number;
}

interface Library {
  readonly startedAt: number;
  readonly result: Promise<readonly AccountPlaylist[]>;
  pending: boolean;
}

interface Session {
  readonly clientId: string;
  readonly name: string;
  readonly authorizedAt: number;
  refreshToken: string;
  saved: boolean;
  problem: string | undefined;
  access: { readonly token: string; readonly expiresAt: number } | undefined;
  refreshing: Promise<string> | undefined;
  library: Library | undefined;
}

interface LibraryEntry {
  readonly id?: string;
  readonly name?: string;
  readonly owner?: { readonly id?: string; readonly display_name?: string | null };
  readonly public?: boolean | null;
  readonly collaborative?: boolean;
  readonly items?: { readonly total?: number };
  readonly tracks?: { readonly total?: number };
  readonly images?: readonly ApiImage[] | null;
  readonly snapshot_id?: string;
}

export interface ApiImage {
  readonly url?: string;
  readonly width?: number | null;
}

function retryAfterSec(response: Response, fallback: number): number {
  const header = response.headers.get("retry-after");
  const seconds = header === null || header.trim() === "" ? Number.NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : fallback;
}

function isQuotaError(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as { readonly error?: { readonly reason?: unknown } } | null;
    return parsed?.error?.reason === "QUOTA_EXCEEDED";
  } catch {
    return false;
  }
}

async function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return work;
  }
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("Aborted"));
  });
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) {
    onAbort();
  }
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function coverOf(images: readonly ApiImage[] | null | undefined): string | undefined {
  return images?.reduce<ApiImage | undefined>(
    (best, image) => (best === undefined || (image.width ?? 0) > (best.width ?? 0) ? image : best),
    undefined,
  )?.url;
}

function toAccountPlaylist(entry: LibraryEntry): AccountPlaylist[] {
  if (!entry.id || !entry.snapshot_id) {
    return [];
  }
  return [
    {
      playlistId: entry.id,
      name: entry.name ?? "",
      owner: entry.owner?.display_name || entry.owner?.id || "",
      ownedBySpotify: entry.owner?.id === SPOTIFY_OWNER_ID,
      isPublic: entry.public ?? undefined,
      collaborative: entry.collaborative === true,
      total: entry.items?.total ?? entry.tracks?.total ?? 0,
      coverUrl: coverOf(entry.images),
      snapshotId: entry.snapshot_id,
    },
  ];
}

export class WebApiAccount implements SpotifyAccount {
  private readonly secrets: SecretsStore;
  private readonly logger: Logger;
  private readonly accountsUrl: string;
  private readonly apiUrl: string;
  private readonly retryDelayMs: number;
  private readonly now: () => number;
  private readonly slots = new Semaphore(PARALLEL_REQUESTS);
  private readonly listeners = new Set<() => void>();
  readonly #pendingLogins = new Map<string, PendingLogin>();
  #session: Session | undefined;
  #expiredName: string | undefined;
  #blocked: { readonly clientId: string; readonly until: number } | undefined;
  #logouts = 0;

  private constructor(options: WebApiAccountOptions, stored: SpotifySecret | undefined) {
    this.secrets = options.secrets;
    this.logger = options.logger ?? rootLogger.child("account");
    this.accountsUrl = options.accountsUrl ?? ACCOUNTS_URL;
    this.apiUrl = options.apiUrl ?? API_URL;
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    this.now = options.now ?? Date.now;
    if (stored?.refreshToken !== undefined) {
      this.#session = WebApiAccount.newSession(stored, stored.refreshToken);
    } else {
      this.#expiredName = stored?.name;
    }
  }

  static async open(options: WebApiAccountOptions): Promise<WebApiAccount> {
    return new WebApiAccount(options, await options.secrets.read("spotify"));
  }

  private static newSession(secret: SpotifySecret, refreshToken: string): Session {
    return {
      clientId: secret.clientId,
      name: secret.name,
      authorizedAt: secret.authorizedAt,
      refreshToken,
      saved: true,
      problem: undefined,
      access: undefined,
      refreshing: undefined,
      library: undefined,
    };
  }

  state(): AccountState {
    const session = this.#session;
    if (session === undefined) {
      return this.#expiredName === undefined ? { status: "none" } : { status: "expired", name: this.#expiredName };
    }
    return {
      status: "connected",
      name: session.name,
      authorizedAt: session.authorizedAt,
      expiresAt: session.authorizedAt + AUTHORIZATION_LIFETIME_MS,
      blockedUntil: this.blockedUntil(session.clientId),
      problem: session.problem,
    };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  beginLogin(clientId: string, redirectUri: string): LoginStart {
    for (const [state, login] of this.#pendingLogins) {
      if (login.expiresAt <= this.now() || this.#pendingLogins.size >= MAX_PENDING_LOGINS) {
        this.#pendingLogins.delete(state);
      }
    }
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(64).toString("base64url");
    this.#pendingLogins.set(state, { clientId, redirectUri, verifier, expiresAt: this.now() + LOGIN_LIFETIME_MS });
    const query = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      state,
      scope: SCOPES,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    return { authorizeUrl: `${this.accountsUrl}/authorize?${query.toString()}` };
  }

  async completeLogin(result: LoginResult, signal?: AbortSignal): Promise<AccountState> {
    const login = result.state === undefined ? undefined : this.#pendingLogins.get(result.state);
    if (result.state === undefined || login === undefined || login.expiresAt <= this.now()) {
      throw new LoginError("This login link is unknown, was already used or is older than 10 minutes. Start the login again", "link");
    }
    this.#pendingLogins.delete(result.state);
    if (result.error !== undefined) {
      throw new LoginError(
        result.error === "access_denied" ? "Access was not granted on Spotify" : "Spotify did not complete the login",
        result.error === "access_denied" ? "denied" : "failed",
      );
    }
    if (!result.code) {
      throw new LoginError("Spotify returned no login code. Start the login again");
    }
    const logouts = this.#logouts;
    const { status, tokens } = await this.requestTokens(
      {
        grant_type: "authorization_code",
        client_id: login.clientId,
        code: result.code,
        redirect_uri: login.redirectUri,
        code_verifier: login.verifier,
      },
      signal,
    );
    const { access_token: accessToken, refresh_token: refreshToken } = tokens;
    if (typeof accessToken !== "string" || typeof refreshToken !== "string") {
      throw new LoginError(
        tokens.error === "invalid_client"
          ? "Spotify rejected the Client ID. Check it in your Spotify app"
          : `Spotify did not accept the login (status ${status}). Start the login again`,
        tokens.error === "invalid_client" ? "client-id" : "failed",
      );
    }
    const secret: SpotifySecret = {
      clientId: login.clientId,
      name: await this.fetchName(login.clientId, accessToken, signal),
      authorizedAt: this.now(),
      refreshToken,
    };
    const session = WebApiAccount.newSession(secret, refreshToken);
    session.access = this.accessFrom(accessToken, tokens);
    const previous = this.#session;
    try {
      await this.secrets.update("spotify", (current) => {
        if (this.#logouts !== logouts) {
          return current;
        }
        this.#session = session;
        return secret;
      });
    } catch (error) {
      if (this.#session === session) {
        this.#session = previous;
      }
      throw new LoginError(`The login could not be saved: ${errorMessage(error)}`);
    }
    if (this.#session !== session) {
      throw new LoginError("The account was disconnected or replaced while this login was finishing");
    }
    this.#expiredName = undefined;
    this.logger.info("Spotify account connected");
    this.emit();
    return this.state();
  }

  async logout(): Promise<void> {
    this.#logouts += 1;
    this.#session = undefined;
    this.#expiredName = undefined;
    this.#pendingLogins.clear();
    this.emit();
    await this.secrets.update("spotify", () => undefined);
    this.logger.info("Spotify account disconnected");
  }

  playlists(maxAgeMs: number, signal?: AbortSignal): Promise<readonly AccountPlaylist[]> {
    let session: Session;
    try {
      session = this.requireSession();
    } catch (error) {
      return Promise.reject(error);
    }
    const cached = session.library;
    if (cached !== undefined && (cached.pending || this.now() - cached.startedAt < maxAgeMs)) {
      return untilAborted(cached.result, signal);
    }
    const library: Library = { startedAt: this.now(), result: this.readLibrary(session), pending: true };
    session.library = library;
    const settle = (): void => {
      library.pending = false;
    };
    library.result.then(settle, settle);
    return untilAborted(library.result, signal);
  }

  async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.send<T>(this.requireSession(), path, signal);
  }

  private async send<T>(session: Session, path: string, signal?: AbortSignal): Promise<T> {
    const release = await this.slots.acquire(signal);
    try {
      return await this.request<T>(session, path, signal);
    } finally {
      release();
    }
  }

  private async request<T>(session: Session, path: string, signal?: AbortSignal): Promise<T> {
    let rejected: string | undefined;
    for (let attempt = 1; ; attempt += 1) {
      this.assertUsable(session);
      const token = await this.accessToken(session, rejected, signal);
      let response: Response;
      let body: string;
      try {
        response = await fetch(`${this.apiUrl}${path}`, {
          headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
          signal: withTimeout(signal, REQUEST_TIMEOUT_MS),
        });
        body = await response.text();
      } catch (error) {
        if (signal?.aborted || attempt >= MAX_ATTEMPTS) {
          throw new Error(`Spotify could not be reached: ${errorMessage(error)}`);
        }
        await this.backOff(attempt, signal);
        continue;
      }
      this.assertCurrent(session);
      if (response.ok) {
        return JSON.parse(body) as T;
      }
      if (response.status === 401) {
        if (rejected !== undefined) {
          this.report(session, "Spotify rejects the account session. Connect the account again");
          throw new Error("Spotify rejected the account session twice");
        }
        rejected = token;
        attempt -= 1;
        continue;
      }
      if (response.status === 429) {
        const quota = isQuotaError(body);
        const waitSec = retryAfterSec(response, quota ? DEFAULT_QUOTA_WAIT_SEC : DEFAULT_RATE_LIMIT_WAIT_SEC);
        if (quota || waitSec > MAX_RATE_LIMIT_WAIT_SEC) {
          this.block(session.clientId, waitSec);
          this.assertUsable(session);
        }
        if (attempt >= MAX_ATTEMPTS) {
          throw new Error("Spotify is rate limiting the account");
        }
        await abortableSleep(waitSec * 1000, signal);
        continue;
      }
      if (response.status >= 500 && attempt < MAX_ATTEMPTS) {
        await this.backOff(attempt, signal);
        continue;
      }
      throw new Error(`Spotify answered the account request with status ${response.status}`);
    }
  }

  private async readLibrary(session: Session): Promise<readonly AccountPlaylist[]> {
    try {
      const found: AccountPlaylist[] = [];
      for (let offset = 0; ; ) {
        const page = await this.send<{
          readonly items?: readonly (LibraryEntry | null)[];
          readonly next?: string | null;
          readonly total?: number;
        }>(session, `/me/playlists?limit=${LIBRARY_PAGE_SIZE}&offset=${offset}`);
        const items = page.items ?? [];
        found.push(...items.flatMap((entry) => (entry === null ? [] : toAccountPlaylist(entry))));
        offset += items.length;
        if (items.length === 0 || !page.next) {
          if (offset < (page.total ?? 0)) {
            throw new Error("Spotify returned only part of the account's playlists");
          }
          break;
        }
      }
      this.report(session, undefined);
      return found;
    } catch (error) {
      if (this.blockedUntil(session.clientId) === undefined) {
        this.report(session, session.problem ?? `The account's playlists could not be read: ${errorMessage(error)}`);
      }
      throw error;
    }
  }

  private async accessToken(session: Session, rejected: string | undefined, signal?: AbortSignal): Promise<string> {
    const { access } = session;
    if (access !== undefined && access.token !== rejected && this.now() < access.expiresAt) {
      return access.token;
    }
    session.refreshing ??= this.refresh(session).finally(() => {
      session.refreshing = undefined;
    });
    return untilAborted(session.refreshing, signal);
  }

  private async refresh(session: Session): Promise<string> {
    let answer: { readonly status: number; readonly tokens: TokenResponse };
    try {
      answer = await this.requestTokens({
        grant_type: "refresh_token",
        client_id: session.clientId,
        refresh_token: session.refreshToken,
      });
    } catch (error) {
      this.report(session, "Spotify could not be reached to renew the session. It will be tried again");
      throw error;
    }
    this.assertCurrent(session);
    const { status, tokens } = answer;
    if (tokens.error === "invalid_grant") {
      await this.expire(session);
      throw new AccountRequiredError("The Spotify login expired or was revoked. Connect the account again");
    }
    if (typeof tokens.access_token !== "string") {
      const reason =
        tokens.error === "invalid_client"
          ? "Spotify rejected the Client ID. Check it in your Spotify app"
          : `Spotify could not renew the session (status ${status}). It will be tried again`;
      this.report(session, reason);
      throw new Error(reason);
    }
    if (typeof tokens.refresh_token === "string" && tokens.refresh_token !== session.refreshToken) {
      session.refreshToken = tokens.refresh_token;
      session.saved = false;
    }
    if (!session.saved) {
      await this.saveRefreshToken(session);
    }
    this.assertCurrent(session);
    session.access = this.accessFrom(tokens.access_token, tokens);
    return tokens.access_token;
  }

  private async saveRefreshToken(session: Session): Promise<void> {
    try {
      await this.secrets.update("spotify", (current) =>
        this.#session === session
          ? {
              clientId: session.clientId,
              name: session.name,
              authorizedAt: session.authorizedAt,
              refreshToken: session.refreshToken,
            }
          : current,
      );
      session.saved = true;
    } catch (error) {
      const reason = `The renewed Spotify session could not be saved: ${errorMessage(error)}`;
      this.report(session, reason);
      throw new Error(reason);
    }
  }

  private async expire(session: Session): Promise<void> {
    this.#session = undefined;
    this.#expiredName = session.name;
    this.logger.warn("The Spotify login expired or was revoked. Connect the account again");
    this.emit();
    try {
      await this.secrets.update("spotify", (current) =>
        current !== undefined && this.#session === undefined
          ? { clientId: current.clientId, name: current.name, authorizedAt: current.authorizedAt }
          : current,
      );
    } catch (error) {
      this.logger.warn(`The expired login could not be removed from the secrets file: ${errorMessage(error)}`);
    }
  }

  private async requestTokens(
    form: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ readonly status: number; readonly tokens: TokenResponse }> {
    let response: Response;
    let body: string;
    try {
      response = await fetch(`${this.accountsUrl}/api/token`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form).toString(),
        redirect: "error",
        signal: withTimeout(signal, REQUEST_TIMEOUT_MS),
      });
      body = await response.text();
    } catch (error) {
      throw new Error(`Spotify could not be reached: ${errorMessage(error)}`);
    }
    let parsed: TokenResponse | null = null;
    try {
      parsed = JSON.parse(body) as TokenResponse | null;
    } catch {
      this.logger.debug(`The token answer was not JSON (status ${response.status})`);
    }
    const tokens = parsed ?? {};
    return { status: response.status, tokens: response.ok ? tokens : { error: tokens.error } };
  }

  private accessFrom(token: string, tokens: TokenResponse): { readonly token: string; readonly expiresAt: number } {
    const lifetimeSec = typeof tokens.expires_in === "number" ? tokens.expires_in : 3600;
    return { token, expiresAt: this.now() + lifetimeSec * 1000 - ACCESS_TOKEN_MARGIN_MS };
  }

  private async fetchName(clientId: string, token: string, signal?: AbortSignal): Promise<string> {
    if (this.blockedUntil(clientId) !== undefined) {
      return DEFAULT_NAME;
    }
    let response: Response;
    let body: string;
    let name: unknown;
    try {
      response = await fetch(`${this.apiUrl}/me`, {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        signal: withTimeout(signal, REQUEST_TIMEOUT_MS),
      });
      body = await response.text();
      name = response.ok ? (JSON.parse(body) as { readonly display_name?: unknown }).display_name : undefined;
    } catch (error) {
      this.logger.debug(`The account name could not be read: ${errorMessage(error)}`);
      return DEFAULT_NAME;
    }
    if (response.status === 403) {
      throw new LoginError(
        "Spotify does not let this user use the app. Add the user in the app's User Management, and check that the app owner has Premium",
        "not-allowed",
      );
    }
    if (response.status === 429 && isQuotaError(body)) {
      this.block(clientId, retryAfterSec(response, DEFAULT_QUOTA_WAIT_SEC));
    }
    return typeof name === "string" && name.trim() !== "" ? name.trim() : DEFAULT_NAME;
  }

  private requireSession(): Session {
    if (this.#session === undefined) {
      throw new AccountRequiredError(
        this.#expiredName === undefined ? "No Spotify account is connected" : "The Spotify login expired. Connect the account again",
      );
    }
    return this.#session;
  }

  private assertCurrent(session: Session): void {
    if (this.#session !== session) {
      throw new AccountRequiredError("The Spotify account was disconnected or replaced");
    }
  }

  private assertUsable(session: Session): void {
    this.assertCurrent(session);
    const until = this.blockedUntil(session.clientId);
    if (until !== undefined) {
      throw new NonRetryableError(`The Spotify quota is used up until ${new Date(until).toISOString()}`);
    }
  }

  private blockedUntil(clientId: string): number | undefined {
    const blocked = this.#blocked;
    return blocked !== undefined && blocked.clientId === clientId && this.now() < blocked.until ? blocked.until : undefined;
  }

  private block(clientId: string, waitSec: number): void {
    const until = this.now() + waitSec * 1000;
    this.#blocked = { clientId, until };
    this.logger.warn(`Spotify limits the account. No account requests until ${new Date(until).toISOString()}`);
    this.emit();
  }

  private report(session: Session, problem: string | undefined): void {
    if (this.#session !== session || session.problem === problem) {
      return;
    }
    session.problem = problem;
    if (problem !== undefined) {
      this.logger.warn(problem);
    }
    this.emit();
  }

  private backOff(attempt: number, signal?: AbortSignal): Promise<void> {
    return abortableSleep(this.retryDelayMs * 2 ** (attempt - 1), signal);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
