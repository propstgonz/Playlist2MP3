import { readFile } from "node:fs/promises";
import NodeID3 from "node-id3";
import type { SpotifyTrack } from "../types/index.js";
import { errorMessage, type Logger } from "../utils/logger.js";
import { writeFileAtomic } from "../filesystem/files.js";

const COVER_TIMEOUT_MS = 15_000;
export const ALBUM_ARTIST = "Various Artists";

export class TaggingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaggingError";
  }
}

export async function fetchCover(url: string, logger: Logger): Promise<Buffer | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(COVER_TIMEOUT_MS) });
    if (!response.ok) {
      logger.warn(`Cover art download failed with status ${response.status}`);
      return undefined;
    }
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    logger.warn(`Cover art download failed (${errorMessage(error)})`);
    return undefined;
  }
}

export async function retag(filePath: string, album: string, trackNumber: number | undefined): Promise<void> {
  const tags: NodeID3.Tags = {
    album,
    performerInfo: ALBUM_ARTIST,
    ...(trackNumber !== undefined ? { trackNumber: String(trackNumber) } : {}),
  };
  let updated: Buffer;
  try {
    updated = await NodeID3.Promise.update(tags, await readFile(filePath));
  } catch (error) {
    throw new TaggingError(`Could not update ID3 tags: ${errorMessage(error)}`);
  }
  await writeFileAtomic(filePath, updated);
}

export async function tagMp3(filePath: string, track: SpotifyTrack, album: string, logger: Logger): Promise<void> {
  const cover = track.coverUrl ? await fetchCover(track.coverUrl, logger) : undefined;
  const tags: NodeID3.Tags = {
    title: track.title,
    artist: track.artists.join(", "),
    performerInfo: ALBUM_ARTIST,
    album,
    trackNumber: String(track.position),
    ...(track.releaseYear !== undefined ? { year: String(track.releaseYear) } : {}),
    userDefinedText: [
      { description: "SPOTIFY_TRACK_ID", value: track.id },
      ...(track.album !== undefined ? [{ description: "SPOTIFY_ALBUM", value: track.album }] : []),
    ],
    ...(cover
      ? {
          image: {
            mime: "image/jpeg",
            type: { id: 3, name: "front cover" },
            description: "cover",
            imageBuffer: cover,
          },
        }
      : {}),
  };
  const result = NodeID3.write(tags, filePath);
  if (result !== true) {
    throw new TaggingError(`Could not write ID3 tags: ${errorMessage(result)}`);
  }
}
