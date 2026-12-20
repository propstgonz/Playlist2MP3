import { coverOf, type ApiImage, type WebApiAccount } from "../account/account.js";
import type { SpotifyPlaylist, SpotifyTrack } from "../types/index.js";
import { parseYear } from "./spotify.js";

const PAGE_SIZE = 100;
const MAX_READS = 3;
const PLAYABLE_RESTRICTIONS: readonly (string | undefined)[] = ["explicit", "product"];

interface ApiTrack {
  readonly type?: string;
  readonly id?: string | null;
  readonly name?: string | null;
  readonly duration_ms?: number;
  readonly is_local?: boolean;
  readonly is_playable?: boolean;
  readonly linked_from?: { readonly id?: string } | null;
  readonly restrictions?: { readonly reason?: string } | null;
  readonly artists?: readonly { readonly name?: string | null }[];
  readonly album?: {
    readonly name?: string | null;
    readonly release_date?: string | null;
    readonly images?: readonly ApiImage[] | null;
  } | null;
}

interface ApiEntry {
  readonly is_local?: boolean;
  readonly item?: ApiTrack | null;
  readonly track?: ApiTrack | null;
}

interface ApiPage {
  readonly items?: readonly (ApiEntry | null)[];
  readonly total?: number;
}

interface ApiHeader {
  readonly snapshot_id?: string;
  readonly name?: string;
  readonly images?: readonly ApiImage[] | null;
}

export interface AccountPlaylistRead extends SpotifyPlaylist {
  readonly snapshotId: string;
  readonly name: string | undefined;
  readonly coverUrl: string | undefined;
}

interface MappedPage {
  readonly tracks: readonly SpotifyTrack[];
  readonly unavailable: number;
  readonly length: number;
  readonly total: number | undefined;
}

function isUnavailable(track: ApiTrack): boolean {
  const reason = track.restrictions?.reason;
  return !PLAYABLE_RESTRICTIONS.includes(reason) && (track.is_playable === false || reason === "market");
}

function mapEntry(entry: ApiEntry | null, position: number): SpotifyTrack | "unavailable" | undefined {
  const track = entry === null || entry.item === undefined ? entry?.track : entry.item;
  if (entry?.is_local || track?.is_local) {
    return undefined;
  }
  if (!track) {
    return "unavailable";
  }
  if (track.type !== undefined && track.type !== "track") {
    return undefined;
  }
  const id = track.linked_from?.id ?? track.id;
  const title = (track.name ?? "").trim();
  if (!id || title === "" || isUnavailable(track)) {
    return "unavailable";
  }
  const artists = (track.artists ?? []).flatMap((artist) => (artist.name ? [artist.name] : []));
  return {
    id,
    title,
    artists: artists.length > 0 ? artists : ["Unknown Artist"],
    album: track.album?.name || undefined,
    durationMs: track.duration_ms ?? 0,
    position,
    releaseYear: parseYear(track.album?.release_date ?? undefined),
    coverUrl: coverOf(track.album?.images),
  };
}

export async function readAccountPage(
  account: WebApiAccount,
  playlistId: string,
  offset: number,
  signal?: AbortSignal,
): Promise<MappedPage> {
  const page = await account.get<ApiPage>(
    `/playlists/${encodeURIComponent(playlistId)}/items?limit=${PAGE_SIZE}&offset=${offset}&additional_types=track,episode`,
    signal,
  );
  if (!Array.isArray(page.items)) {
    throw new Error(`Spotify returned no items for playlist ${playlistId}`);
  }
  const mapped = page.items.map((entry: ApiEntry | null, index: number) => mapEntry(entry, offset + index + 1));
  return {
    tracks: mapped.filter((track): track is SpotifyTrack => typeof track === "object"),
    unavailable: mapped.filter((track) => track === "unavailable").length,
    length: page.items.length,
    total: page.total,
  };
}

async function readHeader(account: WebApiAccount, playlistId: string, signal?: AbortSignal): Promise<ApiHeader & { readonly snapshot_id: string }> {
  const header = await account.get<ApiHeader>(`/playlists/${encodeURIComponent(playlistId)}?fields=snapshot_id,name,images`, signal);
  if (!header.snapshot_id) {
    throw new Error(`Spotify returned no version for playlist ${playlistId}`);
  }
  return { ...header, snapshot_id: header.snapshot_id };
}

export async function readAccountPlaylist(
  account: WebApiAccount,
  playlistId: string,
  expectedSnapshot: string | undefined,
  signal?: AbortSignal,
): Promise<AccountPlaylistRead | undefined> {
  for (let read = 1; read <= MAX_READS; read += 1) {
    const header = await readHeader(account, playlistId, signal);
    if (expectedSnapshot !== undefined && header.snapshot_id !== expectedSnapshot) {
      return undefined;
    }
    const tracks = new Map<string, SpotifyTrack>();
    let unavailable = 0;
    let offset = 0;
    let total = 0;
    for (;;) {
      const page = await readAccountPage(account, playlistId, offset, signal);
      for (const track of page.tracks) {
        if (!tracks.has(track.id)) {
          tracks.set(track.id, track);
        }
      }
      unavailable += page.unavailable;
      offset += page.length;
      total = page.total ?? Number.POSITIVE_INFINITY;
      if (page.length === 0 || offset >= total) {
        break;
      }
    }
    if ((await readHeader(account, playlistId, signal)).snapshot_id === header.snapshot_id) {
      return {
        tracks: [...tracks.values()],
        unavailable,
        complete: offset >= total,
        snapshotId: header.snapshot_id,
        name: header.name,
        coverUrl: coverOf(header.images),
      };
    }
  }
  throw new Error("The playlist kept changing while it was being read with the account");
}
