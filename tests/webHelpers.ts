import { mkdir, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { join } from "node:path";
import type { AccountState, LoginResult } from "../src/account/types.js";
import type { ServiceStatus } from "../src/status/types.js";
import type { AppConfig } from "../src/types/index.js";
import { rootLogger } from "../src/utils/logger.js";
import type { JsonObject, RemovalPreview, ServerEvent } from "../src/web/api.js";
import { ConfigConflictError } from "../src/config/store.js";
import type { WebDeps } from "../src/web/deps.js";
import { startWebServer, type WebServer } from "../src/web/server.js";
import { withTempDir } from "./helpers.js";

export const PORT = 8006;
export const HOST = `127.0.0.1:${PORT}`;
export const LAN_HOST = `192.168.1.20:${PORT}`;
export const PLAYLIST_ID = "37i9dQZF1DXcBWIGoYBM5M";
export const CLIENT_ID = "0123456789abcdef0123456789abcdef";

export function makeStatus(overrides: Partial<ServiceStatus> = {}): ServiceStatus {
  return {
    phase: "watching",
    dryRun: false,
    configError: undefined,
    lastFullCheckAt: undefined,
    nextFullCheckAt: undefined,
    playlists: [],
    active: [],
    recent: [],
    ...overrides,
  };
}

export class Fakes {
  raw: JsonObject = { playlists: [] };
  version = 1;
  writes = 0;
  applied = 0;
  syncs = 0;
  previewed: AppConfig[] = [];
  removals: readonly RemovalPreview[] = [];
  passwordHash: string | undefined;
  failPasswordUpdate = false;
  currentStatus = makeStatus();
  statusListeners = new Set<(status: ServiceStatus) => void>();
  accountState: AccountState = { status: "none" };
  accountListeners = new Set<() => void>();
  logins: LoginResult[] = [];
  loginStarts: { clientId: string; redirectUri: string }[] = [];
  loginError: Error | undefined;
  playlistAges: number[] = [];
  playlistsError: Error | undefined;
  inspected: string[] = [];
  inspectError: Error | undefined;
  readError: Error | undefined;
  applyError: Error | undefined;

  connect(blockedUntil?: number): void {
    this.accountState = {
      status: "connected",
      name: "Someone",
      authorizedAt: 1,
      expiresAt: 2,
      blockedUntil,
      problem: undefined,
    };
  }

  setStatus(status: ServiceStatus): void {
    this.currentStatus = status;
    this.statusListeners.forEach((listener) => listener(status));
  }

  deps(staticDir: string, applied: WebDeps["applied"]): WebDeps {
    return {
      applied,
      staticDir,
      log: rootLogger.child("Web"),
      config: {
        read: async () => {
          if (this.readError !== undefined) {
            throw this.readError;
          }
          return { raw: this.raw, etag: `v${this.version}` };
        },
        write: async (raw, etag) => {
          if (etag !== `v${this.version}`) {
            throw new ConfigConflictError("config.json");
          }
          this.raw = raw;
          this.version += 1;
          this.writes += 1;
          return `v${this.version}`;
        },
      },
      passwords: {
        read: async () => (this.passwordHash === undefined ? undefined : { passwordHash: this.passwordHash }),
        update: async ({ passwordHash }) => {
          if (this.failPasswordUpdate) {
            throw new Error("disk full");
          }
          this.passwordHash = passwordHash;
        },
      },
      service: {
        status: () => this.currentStatus,
        onStatus: (listener) => {
          this.statusListeners.add(listener);
          return () => this.statusListeners.delete(listener);
        },
        applyConfig: async () => {
          this.applied += 1;
          if (this.applyError !== undefined) {
            throw this.applyError;
          }
        },
        syncNow: () => {
          this.syncs += 1;
        },
        previewRemovals: async (next) => {
          this.previewed.push(next);
          return this.removals;
        },
      },
      account: {
        state: () => this.accountState,
        beginLogin: (clientId, redirectUri) => {
          this.loginStarts.push({ clientId, redirectUri });
          return { authorizeUrl: "https://accounts.spotify.com/authorize?x" };
        },
        completeLogin: async (result) => {
          this.logins.push(result);
          if (this.loginError !== undefined) {
            throw this.loginError;
          }
          this.connect();
          return this.accountState;
        },
        logout: async () => {
          this.accountState = { status: "none" };
        },
        playlists: async (maxAgeMs) => {
          this.playlistAges.push(maxAgeMs);
          if (this.playlistsError !== undefined) {
            throw this.playlistsError;
          }
          return [];
        },
        onChange: (listener) => {
          this.accountListeners.add(listener);
          return () => this.accountListeners.delete(listener);
        },
      },
      assertMusicDir: (musicDir) => {
        if (musicDir === "music") {
          throw new Error("Not a full path");
        }
      },
      inspect: async (playlistId) => {
        this.inspected.push(playlistId);
        if (this.inspectError !== undefined) {
          throw this.inspectError;
        }
        return {
          playlistId,
          name: "<img src=x onerror=alert(1)>",
          coverUrl: undefined,
          total: 3,
          unavailable: 0,
          isPrivate: false,
          origin: "anonymous",
        };
      },
    };
  }
}

export interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
  readonly json: Record<string, unknown>;
  readonly cookies: string;
}

export interface CallOptions {
  readonly host?: string;
  readonly headers?: Record<string, string | undefined>;
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly cookie?: string | undefined;
  readonly localAddress?: string;
}

function send(port: number, method: string, path: string, options: CallOptions): Promise<IncomingMessage> {
  const host = options.host ?? HOST;
  const body = options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const headers: Record<string, string | undefined> = {
    host,
    ...(method === "GET" || method === "HEAD" ? {} : { origin: `http://${host}` }),
    ...(body === undefined
      ? {}
      : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }),
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    ...options.headers,
  };
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        agent: false,
        headers: Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined)),
        ...(options.localAddress === undefined ? {} : { localAddress: options.localAddress }),
      },
      resolve,
    );
    request.on("error", reject);
    request.end(body);
  });
}

export class Harness {
  constructor(
    readonly server: WebServer,
    readonly fakes: Fakes,
    private readonly defaultHost: string,
  ) {}

  async call(method: string, path: string, options: CallOptions = {}): Promise<Reply> {
    const response = await send(this.server.port, method, path, { host: this.defaultHost, ...options });
    const chunks: Buffer[] = [];
    for await (const chunk of response) {
      chunks.push(chunk as Buffer);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    const isJson = response.headers["content-type"]?.startsWith("application/json") === true;
    return {
      status: response.statusCode ?? 0,
      headers: response.headers,
      text,
      json: isJson ? (JSON.parse(text) as Record<string, unknown>) : {},
      cookies: (response.headers["set-cookie"] ?? []).map((value) => value.split(";")[0]).join("; "),
    };
  }

  async listen(cookie?: string): Promise<EventReader> {
    return new EventReader(await send(this.server.port, "GET", "/api/events", { host: this.defaultHost, cookie }));
  }
}

export class EventReader {
  readonly events: ServerEvent[] = [];
  readonly ended: Promise<void>;
  private readonly waiting: (() => void)[] = [];

  constructor(readonly response: IncomingMessage) {
    let buffer = "";
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => {
      buffer += chunk;
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames.filter((text) => text.startsWith("data: "))) {
        this.events.push(JSON.parse(frame.slice(6)) as ServerEvent);
      }
      this.waiting.splice(0).forEach((wake) => wake());
    });
    this.ended = new Promise((resolve) => {
      response.on("close", resolve);
    });
    response.on("error", () => response.destroy());
  }

  async until(matches: (events: readonly ServerEvent[]) => boolean): Promise<void> {
    while (!matches(this.events)) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }
}

export interface ServerOptions {
  readonly applied?: WebDeps["applied"];
  readonly unapplied?: boolean;
  readonly bind?: string;
  readonly fakes?: Fakes;
}

export async function withServer(fn: (harness: Harness) => Promise<void>, options: ServerOptions = {}): Promise<void> {
  await withTempDir(async (dir) => {
    const staticDir = join(dir, "web");
    await mkdir(join(staticDir, "css"), { recursive: true });
    await writeFile(join(staticDir, "index.html"), "<!doctype html><title>home</title>");
    await writeFile(join(staticDir, "app.js"), "export {};");
    await writeFile(join(staticDir, "css", "site.css"), "body{}");
    await writeFile(join(staticDir, "notes.md"), "not served");
    await writeFile(join(dir, "secrets.json"), "top-secret");
    const fakes = options.fakes ?? new Fakes();
    const applied = options.unapplied ? undefined : (options.applied ?? { musicDir: undefined, port: PORT, lan: false });
    const server = await startWebServer(fakes.deps(staticDir, applied), { host: options.bind ?? "127.0.0.1", port: 0 });
    if (server === undefined) {
      throw new Error("The test server did not start");
    }
    try {
      await fn(new Harness(server, fakes, applied?.lan === false ? HOST : LAN_HOST));
    } finally {
      await server.close();
    }
  });
}
