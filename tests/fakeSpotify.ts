import { join } from "node:path";
import { WebApiAccount } from "../src/account/account.js";
import { SecretsStore } from "../src/account/secrets.js";
import { CombinedSource } from "../src/playlist/combined.js";
import { SpotifyClient } from "../src/playlist/spotify.js";
import { rootLogger } from "../src/utils/logger.js";

export const CLIENT_ID = "c".repeat(32);
export const REDIRECT_URI = "http://127.0.0.1:8006/callback";

export interface FakePlaylist {
  name: string;
  owner: string;
  reachable: boolean;
  listed: boolean;
  snapshot: string;
  revision: string;
  entries: unknown[];
  anonymousIds: string[];
}

export interface Call {
  readonly url: string;
  readonly form: URLSearchParams;
  readonly token: string | undefined;
}

type Answer = Response | undefined | Promise<Response | undefined>;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

export function quotaExceeded(retryAfter: string): Response {
  return json({ error: { status: 429, message: "Too many requests", reason: "QUOTA_EXCEEDED" } }, 429, { "retry-after": retryAfter });
}

export function apiTrack(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "track",
    id,
    name: `Song ${id}`,
    duration_ms: 200_000,
    is_local: false,
    is_playable: true,
    artists: [{ name: "Main Artist" }, { name: "Feature" }],
    album: { name: "The Album", release_date: "1989-05-02", images: [{ url: "cover-640", width: 640 }, { url: "cover-64", width: 64 }] },
    ...overrides,
  };
}

export function apiEntry(id: string, overrides: Record<string, unknown> = {}): unknown {
  return { is_local: false, item: apiTrack(id, overrides) };
}

export class FakeSpotify {
  readonly calls: Call[] = [];
  readonly playlists = new Map<string, FakePlaylist>();
  readonly issued: string[] = [];
  refreshToken = "refresh-secret-0";
  rotate = false;
  onToken: (form: URLSearchParams) => Answer = () => undefined;
  onApi: (path: string, token: string) => Answer = () => undefined;
  onAnonymous: (url: string) => Answer = () => undefined;
  private validAccess = "";

  add(id: string, overrides: Partial<FakePlaylist> = {}): FakePlaylist {
    const playlist: FakePlaylist = {
      name: `List ${id}`,
      owner: "me",
      reachable: true,
      listed: true,
      snapshot: "rev-1",
      revision: "rev-1",
      entries: [apiEntry("a"), apiEntry("b")],
      anonymousIds: ["a", "b"],
      ...overrides,
    };
    this.playlists.set(id, playlist);
    return playlist;
  }

  accountCalls(part = ""): string[] {
    return this.calls.map((call) => call.url).filter((url) => /^https:\/\/(api|accounts)\.spotify\.com\//.test(url) && url.includes(part));
  }

  revokeAccessToken(): void {
    this.validAccess = "";
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "");
    const form = new URLSearchParams(typeof init?.body === "string" && !init.body.startsWith("{") ? init.body : "");
    this.calls.push({ url, form, token });
    if (url === "https://accounts.spotify.com/api/token") {
      return (await this.onToken(form)) ?? this.grant(form);
    }
    if (url.startsWith("https://api.spotify.com/v1")) {
      const path = url.slice("https://api.spotify.com/v1".length);
      return (await this.onApi(path, token ?? "")) ?? this.api(path, token);
    }
    return (await this.onAnonymous(url)) ?? this.publicPages(url);
  }) as typeof fetch;

  private grant(form: URLSearchParams): Response {
    if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") !== this.refreshToken) {
      return json({ error: "invalid_grant" }, 400);
    }
    const rotated = this.rotate || form.get("grant_type") === "authorization_code";
    if (rotated) {
      this.refreshToken = `refresh-secret-${this.issued.length + 1}`;
      this.issued.push(this.refreshToken);
    }
    this.validAccess = `access-secret-${this.issued.length + 1}`;
    this.issued.push(this.validAccess);
    return json({ access_token: this.validAccess, expires_in: 3600, ...(rotated ? { refresh_token: this.refreshToken } : {}) });
  }

  private api(path: string, token: string | undefined): Response {
    if (token !== this.validAccess) {
      return json({ error: { status: 401 } }, 401);
    }
    const url = new URL(path, "https://fake");
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 100);
    if (url.pathname === "/me") {
      return json({ display_name: "Alex" });
    }
    if (url.pathname === "/me/playlists") {
      const listed = [...this.playlists].filter(([, playlist]) => playlist.listed);
      return json({
        total: listed.length,
        next: offset + limit < listed.length ? "more" : null,
        items: listed.slice(offset, offset + limit).map(([id, playlist]) => ({
          id,
          name: playlist.name,
          owner: { id: playlist.owner, display_name: `Name of ${playlist.owner}` },
          public: playlist.reachable,
          collaborative: false,
          items: { total: playlist.entries.length },
          images: [{ url: "list-cover", width: null }],
          snapshot_id: playlist.snapshot,
        })),
      });
    }
    const [, id = "", items] = /^\/playlists\/([^/]+)(\/items)?$/.exec(url.pathname) ?? [];
    const playlist = this.playlists.get(id);
    if (playlist === undefined || (items !== undefined && playlist.owner === "spotify")) {
      return json({ error: { status: 404 } }, 404);
    }
    return items === undefined
      ? json({ snapshot_id: playlist.snapshot, name: playlist.name, images: [{ url: "list-cover", width: null }] })
      : json({ total: playlist.entries.length, items: playlist.entries.slice(offset, offset + limit) });
  }

  private publicPages(url: string): Response {
    if (url.startsWith("https://clienttoken.spotify.com/")) {
      return json({ response_type: "RESPONSE_GRANTED_TOKEN_RESPONSE", granted_token: { token: "client", refresh_after_seconds: 3600 } });
    }
    const embedded = /\/embed\/(playlist|track)\/(\w+)/.exec(url);
    if (embedded) {
      const playlist = this.playlists.get(embedded[2] ?? "");
      const session = { accessToken: "anonymous", accessTokenExpirationTimestampMs: Date.now() + 3_600_000, isAnonymous: true };
      const missing = embedded[1] === "playlist" && playlist?.reachable !== true;
      const trackList = (playlist?.anonymousIds ?? []).map((id) => ({
        uri: `spotify:track:${id}`, title: `Song ${id}`, subtitle: "Main Artist", duration: 200_000, entityType: "track", isPlayable: true,
      }));
      const pageProps = missing ? { status: 404 } : { state: { settings: { session }, data: { entity: { name: playlist?.name, trackList } } } };
      return new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps } })}</script>`);
    }
    const id = /playlist\/v2\/playlist\/(\w+)\/metadata/.exec(url)?.[1];
    if (id !== undefined) {
      const playlist = this.playlists.get(id);
      return playlist?.reachable ? json({ revision: playlist.revision }) : new Response("", { status: 404 });
    }
    if (url.startsWith("https://api-partner.spotify.com/")) {
      const { uri = "", offset = 0 } = JSON.parse(new URL(url).searchParams.get("variables") ?? "{}") as { uri?: string; offset?: number };
      const playlist = this.playlists.get(uri.replace("spotify:playlist:", ""));
      if (playlist?.reachable !== true) {
        return json({ data: { playlistV2: { __typename: "NotFound" } } });
      }
      const items = playlist.anonymousIds.slice(offset, offset + 100).map((trackId) => ({
        itemV2: {
          data: {
            __typename: "Track",
            uri: `spotify:track:${trackId}`,
            name: `Song ${trackId}`,
            trackDuration: { totalMilliseconds: 200_000 },
            playability: { playable: true },
            artists: { items: [{ profile: { name: "Main Artist" } }, { profile: { name: "Feature" } }] },
            albumOfTrack: { name: "The Album", date: { isoString: "1989-05-02T00:00:00Z" }, coverArt: { sources: [{ url: "cover-64", width: 64 }, { url: "cover-640", width: 640 }] } },
          },
        },
      }));
      return json({ data: { playlistV2: { name: playlist.name, revisionId: playlist.revision, content: { totalCount: playlist.anonymousIds.length, items } } } });
    }
    return new Response("unexpected", { status: 500 });
  }
}

export interface World {
  readonly spotify: FakeSpotify;
  readonly secrets: SecretsStore;
  readonly secretsPath: string;
  readonly clock: { now: number };
  openAccount(): Promise<WebApiAccount>;
  connect(): Promise<WebApiAccount>;
  source(account: WebApiAccount, watchIntervalMs?: number): CombinedSource;
}

export async function withSpotify(dir: string, fn: (world: World) => Promise<void>): Promise<void> {
  const spotify = new FakeSpotify();
  const secretsPath = join(dir, "secrets.json");
  const secrets = new SecretsStore(secretsPath);
  const clock = { now: 1_800_000_000_000 };
  const openAccount = (): Promise<WebApiAccount> =>
    WebApiAccount.open({ secrets: new SecretsStore(secretsPath), retryDelayMs: 0, now: () => clock.now });
  const original = globalThis.fetch;
  globalThis.fetch = spotify.fetch;
  try {
    await fn({
      spotify,
      secrets,
      secretsPath,
      clock,
      openAccount,
      connect: async () => {
        await secrets.update("spotify", () => ({ clientId: CLIENT_ID, name: "Alex", authorizedAt: clock.now, refreshToken: spotify.refreshToken }));
        return openAccount();
      },
      source: (account, watchIntervalMs = 120_000) =>
        new CombinedSource(new SpotifyClient({ logger: rootLogger, pageDelayMs: 0 }), account, () => watchIntervalMs),
    });
  } finally {
    globalThis.fetch = original;
  }
}
