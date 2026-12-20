import type { PlaylistOrigin, SpotifyPlaylist, SpotifyTrack } from "../types/index.js";
import type { InspectedPlaylist } from "../web/api.js";
import { errorMessage, rootLogger, type Logger } from "../utils/logger.js";
import { abortableSleep } from "../utils/duration.js";
import { NonRetryableError, withRetry } from "../utils/retry.js";
import { EMBED_BASE, NotPublicError, fetchEmbedPage, type EmbedSession } from "./embedPage.js";
import { SpotifyClientTokenProvider, type ClientTokenProvider } from "./clientToken.js";
import { QueryHashProvider } from "./queryHash.js";
import { SpotifyStatusError, pathfinderQuery, spotifyGet, type PathfinderContext } from "./pathfinder.js";

export const EMBED_TRACK_LIST_CAP = 100;
const PAGE_SIZE = 100;
const MAX_READS = 3;
const PLAYLIST_SERVICE_URL = "https://spclient.wg.spotify.com/playlist/v2/playlist";
const IMAGE_SIZE_PATTERN = /^\/(?:image\/[0-9a-f]{16}|\d+\/)/;
const TRACK_URI_PATTERN = /^spotify:track:([a-zA-Z0-9]+)$/;
const PLAYLIST_URI_PATTERN = /^spotify:playlist:([a-zA-Z0-9]+)$/;
const TOKEN_MARGIN_MS = 30_000;
const TOKEN_REFERENCE_TRACK = "4uLU6hMCjMI75M1A2tKUQC";
const RANDOM_SEARCH_WORDS = [
  "rock", "pop", "indie", "jazz", "blues", "soul", "funk", "disco", "reggae", "latin",
  "salsa", "flamenco", "metal", "punk", "folk", "country", "classical", "lofi", "chill",
  "summer", "road trip", "party", "workout", "focus", "sleep", "rain", "coffee", "night",
  "80s", "90s", "2000s", "acoustic", "piano", "guitar", "dance", "house", "techno",
  "hip hop", "rap", "r&b", "k-pop", "anime", "soundtrack", "retro", "love", "sad", "happy",
];

interface EmbedImage {
  readonly url: string;
  readonly maxWidth?: number | null;
}

interface EmbedPlaylistTrackItem {
  readonly uri: string;
  readonly title: string;
  readonly subtitle: string;
  readonly duration: number;
  readonly entityType: string;
  readonly isPlayable: boolean;
}

interface EmbedPlaylistEntity {
  readonly name?: string;
  readonly trackList: readonly EmbedPlaylistTrackItem[];
  readonly coverArt?: { readonly sources?: readonly PartnerImageSource[] } | null;
  readonly visualIdentity?: { readonly image?: readonly EmbedImage[] } | null;
}

interface EmbedTrackEntity {
  readonly artists: readonly { readonly name: string }[];
  readonly releaseDate?: { readonly isoString: string } | null;
  readonly visualIdentity?: { readonly image?: readonly EmbedImage[] } | null;
}

interface PartnerImageSource {
  readonly url?: string;
  readonly width?: number | null;
}

interface PartnerTrackData {
  readonly __typename?: string;
  readonly uri?: string;
  readonly name?: string;
  readonly trackDuration?: { readonly totalMilliseconds?: number };
  readonly playability?: { readonly playable?: boolean };
  readonly artists?: { readonly items?: readonly { readonly profile?: { readonly name?: string } }[] };
  readonly albumOfTrack?: {
    readonly name?: string;
    readonly date?: { readonly isoString?: string };
    readonly coverArt?: { readonly sources?: readonly PartnerImageSource[] };
  };
}

interface PartnerPlaylistData {
  readonly playlistV2?: {
    readonly name?: string;
    readonly revisionId?: string;
    readonly images?: { readonly items?: readonly { readonly sources?: readonly PartnerImageSource[] }[] };
    readonly content?: {
      readonly totalCount?: number;
      readonly items?: readonly { readonly itemV2?: { readonly data?: PartnerTrackData } }[];
    };
  };
}

type PartnerPlaylist = NonNullable<PartnerPlaylistData["playlistV2"]>;
type PartnerPlaylistPage = PartnerPlaylist & { readonly content: NonNullable<PartnerPlaylist["content"]> };

interface PartnerSearchData {
  readonly searchV2?: {
    readonly playlists?: {
      readonly items?: readonly { readonly data?: { readonly uri?: string; readonly name?: string } }[];
    };
  };
}

export interface RandomPlaylist {
  readonly playlistId: string;
  readonly name: string;
}

export interface PlaylistFetchResult extends SpotifyPlaylist {
  readonly source: "full" | "embed";
  readonly coverUrl?: string | undefined;
  readonly revision?: string | undefined;
  readonly origin?: PlaylistOrigin;
  readonly degraded?: boolean;
  readonly unavailableIds?: readonly string[];
  readonly name?: string | undefined;
  readonly isPrivate?: boolean;
}

export type AccountSessionHealth = "none" | "active" | "failing";

type FullPlaylist = Omit<PlaylistFetchResult, "source">;

export interface PlaylistSource {
  getRevision?(playlistId: string, signal?: AbortSignal): Promise<string>;
  getPlaylist(playlistId: string, signal?: AbortSignal): Promise<PlaylistFetchResult>;
  enrich?(track: SpotifyTrack, signal?: AbortSignal): Promise<SpotifyTrack>;
  findRandomPlaylist?(signal?: AbortSignal): Promise<RandomPlaylist>;
  accountSession?(): AccountSessionHealth;
}

export interface SpotifyClientOptions {
  readonly logger?: Logger;
  readonly clientTokens?: ClientTokenProvider;
  readonly pageDelayMs?: number;
  readonly random?: () => number;
}

function largestImage<T>(items: readonly T[] | undefined, width: (item: T) => number, url: (item: T) => string | undefined): string | undefined {
  if (!items || items.length === 0) {
    return undefined;
  }
  return url(items.reduce((best, item) => (width(item) > width(best) ? item : best)));
}

function imageId(url: string): string {
  return URL.canParse(url) ? new URL(url).pathname.replace(IMAGE_SIZE_PATTERN, "") : url;
}

function currentCover(embedUrl: string | undefined, fullUrl: string | undefined): string | undefined {
  if (embedUrl === undefined || fullUrl === undefined) {
    return embedUrl ?? fullUrl;
  }
  return imageId(embedUrl) === imageId(fullUrl) ? embedUrl : fullUrl;
}

export function parseYear(isoString: string | undefined): number | undefined {
  if (isoString === undefined || isoString === "") {
    return undefined;
  }
  const year = new Date(isoString).getUTCFullYear();
  return Number.isFinite(year) ? year : undefined;
}

function mapEmbedTracks(entity: EmbedPlaylistEntity): SpotifyPlaylist {
  const seen = new Map<string, SpotifyTrack>();
  let unavailable = 0;
  entity.trackList.forEach((item, index) => {
    if (item.entityType !== "track") {
      return;
    }
    if (!item.isPlayable || item.title.trim() === "") {
      unavailable += 1;
      return;
    }
    const id = TRACK_URI_PATTERN.exec(item.uri)?.[1];
    if (!id || seen.has(id)) {
      return;
    }
    seen.set(id, {
      id,
      title: item.title,
      artists: [item.subtitle],
      album: undefined,
      durationMs: item.duration,
      position: index + 1,
      releaseYear: undefined,
      coverUrl: undefined,
    });
  });
  const tracks = [...seen.values()];
  return { tracks, unavailable, complete: entity.trackList.length < EMBED_TRACK_LIST_CAP };
}

function embedCover(entity: EmbedPlaylistEntity): string | undefined {
  return (
    largestImage(entity.visualIdentity?.image, (i) => i.maxWidth ?? 0, (i) => i.url) ??
    largestImage(entity.coverArt?.sources, (s) => s.width ?? 0, (s) => s.url)
  );
}

function mapPartnerTrack(data: PartnerTrackData, position: number): SpotifyTrack | "unavailable" | undefined {
  if (data.__typename !== "Track") {
    return undefined;
  }
  const id = TRACK_URI_PATTERN.exec(data.uri ?? "")?.[1];
  const title = (data.name ?? "").trim();
  if (!id || title === "" || data.playability?.playable === false) {
    return "unavailable";
  }
  const artists = (data.artists?.items ?? [])
    .map((artist) => artist.profile?.name ?? "")
    .filter((name) => name !== "");
  return {
    id,
    title,
    artists: artists.length > 0 ? artists : ["Unknown Artist"],
    album: data.albumOfTrack?.name || undefined,
    durationMs: data.trackDuration?.totalMilliseconds ?? 0,
    position,
    releaseYear: parseYear(data.albumOfTrack?.date?.isoString),
    coverUrl: largestImage(data.albumOfTrack?.coverArt?.sources, (s) => s.width ?? 0, (s) => s.url),
  };
}

export class SpotifyClient implements PlaylistSource {
  private readonly logger: Logger;
  private readonly clientTokens: ClientTokenProvider;
  private readonly hashes = new QueryHashProvider();
  private readonly pageDelayMs: number;
  private readonly random: () => number;
  private accessToken: string | undefined;
  private accessTokenExpiresAtMs = 0;

  constructor(options: SpotifyClientOptions = {}) {
    this.logger = options.logger ?? rootLogger.child("spotify");
    this.clientTokens = options.clientTokens ?? new SpotifyClientTokenProvider();
    this.pageDelayMs = options.pageDelayMs ?? 250;
    this.random = options.random ?? Math.random;
  }

  private rememberSession(session: EmbedSession | undefined): void {
    if (session?.accessToken) {
      this.accessToken = session.accessToken;
      this.accessTokenExpiresAtMs = session.accessTokenExpirationTimestampMs - TOKEN_MARGIN_MS;
    }
  }

  private async getAccessToken(forceRefresh: boolean, signal?: AbortSignal): Promise<string> {
    if (!forceRefresh && this.accessToken !== undefined && Date.now() < this.accessTokenExpiresAtMs) {
      return this.accessToken;
    }
    const page = await fetchEmbedPage<unknown>(`${EMBED_BASE}/track/${TOKEN_REFERENCE_TRACK}`, signal);
    if (!page.session?.accessToken) {
      throw new Error("Spotify did not provide an anonymous access token");
    }
    this.rememberSession(page.session);
    return page.session.accessToken;
  }

  private context(): PathfinderContext {
    return {
      getAccessToken: (force, signal) => this.getAccessToken(force, signal),
      clientTokens: this.clientTokens,
      hashes: this.hashes,
      logger: this.logger,
    };
  }

  async getRevision(playlistId: string, signal?: AbortSignal): Promise<string> {
    const url = `${PLAYLIST_SERVICE_URL}/${playlistId}/metadata`;
    const response = await spotifyGet(this.context(), "playlist revision", url, signal).catch((error: unknown) => {
      if (error instanceof SpotifyStatusError && (error.status === 403 || error.status === 404)) {
        throw new NotPublicError(`The playlist does not exist or is not public (status ${error.status})`, { cause: error });
      }
      throw error;
    });
    const { revision } = (await response.json()) as { readonly revision?: string };
    if (!revision) {
      throw new Error("Spotify returned no playlist revision");
    }
    return revision;
  }

  private async fetchFullPlaylist(playlistId: string, signal?: AbortSignal): Promise<FullPlaylist> {
    for (let read = 1; read <= MAX_READS; read += 1) {
      const playlist = await this.readPages(playlistId, signal);
      if (playlist !== undefined) {
        return playlist;
      }
      this.logger.debug(`Playlist ${playlistId} changed while it was being read, reading it again`);
    }
    throw new Error("the playlist kept changing while it was being read");
  }

  private async fetchPage(playlistId: string, offset: number, signal?: AbortSignal): Promise<PartnerPlaylistPage> {
    const variables = { uri: `spotify:playlist:${playlistId}`, offset, limit: PAGE_SIZE, enableWatchFeedEntrypoint: false };
    const data = (await withRetry(() => pathfinderQuery(this.context(), "fetchPlaylist", variables, signal), {
      signal,
    })) as PartnerPlaylistData | undefined;
    const playlist = data?.playlistV2;
    if (playlist?.content === undefined) {
      throw new NonRetryableError(`Spotify returned no playlist data for ${playlistId}`);
    }
    return { ...playlist, content: playlist.content };
  }

  async inspect(playlistId: string, signal?: AbortSignal): Promise<InspectedPlaylist> {
    const page = await fetchEmbedPage<EmbedPlaylistEntity>(`${EMBED_BASE}/playlist/${playlistId}`, signal);
    this.rememberSession(page.session);
    const embed = {
      playlistId,
      name: page.entity.name ?? "",
      coverUrl: embedCover(page.entity),
      total: page.entity.trackList.length,
      unavailable: mapEmbedTracks(page.entity).unavailable,
      isPrivate: false,
      origin: "anonymous" as const,
    };
    if (embed.total < EMBED_TRACK_LIST_CAP) {
      return embed;
    }
    try {
      const { content } = await this.fetchPage(playlistId, 0, signal);
      return { ...embed, total: content.totalCount ?? embed.total };
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      this.logger.debug(`The size of playlist ${playlistId} is unknown: ${errorMessage(error)}`);
      return embed;
    }
  }

  private async readPages(playlistId: string, signal?: AbortSignal): Promise<FullPlaylist | undefined> {
    const collected = new Map<string, SpotifyTrack>();
    let revision: string | undefined;
    let name: string | undefined;
    let coverUrl: string | undefined;
    let unavailable = 0;
    const unavailableIds: string[] = [];
    let offset = 0;
    let total = 0;

    for (;;) {
      const page = await this.fetchPage(playlistId, offset, signal);
      const { content } = page;
      if (offset === 0) {
        revision = page.revisionId;
        name = page.name;
        coverUrl = largestImage(page.images?.items?.[0]?.sources, (s) => s.width ?? 0, (s) => s.url);
      } else if (page.revisionId !== revision) {
        return undefined;
      }
      const items = content.items ?? [];
      total = content.totalCount ?? Number.POSITIVE_INFINITY;
      this.logger.debug(`Playlist ${playlistId}: page at offset ${offset}, ${items.length} items of ${total}`);

      items.forEach((item, index) => {
        const mapped = item.itemV2?.data ? mapPartnerTrack(item.itemV2.data, offset + index + 1) : undefined;
        if (mapped === "unavailable") {
          unavailable += 1;
          unavailableIds.push(...(TRACK_URI_PATTERN.exec(item.itemV2?.data?.uri ?? "")?.slice(1) ?? []));
        } else if (mapped !== undefined && !collected.has(mapped.id)) {
          collected.set(mapped.id, mapped);
        }
      });

      offset += items.length;
      if (items.length === 0 || offset >= total) {
        break;
      }
      if (this.pageDelayMs > 0) {
        await abortableSleep(this.pageDelayMs, signal);
      }
    }
    return { tracks: [...collected.values()], unavailable, unavailableIds, complete: offset >= total, revision, name, coverUrl };
  }

  async getPlaylist(playlistId: string, signal?: AbortSignal): Promise<PlaylistFetchResult> {
    const page = await fetchEmbedPage<EmbedPlaylistEntity>(`${EMBED_BASE}/playlist/${playlistId}`, signal);
    this.rememberSession(page.session);
    const coverUrl = embedCover(page.entity);
    const common = { origin: "anonymous", isPrivate: false } as const;
    const embed: PlaylistFetchResult = { ...mapEmbedTracks(page.entity), ...common, source: "embed", name: page.entity.name, coverUrl };

    if (!page.session?.accessToken) {
      this.logger.warn("Spotify exposed no session token; using the embed list (max 100 tracks)");
      return embed;
    }
    try {
      const full = await this.fetchFullPlaylist(playlistId, signal);
      const trusted = full.complete && full.tracks.length > 0;
      if (!trusted && full.tracks.length < embed.tracks.length) {
        this.logger.warn(
          `Full list returned ${full.tracks.length} tracks but the embed page listed ${embed.tracks.length}; using the embed list`,
        );
        return embed;
      }
      return { ...full, ...common, source: "full", name: full.name ?? page.entity.name, coverUrl: currentCover(coverUrl, full.coverUrl) };
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      this.logger.warn(
        `Full track list unavailable (${errorMessage(error)}); using the embed list (max ${EMBED_TRACK_LIST_CAP} tracks)`,
      );
      return embed;
    }
  }

  async enrich(track: SpotifyTrack, signal?: AbortSignal): Promise<SpotifyTrack> {
    if (track.coverUrl !== undefined && track.releaseYear !== undefined) {
      return track;
    }
    const page = await fetchEmbedPage<EmbedTrackEntity>(`${EMBED_BASE}/track/${track.id}`, signal);
    this.rememberSession(page.session);
    const entity = page.entity;
    return {
      ...track,
      artists: entity.artists.length > 0 ? entity.artists.map((artist) => artist.name) : track.artists,
      releaseYear: track.releaseYear ?? parseYear(entity.releaseDate?.isoString),
      coverUrl:
        track.coverUrl ??
        largestImage(entity.visualIdentity?.image, (i) => i.maxWidth ?? 0, (i) => i.url),
    };
  }

  async findRandomPlaylist(signal?: AbortSignal): Promise<RandomPlaylist> {
    const word = RANDOM_SEARCH_WORDS[Math.floor(this.random() * RANDOM_SEARCH_WORDS.length)] ?? "music";
    const data = (await pathfinderQuery(
      this.context(),
      "searchPlaylists",
      {
        searchTerm: word,
        offset: 0,
        limit: 30,
        numberOfTopResults: 5,
        includeAudiobooks: false,
        includePreReleases: false,
        includeLocalConcertsField: false,
        includeArtistHasConcertsField: false,
        includeAuthors: false,
      },
      signal,
    )) as PartnerSearchData | undefined;

    const found = (data?.searchV2?.playlists?.items ?? []).flatMap((item) => {
      const id = PLAYLIST_URI_PATTERN.exec(item.data?.uri ?? "")?.[1];
      return id && item.data?.name ? [{ playlistId: id, name: item.data.name }] : [];
    });
    const picked = found[Math.floor(this.random() * found.length)];
    if (picked === undefined) {
      throw new Error(`Spotify search for "${word}" returned no public playlists`);
    }
    this.logger.debug(`Random search "${word}": ${found.length} playlists, picked "${picked.name}"`);
    return picked;
  }
}
