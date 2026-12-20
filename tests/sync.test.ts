import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { AppConfig, SpotifyTrack, SyncMode } from "../src/types/index.js";
import type { PipelineOps } from "../src/downloader/pipeline.js";
import type { PlaylistFetchResult, PlaylistSource } from "../src/playlist/spotify.js";
import { commitFile } from "../src/filesystem/files.js";
import { describeCycle, runCycle } from "../src/sync/cycle.js";
import { previewRemovals } from "../src/sync/preview.js";
import { rootLogger } from "../src/utils/logger.js";
import { makeConfig, makeTrack, withTempDir } from "./helpers.js";

interface FakeSource extends PlaylistSource {
  readonly lists: Map<string, PlaylistFetchResult>;
}

function fakeSource(lists: Record<string, readonly SpotifyTrack[]>, failing: readonly string[] = []): FakeSource {
  const map = new Map(
    Object.entries(lists).map(([id, tracks]) => [id, { tracks, unavailable: 0, complete: true, source: "full" as const }]),
  );
  return {
    lists: map,
    getPlaylist: async (id) => {
      if (failing.includes(id)) {
        throw new Error(`playlist ${id} is broken`);
      }
      const found = map.get(id);
      if (!found) {
        throw new Error(`unknown playlist ${id}`);
      }
      return found;
    },
    findRandomPlaylist: async () => ({ playlistId: "random", name: "Random Mix" }),
  };
}

interface FakeOps extends PipelineOps {
  readonly resolved: string[];
  readonly retagged: string[];
  readonly numbers: string[];
  readonly images: string[];
  maxActive: number;
}

function fakeOps(failIds: readonly string[] = []): FakeOps {
  let active = 0;
  const result: FakeOps = {
    resolved: [],
    retagged: [],
    numbers: [],
    images: [],
    maxActive: 0,
    resolve: async (track) => {
      result.resolved.push(track.id);
      if (failIds.includes(track.id)) {
        throw new Error("no faithful version found");
      }
      return {
        candidate: { source: "ytmusic", url: `u-${track.id}`, title: track.title, track: track.title, artists: [...track.artists], channel: "", album: undefined, durationSec: 200 },
        doubtful: false,
      };
    },
    download: async (_source, tempDir, trackId) => {
      active += 1;
      result.maxActive = Math.max(result.maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      const path = join(tempDir, `${trackId}-${Math.random().toString(36).slice(2)}.mp3`);
      await writeFile(path, `audio-${trackId}`);
      return path;
    },
    tag: async () => undefined,
    retag: async (path, album, trackNumber) => {
      result.retagged.push(`${basename(path)}|${album}`);
      result.numbers.push(`${basename(path)}#${trackNumber}`);
    },
    fetchImage: async (url) => {
      result.images.push(url);
      return Buffer.from(`image-${url}`);
    },
    commit: commitFile,
  };
  return result;
}

function playlists(...entries: [string, string, SyncMode?][]): AppConfig["playlists"] {
  return entries.map(([name, playlistId, mode]) => ({ name, playlistId, url: `https://open.spotify.com/playlist/${playlistId}`, mode: mode ?? "mirror", enabled: true }));
}

async function cycle(config: AppConfig, source: PlaylistSource, ops: PipelineOps, root: string) {
  const tempDir = join(root, "tmp");
  await mkdir(tempDir, { recursive: true });
  return runCycle(config, { source, ops, musicDir: join(root, "music"), tempDir, logger: rootLogger });
}

async function files(root: string, playlist: string): Promise<string[]> {
  return (await readdir(join(root, "music", playlist))).sort();
}

const a = makeTrack("a1", "Alpha", { position: 1 });
const b = makeTrack("b2", "Beta", { position: 2 });
const c = makeTrack("c3", "Gamma", { position: 3 });

test("first sync downloads everything and writes the folder index and the m3u", async () => {
  await withTempDir(async (root) => {
    const summary = await cycle(makeConfig({ playlists: playlists(["Rock", "p1"]) }), fakeSource({ p1: [a, b] }), fakeOps(), root);
    assert.equal(summary.playlists[0]?.downloaded, 2);
    assert.deepEqual(await files(root, "Rock"), [".playlist2mp3.json", "Artist - Alpha.mp3", "Artist - Beta.mp3", "Rock.m3u"]);
    const m3u = await readFile(join(root, "music", "Rock", "Rock.m3u"), "utf8");
    assert.equal(m3u.indexOf("Alpha") < m3u.indexOf("Beta"), true);
  });
});

test("an unchanged playlist causes zero work on the next cycle", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a, b] });
    await cycle(config, source, fakeOps(), root);
    const ops = fakeOps();
    const summary = await cycle(config, source, ops, root);
    assert.deepEqual(ops.resolved, []);
    assert.equal(summary.playlists[0]?.unchanged, 2);
    assert.equal(summary.playlists[0]?.downloaded, 0);
  });
});

test("mirror mode removes songs that left Spotify but never touches your own files", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a, b] });
    await cycle(config, source, fakeOps(), root);
    await writeFile(join(root, "music", "Rock", "My own recording.mp3"), "mine");
    await writeFile(join(root, "music", "Rock", "cover.jpg"), "img");
    source.lists.set("p1", { tracks: [a], unavailable: 1, complete: true, source: "full" });
    const summary = await cycle(config, source, fakeOps(), root);
    assert.equal(summary.playlists[0]?.removed, 1);
    assert.deepEqual(await files(root, "Rock"), [".playlist2mp3.json", "Artist - Alpha.mp3", "My own recording.mp3", "Rock.m3u", "cover.jpg"]);
  });
});

test("incremental mode only adds", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1", "incremental"]) });
    const source = fakeSource({ p1: [a, b] });
    await cycle(config, source, fakeOps(), root);
    source.lists.set("p1", { tracks: [a, c], unavailable: 0, complete: true, source: "full" });
    const summary = await cycle(config, source, fakeOps(), root);
    assert.equal(summary.playlists[0]?.removed, 0);
    assert.equal(summary.playlists[0]?.downloaded, 1);
    assert.deepEqual(await files(root, "Rock"), [".playlist2mp3.json", "Artist - Alpha.mp3", "Artist - Beta.mp3", "Artist - Gamma.mp3", "Rock.m3u"]);
  });
});

test("an incomplete track list never deletes anything", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a, b] });
    await cycle(config, source, fakeOps(), root);
    source.lists.set("p1", { tracks: [a], unavailable: 0, complete: false, source: "embed" });
    const summary = await cycle(config, source, fakeOps(), root);
    assert.equal(summary.playlists[0]?.removed, 0);
    assert.equal((await files(root, "Rock")).includes("Artist - Beta.mp3"), true);
  });
});

test("dry run reports the plan and writes nothing at all", async () => {
  await withTempDir(async (root) => {
    const ops = fakeOps();
    const summary = await cycle(makeConfig({ dryRun: true, playlists: playlists(["Rock", "p1"]) }), fakeSource({ p1: [a, b] }), ops, root);
    assert.equal(summary.playlists[0]?.downloaded, 2);
    assert.deepEqual(ops.resolved, []);
    assert.deepEqual(await readdir(join(root, "music")).catch(() => []), []);
    assert.equal(describeCycle(summary, true).includes("2 would be downloaded"), true);
  });
});

test("adopts the MP3s already in a folder without downloading them again", async () => {
  await withTempDir(async (root) => {
    await mkdir(join(root, "music", "Rock"), { recursive: true });
    await writeFile(join(root, "music", "Rock", "Artist - Alpha.mp3"), "old download");
    const ops = fakeOps();
    const summary = await cycle(makeConfig({ playlists: playlists(["Rock", "p1"]) }), fakeSource({ p1: [a, b] }), ops, root);
    assert.deepEqual(ops.resolved, ["b2"]);
    assert.equal(summary.playlists[0]?.unchanged, 1);
    const index = JSON.parse(await readFile(join(root, "music", "Rock", ".playlist2mp3.json"), "utf8")) as { tracks: Record<string, unknown> };
    assert.deepEqual(Object.keys(index.tracks).sort(), ["a1", "b2"]);
  });
});

test("after a failed or interrupted cycle only the missing songs are retried", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a, b, c] });
    const first = await cycle(config, source, fakeOps(["b2"]), root);
    assert.equal(first.playlists[0]?.failed, 1);
    assert.equal((await files(root, "Rock")).includes("Artist - Beta.mp3"), false);
    const ops = fakeOps();
    await cycle(config, source, ops, root);
    assert.deepEqual(ops.resolved, ["b2"]);
  });
});

test("one broken playlist does not stop the others", async () => {
  await withTempDir(async (root) => {
    const summary = await cycle(
      makeConfig({ playlists: playlists(["Broken", "bad"], ["Rock", "p1"]) }),
      fakeSource({ p1: [a] }, ["bad"]),
      fakeOps(),
      root,
    );
    assert.equal(summary.playlists[0]?.error, "playlist bad is broken");
    assert.equal(summary.playlists[1]?.downloaded, 1);
    assert.equal(describeCycle(summary, false).includes("1 playlist errors"), true);
  });
});

test("the concurrency limit is shared by all playlists", async () => {
  await withTempDir(async (root) => {
    const many = (prefix: string) => Array.from({ length: 6 }, (_, i) => makeTrack(`${prefix}${i}`, `${prefix} ${i}`));
    const ops = fakeOps();
    await cycle(makeConfig({ concurrency: 2, playlists: playlists(["One", "p1"], ["Two", "p2"]) }), fakeSource({ p1: many("x"), p2: many("y") }), ops, root);
    assert.equal(ops.maxActive <= 2, true);
    assert.equal(ops.resolved.length, 12);
  });
});

test("the random playlist goes to its own folder, limited to maxTracks", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ random: { enabled: true, name: "Aleatoria", maxTracks: 2, mode: "mirror" } });
    const summary = await cycle(config, fakeSource({ random: [a, b, c] }), fakeOps(), root);
    assert.equal(summary.playlists[0]?.name, "Aleatoria");
    assert.equal(summary.playlists[0]?.downloaded, 2);
    assert.deepEqual(await files(root, "Aleatoria"), [".playlist2mp3.json", "Aleatoria.m3u", "Artist - Alpha.mp3", "Artist - Beta.mp3"]);
  });
});

test("existing files get the playlist album tag once, then never again", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a, b] });
    await mkdir(join(root, "music", "Rock"), { recursive: true });
    await writeFile(join(root, "music", "Rock", "Artist - Alpha.mp3"), "old download");
    await writeFile(join(root, "music", "Rock", ".playlist2mp3.json"), JSON.stringify({ version: 1, tracks: { b2: { file: "Artist - Beta.mp3" } } }));
    await writeFile(join(root, "music", "Rock", "Artist - Beta.mp3"), "indexed without album");
    const first = fakeOps();
    await cycle(config, source, first, root);
    assert.deepEqual(first.retagged.sort(), ["Artist - Alpha.mp3|Rock", "Artist - Beta.mp3|Rock"]);
    const second = fakeOps();
    await cycle(config, source, second, root);
    assert.deepEqual(second.retagged, []);
  });
});

test("a track with a very long name is saved under its exact planned name and is not downloaded again", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const long = makeTrack("l1", "x".repeat(195));
    const source = fakeSource({ p1: [long] });
    await cycle(config, source, fakeOps(), root);
    assert.equal((await files(root, "Rock")).includes(`Artist - ${"x".repeat(191)}.mp3`), true);
    const ops = fakeOps();
    await cycle(config, source, ops, root);
    assert.deepEqual(ops.resolved, []);
  });
});

test("an adopted file whose album tag could not be set is retagged on the next cycle", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a] });
    await cycle(config, source, fakeOps(), root);
    await writeFile(join(root, "music", "Rock", "Artist - Beta.mp3"), "old download");
    source.lists.set("p1", { tracks: [a, b], unavailable: 0, complete: true, source: "full" });
    await cycle(config, source, { ...fakeOps(), retag: async () => Promise.reject(new Error("file locked")) }, root);
    const next = fakeOps();
    await cycle(config, source, next, root);
    assert.equal(next.retagged.includes("Artist - Beta.mp3|Rock"), true);
  });
});

test("a random mirror folder still drops old songs when only the first maxTracks of a capped list are used", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ random: { enabled: true, name: "Aleatoria", maxTracks: 2, mode: "mirror" } });
    const source = fakeSource({ random: [a, b, c] });
    source.lists.set("random", { tracks: [a, b, c], unavailable: 0, complete: false, source: "embed" });
    await cycle(config, source, fakeOps(), root);
    source.lists.set("random", { tracks: [c, a, b], unavailable: 0, complete: false, source: "embed" });
    const summary = await cycle(config, source, fakeOps(), root);
    assert.equal(summary.playlists[0]?.removed, 1);
    assert.deepEqual(await files(root, "Aleatoria"), [".playlist2mp3.json", "Aleatoria.m3u", "Artist - Alpha.mp3", "Artist - Gamma.mp3"]);
  });
});

test("the playlist cover is saved once as <playlist>.jpg and replaced only when Spotify changes it", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a] });
    source.lists.set("p1", { tracks: [a], unavailable: 0, complete: true, source: "full", coverUrl: "cover-1" });
    const first = fakeOps();
    await cycle(config, source, first, root);
    const cover = join(root, "music", "Rock", "Rock.jpg");
    assert.equal(await readFile(cover, "utf8"), "image-cover-1");
    assert.deepEqual(first.images, ["cover-1"]);
    source.lists.set("p1", { tracks: [a], unavailable: 0, complete: true, source: "full", coverUrl: "https://image-cdn-ak.spotifycdn.com/image/one" });
    await cycle(config, source, fakeOps(), root);
    source.lists.set("p1", { tracks: [a], unavailable: 0, complete: true, source: "full", coverUrl: "https://image-cdn-fa.spotifycdn.com/image/one" });
    const second = fakeOps();
    await cycle(config, source, second, root);
    assert.deepEqual(second.images, []);
    source.lists.set("p1", { tracks: [a], unavailable: 0, complete: true, source: "full", coverUrl: "cover-2" });
    await cycle(config, source, fakeOps(), root);
    assert.equal(await readFile(cover, "utf8"), "image-cover-2");
  });
});

test("a <playlist>.jpg the user put in the folder is never replaced, and dry run saves no cover", async () => {
  await withTempDir(async (root) => {
    const source = fakeSource({ p1: [a] });
    source.lists.set("p1", { tracks: [a], unavailable: 0, complete: true, source: "full", coverUrl: "cover-1" });
    const dry = fakeOps();
    await cycle(makeConfig({ dryRun: true, playlists: playlists(["Rock", "p1"]) }), source, dry, root);
    assert.deepEqual(dry.images, []);
    await mkdir(join(root, "music", "Rock"), { recursive: true });
    await writeFile(join(root, "music", "Rock", "Rock.jpg"), "mine");
    const ops = fakeOps();
    await cycle(makeConfig({ playlists: playlists(["Rock", "p1"]) }), source, ops, root);
    assert.deepEqual(ops.images, []);
    assert.equal(await readFile(join(root, "music", "Rock", "Rock.jpg"), "utf8"), "mine");
  });
});

test("files left half-written by an interrupted run are purged and only failed album tags are retried", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a, b, c] });
    await cycle(config, source, fakeOps(), root);
    const dir = join(root, "music", "Rock");
    await writeFile(join(dir, "Artist - Alpha.mp3.playlist2mp3-tmp"), "half");
    await writeFile(join(dir, ".playlist2mp3.json"), (await readFile(join(dir, ".playlist2mp3.json"), "utf8")).replace(/\s*"album": "Rock",/g, ""));
    const flaky = fakeOps();
    await cycle(config, source, { ...flaky, retag: async (path, album, n) => (basename(path) === "Artist - Beta.mp3" ? Promise.reject(new Error("locked")) : flaky.retag(path, album, n)) }, root);
    assert.equal((await files(root, "Rock")).some((name) => name.endsWith("playlist2mp3-tmp")), false);
    assert.equal(flaky.retagged.length, 2);
    const next = fakeOps();
    await cycle(config, source, next, root);
    assert.deepEqual(next.retagged, ["Artist - Beta.mp3|Rock"]);
    const last = fakeOps();
    await cycle(config, source, last, root);
    assert.deepEqual(last.retagged, []);
  });
});

test("reordering the playlist updates the track number of only the moved songs", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a, b, c] });
    await cycle(config, source, fakeOps(), root);
    const moved = [{ ...c, position: 1 }, { ...b, position: 2 }, { ...a, position: 3 }];
    source.lists.set("p1", { tracks: moved, unavailable: 0, complete: true, source: "full" });
    const reorder = fakeOps();
    await cycle(config, source, reorder, root);
    assert.deepEqual(reorder.numbers.sort(), ["Artist - Alpha.mp3#3", "Artist - Gamma.mp3#1"]);
    assert.deepEqual(reorder.resolved, []);
    const again = fakeOps();
    await cycle(config, source, again, root);
    assert.deepEqual(again.numbers, []);
  });
});

test("an index written before per-track tags is retagged once, then left alone", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a, b] });
    await cycle(config, source, fakeOps(), root);
    const index = join(root, "music", "Rock", ".playlist2mp3.json");
    await writeFile(index, JSON.stringify({ version: 1, album: "Rock", tracks: { a1: { file: "Artist - Alpha.mp3" }, b2: { file: "Artist - Beta.mp3" } } }));
    const upgrade = fakeOps();
    await cycle(config, source, upgrade, root);
    assert.deepEqual(upgrade.numbers.sort(), ["Artist - Alpha.mp3#1", "Artist - Beta.mp3#2"]);
    const after = fakeOps();
    await cycle(config, source, after, root);
    assert.deepEqual(after.numbers, []);
  });
});

test("an out of date embed list never removes songs nor moves track numbers", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a, b, c] });
    await cycle(config, source, fakeOps(), root);
    source.lists.set("p1", { tracks: [a, { ...c, position: 2 }], unavailable: 0, complete: true, source: "embed" });
    const ops = fakeOps();
    const summary = await cycle(config, source, ops, root);
    assert.equal(summary.playlists[0]?.removed, 0);
    assert.equal((await files(root, "Rock")).includes("Artist - Beta.mp3"), true);
    assert.deepEqual(ops.numbers, []);
  });
});

test("a file caught halfway through a rename is recovered, not deleted", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a] });
    await cycle(config, source, fakeOps(), root);
    const song = join(root, "music", "Rock", "Artist - Alpha.mp3");
    await rename(song, `${song}.playlist2mp3-renaming`);
    const ops = fakeOps();
    await cycle(config, source, ops, root);
    assert.deepEqual(ops.resolved, []);
    assert.equal(await readFile(song, "utf8"), "audio-a1");
  });
});

test("an empty MP3 is downloaded again instead of being adopted", async () => {
  await withTempDir(async (root) => {
    const song = join(root, "music", "Rock", "Artist - Alpha.mp3");
    await mkdir(join(root, "music", "Rock"), { recursive: true });
    await writeFile(song, "");
    await cycle(makeConfig({ playlists: playlists(["Rock", "p1"]) }), fakeSource({ p1: [a] }), fakeOps(), root);
    assert.equal(await readFile(song, "utf8"), "audio-a1");
  });
});

test("a file that appeared during the download is tagged on the next cycle", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a] });
    const racing: PipelineOps = { ...fakeOps(), commit: async (from, to) => { await writeFile(to, "mine"); return commitFile(from, to); } };
    await cycle(config, source, racing, root);
    const next = fakeOps();
    await cycle(config, source, next, root);
    assert.deepEqual(next.numbers, ["Artist - Alpha.mp3#1"]);
  });
});

test("a cover the user swapped in over the downloaded one survives a cover change on Spotify", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a] });
    source.lists.set("p1", { tracks: [a], unavailable: 0, complete: true, source: "full", coverUrl: "cover-1" });
    await cycle(config, source, fakeOps(), root);
    const cover = join(root, "music", "Rock", "Rock.jpg");
    await writeFile(cover, "mine");
    source.lists.set("p1", { tracks: [a], unavailable: 0, complete: true, source: "full", coverUrl: "cover-2" });
    await cycle(config, source, fakeOps(), root);
    await cycle(config, source, fakeOps(), root);
    assert.equal(await readFile(cover, "utf8"), "mine");
  });
});

test("while the Spotify account fails, the anonymous list only adds songs, also after a restart", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const lists = fakeSource({});
    let session: "none" | "active" | "failing" = "active";
    const source: PlaylistSource = { ...lists, accountSession: () => session };
    const set = (tracks: readonly SpotifyTrack[], extra: Partial<PlaylistFetchResult>): void => {
      lists.lists.set("p1", { tracks, unavailable: 0, complete: true, source: "full", revision: "r", ...extra });
    };
    const dir = join(root, "music", "Rock");
    const index = async () => JSON.parse(await readFile(join(dir, ".playlist2mp3.json"), "utf8")) as { source?: string };
    set([a, b], { origin: "account", coverUrl: "cover-account" });
    assert.equal((await cycle(config, source, fakeOps(), root)).playlists[0]?.revision, "r");
    assert.equal((await index()).source, "account");
    const m3u = await readFile(join(dir, "Rock.m3u"), "utf8");

    const renamed = { ...b, title: "Beta (anonymous)", position: 1 };
    for (const [state, degraded] of [["failing", false], ["active", true]] as const) {
      session = state;
      set([renamed, c], { degraded, coverUrl: "cover-anonymous", revision: "degraded:r" });
      const ops = fakeOps();
      const held = (await cycle(config, source, ops, root)).playlists[0];
      assert.deepEqual([held?.removed, held?.renamed, held?.revision], [0, 0, "degraded:r"]);
      assert.deepEqual([ops.numbers, ops.images], [[], []]);
      assert.deepEqual((await files(root, "Rock")).filter((f) => f.endsWith(".mp3")), ["Artist - Alpha.mp3", "Artist - Beta.mp3", "Artist - Gamma.mp3"]);
      assert.equal(await readFile(join(dir, "Rock.m3u"), "utf8"), m3u);
      assert.equal((await index()).source, "account");
    }

    session = "none";
    set([b, c], {});
    const after = (await cycle(config, source, fakeOps(), root)).playlists[0];
    assert.deepEqual([after?.removed, after?.revision], [1, "r"]);
    assert.equal((await index()).source, "anonymous");
  });
});

test("after a logout, songs still listed that only the account could play are kept until they leave the playlist", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const lists = fakeSource({});
    const source: PlaylistSource = { ...lists, accountSession: () => "none" };
    const anonymous = { unavailable: 1, complete: true, source: "full" } as const;
    lists.lists.set("p1", { tracks: [a, b, c], unavailable: 0, complete: true, source: "full", origin: "account" });
    await cycle(config, source, fakeOps(), root);
    const songs = async (): Promise<string[]> => (await files(root, "Rock")).filter((f) => f.endsWith(".mp3"));
    for (let round = 0; round < 2; round += 1) {
      lists.lists.set("p1", { ...anonymous, tracks: [a], unavailableIds: [b.id] });
      assert.equal((await cycle(config, source, fakeOps(), root)).playlists[0]?.removed, round === 0 ? 1 : 0);
      assert.deepEqual(await songs(), ["Artist - Alpha.mp3", "Artist - Beta.mp3"]);
    }
    lists.lists.set("p1", { ...anonymous, tracks: [a], unavailableIds: [] });
    await cycle(config, source, fakeOps(), root);
    assert.deepEqual(await songs(), ["Artist - Alpha.mp3"]);
  });
});

test("a playlist that left the account library, or was never read with it, follows the normal rules", async () => {
  for (const [first, session] of [["account", "active"], ["anonymous", "failing"]] as const) {
    await withTempDir(async (root) => {
      const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
      const lists = fakeSource({});
      const source: PlaylistSource = { ...lists, accountSession: () => session };
      lists.lists.set("p1", { tracks: [a, b], unavailable: 0, complete: true, source: "full", origin: first });
      await cycle(config, source, fakeOps(), root);
      lists.lists.set("p1", { tracks: [a], unavailable: 0, complete: true, source: "full" });
      assert.equal((await cycle(config, source, fakeOps(), root)).playlists[0]?.removed, 1);
    });
  }
});

test("an incomplete account list does not make the account the trusted origin", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a] });
    await cycle(config, source, fakeOps(), root);
    source.lists.set("p1", { tracks: [a, b], unavailable: 0, complete: false, source: "full", origin: "account" });
    await cycle(config, source, fakeOps(), root);
    const text = await readFile(join(root, "music", "Rock", ".playlist2mp3.json"), "utf8");
    assert.equal((JSON.parse(text) as { source?: string }).source, "anonymous");
  });
});

test("a full cycle skips paused playlists and leaves their files alone", async () => {
  await withTempDir(async (root) => {
    const source = fakeSource({ p1: [a, b], p2: [a] });
    const both = playlists(["Rock", "p1"], ["Jazz", "p2"]);
    await cycle(makeConfig({ playlists: both }), source, fakeOps(), root);
    const before = await files(root, "Rock");
    source.lists.set("p1", { tracks: [c], unavailable: 0, complete: true, source: "full" });
    const paused = both.map((entry) => ({ ...entry, enabled: entry.name !== "Rock" }));
    const summary = await cycle(makeConfig({ playlists: paused }), source, fakeOps(), root);
    assert.deepEqual(summary.playlists.map((p) => p.name), ["Jazz"]);
    assert.deepEqual(await files(root, "Rock"), before);
  });
});

test("a removal preview does not clean up, set aside or rebuild anything in the folder", async () => {
  await withTempDir(async (root) => {
    const config = makeConfig({ playlists: playlists(["Rock", "p1"]) });
    const source = fakeSource({ p1: [a, b], p2: [c] });
    await cycle(config, source, fakeOps(), root);
    const dir = join(root, "music", "Rock");
    await writeFile(join(dir, "Artist - Gamma.mp3.playlist2mp3-tmp"), "half");
    await writeFile(join(dir, ".playlist2mp3.json"), "{ broken");
    const before = await files(root, "Rock");
    const next = makeConfig({ playlists: playlists(["Rock", "p2"]) });
    assert.deepEqual(await previewRemovals(config, next, { source, musicDir: join(root, "music"), logger: rootLogger }), []);
    assert.deepEqual(await files(root, "Rock"), before);
    assert.equal(await readFile(join(dir, ".playlist2mp3.json"), "utf8"), "{ broken");
  });
});
