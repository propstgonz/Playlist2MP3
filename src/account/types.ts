export type AccountState =
  | { readonly status: "none" }
  | {
      readonly status: "connected";
      readonly name: string;
      readonly authorizedAt: number;
      readonly expiresAt: number;
      readonly blockedUntil: number | undefined;
      readonly problem: string | undefined;
    }
  | { readonly status: "expired"; readonly name: string };

export interface AccountPlaylist {
  readonly playlistId: string;
  readonly name: string;
  readonly owner: string;
  readonly ownedBySpotify?: boolean;
  readonly isPublic: boolean | undefined;
  readonly collaborative: boolean;
  readonly total: number;
  readonly coverUrl: string | undefined;
  readonly snapshotId: string;
}

export interface LoginStart {
  readonly authorizeUrl: string;
}

export interface LoginResult {
  readonly code: string | undefined;
  readonly state: string | undefined;
  readonly error: string | undefined;
}

export interface SpotifyAccount {
  state(): AccountState;
  beginLogin(clientId: string, redirectUri: string): LoginStart;
  completeLogin(result: LoginResult, signal?: AbortSignal): Promise<AccountState>;
  logout(): Promise<void>;
  playlists(maxAgeMs: number, signal?: AbortSignal): Promise<readonly AccountPlaylist[]>;
  onChange(listener: () => void): () => void;
}
