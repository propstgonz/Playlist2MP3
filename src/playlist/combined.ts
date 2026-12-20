import { AccountRequiredError, type WebApiAccount } from "../account/account.js";
import type { AccountPlaylist } from "../account/types.js";
import type { SpotifyTrack } from "../types/index.js";
import { errorMessage, rootLogger, type Logger } from "../utils/logger.js";
import type { InspectedPlaylist } from "../web/api.js";
import { readAccountPage, readAccountPlaylist } from "./accountPlaylist.js";
import { NotPublicError } from "./embedPage.js";
import type { AccountSessionHealth, PlaylistFetchResult, PlaylistSource, RandomPlaylist, SpotifyClient } from "./spotify.js";

const INSPECT_MAX_AGE_MS = 10_000;

interface AnonymousView {
  readonly isPrivate: boolean;
  readonly revision: string | undefined;
}

export class CombinedSource implements PlaylistSource {
  private readonly anonymous: SpotifyClient;
  private readonly account: WebApiAccount;
  private readonly watchIntervalMs: () => number;
  private readonly logger: Logger;
  private readonly notPublic = new Set<string>();
  private readonly notInLibrary = new Set<string>();
  private readonly degraded = new Set<string>();

  constructor(
    anonymous: SpotifyClient,
    account: WebApiAccount,
    watchIntervalMs: () => number,
    logger: Logger = rootLogger.child("spotify"),
  ) {
    this.anonymous = anonymous;
    this.account = account;
    this.watchIntervalMs = watchIntervalMs;
    this.logger = logger;
  }

  accountSession(): AccountSessionHealth {
    const state = this.account.state();
    if (state.status === "none") {
      return "none";
    }
    return state.status === "connected" && state.problem === undefined && state.blockedUntil === undefined ? "active" : "failing";
  }

  async getRevision(playlistId: string, signal?: AbortSignal): Promise<string> {
    const connected = this.accountSession() !== "none";
    if (!connected || !this.notPublic.has(playlistId)) {
      try {
        const revision = await this.anonymous.getRevision(playlistId, signal);
        const waiting = connected && this.degraded.has(playlistId) && !(await this.libraryWorks(signal));
        return `${waiting ? "degraded" : "anon"}:${revision}`;
      } catch (error) {
        if (!(error instanceof NotPublicError)) {
          throw error;
        }
        if (!connected) {
          throw this.explain(error);
        }
        this.notPublic.add(playlistId);
      }
    }
    const listed = await this.findInLibrary(playlistId, this.watchIntervalMs(), signal);
    if (listed === undefined) {
      this.notPublic.delete(playlistId);
      throw this.explain();
    }
    return `account:${listed.snapshotId}`;
  }

  async getPlaylist(playlistId: string, signal?: AbortSignal): Promise<PlaylistFetchResult> {
    if (this.accountSession() === "none") {
      return this.readAnonymously(playlistId, signal);
    }
    let failure: unknown;
    try {
      if ((await this.findInLibrary(playlistId, this.watchIntervalMs(), signal)) !== undefined) {
        const result = await this.readWithAccount(playlistId, signal);
        this.degraded.delete(playlistId);
        return result;
      }
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      failure = error;
    }
    if (failure === undefined || this.notInLibrary.has(playlistId)) {
      this.degraded.delete(playlistId);
      return this.readAnonymously(playlistId, signal);
    }
    let list: PlaylistFetchResult;
    try {
      list = await this.anonymous.getPlaylist(playlistId, signal);
    } catch (error) {
      throw error instanceof NotPublicError ? failure : error;
    }
    this.logger.warn(`Playlist ${playlistId} was read without the account, songs are only added: ${errorMessage(failure)}`);
    this.degraded.add(playlistId);
    return { ...list, degraded: true, revision: list.revision === undefined ? undefined : `degraded:${list.revision}` };
  }

  async inspect(playlistId: string, signal?: AbortSignal): Promise<InspectedPlaylist> {
    let failure: unknown;
    if (this.accountSession() !== "none") {
      try {
        const listed = await this.findInLibrary(playlistId, INSPECT_MAX_AGE_MS, signal);
        if (listed !== undefined) {
          const page = await readAccountPage(this.account, playlistId, 0, signal);
          const { isPrivate } = await this.viewAnonymously(playlistId, signal);
          return {
            playlistId,
            name: listed.name,
            coverUrl: listed.coverUrl,
            total: page.total ?? listed.total,
            unavailable: page.unavailable,
            isPrivate,
            origin: "account",
          };
        }
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        failure = error;
      }
    }
    try {
      return await this.anonymous.inspect(playlistId, signal);
    } catch (error) {
      if (!(error instanceof NotPublicError)) {
        throw error;
      }
      throw failure ?? this.explain(error);
    }
  }

  enrich(track: SpotifyTrack, signal?: AbortSignal): Promise<SpotifyTrack> {
    return this.anonymous.enrich(track, signal);
  }

  async findRandomPlaylist(signal?: AbortSignal): Promise<RandomPlaylist> {
    const picked = await this.anonymous.findRandomPlaylist(signal);
    this.notInLibrary.add(picked.playlistId);
    return picked;
  }

  private async readWithAccount(playlistId: string, signal?: AbortSignal): Promise<PlaylistFetchResult> {
    let { isPrivate, revision } = await this.viewAnonymously(playlistId, signal);
    let matches = true;
    let read = await readAccountPlaylist(this.account, playlistId, revision, signal);
    if (read === undefined) {
      this.logger.debug(`Playlist ${playlistId}: the account and the public page show different versions`);
      try {
        const list = await this.readAnonymously(playlistId, signal);
        if (list.source === "full") {
          return list;
        }
        matches = false;
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        isPrivate = error instanceof NotPublicError;
        matches = isPrivate;
        if (isPrivate) {
          this.notPublic.add(playlistId);
        }
      }
      revision = undefined;
      read = await readAccountPlaylist(this.account, playlistId, undefined, signal);
    }
    if (read === undefined) {
      throw new Error(`Playlist ${playlistId} could not be read with the account`);
    }
    const { snapshotId, ...list } = read;
    const key = isPrivate ? `account:${snapshotId}` : revision === undefined ? undefined : `anon:${revision}`;
    return { ...list, source: "full", origin: "account", isPrivate, complete: list.complete && matches, revision: matches ? key : undefined };
  }

  private async readAnonymously(playlistId: string, signal?: AbortSignal): Promise<PlaylistFetchResult> {
    try {
      const list = await this.anonymous.getPlaylist(playlistId, signal);
      return { ...list, revision: list.revision === undefined ? undefined : `anon:${list.revision}` };
    } catch (error) {
      throw error instanceof NotPublicError ? this.explain(error) : error;
    }
  }

  private async viewAnonymously(playlistId: string, signal?: AbortSignal): Promise<AnonymousView> {
    try {
      const revision = await this.anonymous.getRevision(playlistId, signal);
      this.notPublic.delete(playlistId);
      return { isPrivate: false, revision };
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      if (error instanceof NotPublicError) {
        this.notPublic.add(playlistId);
      }
      return { isPrivate: this.notPublic.has(playlistId), revision: undefined };
    }
  }

  private async findInLibrary(playlistId: string, maxAgeMs: number, signal?: AbortSignal): Promise<AccountPlaylist | undefined> {
    const library = await this.account.playlists(maxAgeMs, signal);
    const listed = library.find((playlist) => playlist.playlistId === playlistId && !playlist.ownedBySpotify);
    if (listed === undefined) {
      this.notInLibrary.add(playlistId);
    } else {
      this.notInLibrary.delete(playlistId);
    }
    return listed;
  }

  private async libraryWorks(signal?: AbortSignal): Promise<boolean> {
    try {
      await this.account.playlists(this.watchIntervalMs(), signal);
      return true;
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      return false;
    }
  }

  private explain(cause?: unknown): Error {
    const { status } = this.account.state();
    if (status === "connected") {
      return new NotPublicError("The playlist is not public and is not in the library of the connected Spotify account", { cause });
    }
    return new AccountRequiredError(
      status === "expired"
        ? "The playlist is not public and the Spotify login expired. Connect the account again"
        : "The playlist does not exist or is private. Connect a Spotify account that can open it",
      { cause },
    );
  }
}
