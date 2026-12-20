import type { Logger } from "../utils/logger.js";
import { NonRetryableError } from "../utils/retry.js";
import { abortableSleep, withTimeout } from "../utils/duration.js";
import { BROWSER_HEADERS } from "./embedPage.js";
import { WEB_PLAYER_VERSION, type ClientTokenProvider } from "./clientToken.js";
import type { PathfinderOperation, QueryHashProvider } from "./queryHash.js";

const PATHFINDER_URL = "https://api-partner.spotify.com/pathfinder/v1/query";
const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RATE_LIMIT_WAIT_SEC = 60;

export interface SessionContext {
  readonly getAccessToken: (forceRefresh: boolean, signal?: AbortSignal) => Promise<string>;
  readonly clientTokens: ClientTokenProvider;
  readonly logger: Logger;
}

export interface PathfinderContext extends SessionContext {
  readonly hashes: QueryHashProvider;
}

export class SpotifyStatusError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "SpotifyStatusError";
    this.status = status;
  }
}

interface PathfinderResponse {
  readonly errors?: readonly { readonly message?: string }[];
  readonly data?: unknown;
}

function buildUrl(operation: PathfinderOperation, variables: object, hash: string): string {
  const extensions = { persistedQuery: { version: 1, sha256Hash: hash } };
  return (
    `${PATHFINDER_URL}?operationName=${operation}` +
    `&variables=${encodeURIComponent(JSON.stringify(variables))}` +
    `&extensions=${encodeURIComponent(JSON.stringify(extensions))}`
  );
}

function isPersistedQueryError(payload: PathfinderResponse): boolean {
  return (payload.errors ?? []).some((entry) =>
    (entry.message ?? "").toLowerCase().includes("persistedquerynotfound"),
  );
}

export async function spotifyGet(
  context: SessionContext,
  label: string,
  url: string,
  signal?: AbortSignal,
): Promise<Response> {
  let forceTokenRefresh = false;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const accessToken = await context.getAccessToken(forceTokenRefresh, signal);
    const clientToken = await context.clientTokens.getClientToken(signal);
    const response = await fetch(url, {
      signal: withTimeout(signal, REQUEST_TIMEOUT_MS),
      headers: {
        ...BROWSER_HEADERS,
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        "client-token": clientToken,
        "app-platform": "WebPlayer",
        "spotify-app-version": WEB_PLAYER_VERSION,
      },
    });

    if (response.status === 401 || response.status === 403) {
      if (attempt === MAX_ATTEMPTS) {
        throw new SpotifyStatusError(`Spotify rejected the anonymous session (status ${response.status})`, response.status);
      }
      context.logger.debug(`${label}: status ${response.status}, refreshing tokens`);
      context.clientTokens.invalidate();
      forceTokenRefresh = true;
      continue;
    }
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const waitSec = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 5;
      if (attempt === MAX_ATTEMPTS || waitSec > MAX_RATE_LIMIT_WAIT_SEC) {
        throw new NonRetryableError(`Spotify is rate limiting this client (retry after ${waitSec}s)`);
      }
      context.logger.debug(`${label}: rate limited, waiting ${waitSec}s`);
      await abortableSleep(waitSec * 1000, signal);
      continue;
    }
    if (!response.ok) {
      throw new SpotifyStatusError(`Spotify ${label} request failed with status ${response.status}`, response.status);
    }
    return response;
  }

  throw new Error(`Spotify ${label} request exhausted its attempts`);
}

export async function pathfinderQuery(
  context: PathfinderContext,
  operation: PathfinderOperation,
  variables: object,
  signal?: AbortSignal,
): Promise<unknown> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const hash = context.hashes.get(operation);
    const response = await spotifyGet(context, operation, buildUrl(operation, variables, hash), signal);
    const payload = (await response.json()) as PathfinderResponse;
    if (isPersistedQueryError(payload)) {
      const refreshed = await context.hashes.refresh(operation, hash, signal);
      if (refreshed !== undefined && attempt < MAX_ATTEMPTS) {
        context.logger.debug(`${operation}: query hash rotated, retrying with ${refreshed}`);
        continue;
      }
      throw new NonRetryableError(
        `Spotify no longer accepts the ${operation} query and no replacement hash was found`,
      );
    }
    if (payload.errors && payload.errors.length > 0) {
      const message = payload.errors.map((entry) => entry.message ?? "unknown").join("; ");
      throw new Error(`Spotify ${operation} returned errors: ${message}`);
    }
    return payload.data;
  }

  throw new Error(`Spotify ${operation} request exhausted its attempts`);
}
