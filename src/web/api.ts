import type { LoginProblem } from "../account/account.js";
import type { AccountPlaylist, AccountState } from "../account/types.js";
import type { ServiceStatus } from "../status/types.js";
import type { PlaylistOrigin } from "../types/index.js";

export type JsonObject = Readonly<Record<string, unknown>>;

export interface AppliedSettings {
  readonly musicDir: string | undefined;
  readonly port: number;
  readonly lan: boolean;
}

export type StartSetting = "musicDir" | "web.enabled" | "web.port" | "web.lan";

export interface RemovalPreview {
  readonly playlist: string;
  readonly files: readonly string[];
  readonly unknown: boolean;
}

export interface AuthView {
  readonly required: boolean;
  readonly passwordSet: boolean;
  readonly signedIn: boolean;
}

export interface AppState {
  readonly auth: AuthView;
  readonly config: JsonObject;
  readonly etag: string;
  readonly defaults: JsonObject;
  readonly options: JsonObject;
  readonly applied: AppliedSettings | undefined;
  readonly needsStart: readonly StartSetting[];
  readonly redirectUri: string;
  readonly account: AccountState;
  readonly status: ServiceStatus;
}

export interface SaveRequest {
  readonly config: JsonObject;
  readonly etag: string;
  readonly confirmRemovals?: boolean;
}

export interface SaveResponse {
  readonly etag: string;
  readonly needsStart: readonly StartSetting[];
}

export type ApiErrorCode =
  | "bad-request"
  | "invalid-config"
  | "conflict"
  | "confirm-removals"
  | "sign-in"
  | "wrong-password"
  | "too-many-attempts"
  | "not-found"
  | "not-accessible"
  | "account-needed"
  | "login-failed"
  | "spotify-unavailable"
  | "internal";

export interface ApiError {
  readonly error: ApiErrorCode;
  readonly message: string;
  readonly path?: string;
  readonly removals?: readonly RemovalPreview[];
  readonly retryAfterSec?: number;
  readonly reason?: LoginProblem;
}

export interface InspectRequest {
  readonly url: string;
}

export interface InspectedPlaylist {
  readonly playlistId: string;
  readonly name: string;
  readonly coverUrl: string | undefined;
  readonly total: number;
  readonly unavailable: number;
  readonly isPrivate: boolean;
  readonly origin: PlaylistOrigin;
}

export interface AccountPlaylistsResponse {
  readonly playlists: readonly AccountPlaylist[];
}

export interface LoginRequest {
  readonly clientId?: string;
}

export interface PastedCallback {
  readonly url: string;
}

export interface PasswordSetup {
  readonly code: string;
  readonly password: string;
}

export interface PasswordLogin {
  readonly password: string;
}

export type ServerEvent =
  | { readonly type: "status"; readonly status: ServiceStatus }
  | { readonly type: "account"; readonly account: AccountState }
  | { readonly type: "config"; readonly etag: string };
