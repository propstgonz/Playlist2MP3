import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { PlaylistSettings, PlaylistSummary, SpotifyTrack } from "../src/types/index.js";
import type { PipelineOps } from "../src/downloader/pipeline.js";
import type { PlaylistSource } from "../src/playlist/spotify.js";
import { commitFile, writeFileAtomic } from "../src/filesystem/files.js";
import { runCycle } from "../src/sync/cycle.js";
import { PlaylistWatcher, watchPlaylists } from "../src/sync/watch.js";
import { StatusHub } from "../src/status/hub.js";
import { rootLogger } from "../src/utils/logger.js";
import { makeConfig, makeTrack, withTempDir } from "./helpers.js";

const HOUR = 3_600_000;

function playlist(name: string): PlaylistSettings {
  return { name, playlistId: name, url: `https://open.spotify.com/playlist/${name}`, mode: "mirror", enabled: true };
}

function synced(name: string, revision: string | undefined): PlaylistSummary {
  return { name, total: 0, unavailable: 0, downloaded: 0, renamed: 0, removed: 0, unchanged: 0, failed: 0, revision, error: undefined };
}

function revisions(current: Record<string, string | Error>, polled: string[] = []): PlaylistSource {
  return {
    getPlaylist: async () => ({ tracks: [], unavailable: 0, complete: true, source: "full" }),
    getRevision: async (id) => {
      polled.push(id);
      const value = current[id];
      if (value === undefined || value instanceof Error) {
        throw value ?? new Error("unknown");
      }
      return value;
    },
  };
}

test("only the playlists whose revision changed are reported", async () => {
  const current = { A: "1", B: "1" };
  const watcher = new PlaylistWatcher(revisions(current), rootLogger);
  watcher.record([synced("A", "1"), synced("B", "1")]);
  assert.deepEqual(await watcher.findChanged([playlist("A"), playlist("B")], HOUR), []);
  current.B = "2";
  assert.deepEqual((await watcher.findChanged([playlist("A"), playlist("B")], HOUR)).map((p) => p.name), ["B"]);
  watcher.record([synced("B", "2")]);
  assert.deepEqual(await watcher.findChanged([playlist("A"), playlist("B")], HOUR), []);
});

test("a change that could not be applied waits longer each time, but a newer one goes at once", async () => {
  const current = { A: "2" };
  const watcher = new PlaylistWatcher(revisions(current), rootLogger);
  watcher.record([synced("A", "1")]);
  assert.equal((await watcher.findChanged([playlist("A")], HOUR)).length, 1);
  watcher.record([synced("A", undefined)]);
  assert.equal((await watcher.findChanged([playlist("A")], HOUR)).length, 0);
  current.A = "3";
  assert.equal((await watcher.findChanged([playlist("A")], HOUR)).length, 1);
});

test("an unreachable playlist is checked less often and does not stop the others", async () => {
  const polled: string[] = [];
  const watcher = new PlaylistWatcher(revisions({ A: new Error("down"), B: "2" }, polled), rootLogger);
  watcher.record([synced("A", "1"), synced("B", "1")]);
  assert.deepEqual((await watcher.findChanged([playlist("A"), playlist("B")], HOUR)).map((p) => p.name), ["B"]);
  await watcher.findChanged([playlist("A"), playlist("B")], HOUR);
  assert.deepEqual(polled, ["A", "B", "B"]);
});

test("songs added to and removed from Spotify reach the folder between full checks", async () => {
  await withTempDir(async (root) => {
    const a = makeTrack("a1", "Alpha", { position: 1 });
    const b = makeTrack("b2", "Beta", { position: 2 });
    const spotify: { tracks: SpotifyTrack[]; revision: string } = { tracks: [a], revision: "1" };
    const source: PlaylistSource = {
      getPlaylist: async () => ({ ...spotify, unavailable: 0, complete: true, source: "full" }),
      getRevision: async () => spotify.revision,
    };
    const ops: PipelineOps = {
      resolve: async (track) => ({
        candidate: { source: "ytmusic", url: track.id, title: track.title, track: track.title, artists: [], channel: "", album: undefined, durationSec: 200 },
        doubtful: false,
      }),
      download: async (_source, tempDir, trackId) => {
        const path = join(tempDir, `${trackId}.mp3`);
        await writeFileAtomic(path, Buffer.from("audio"));
        return path;
      },
      tag: async () => undefined,
      retag: async () => undefined,
      fetchImage: async () => undefined,
      commit: commitFile,
    };
    const tempDir = join(root, "tmp");
    await mkdir(tempDir);
    const config = makeConfig({ playlists: [playlist("Rock")], watchIntervalMs: 5 });
    const deps = { source, ops, musicDir: join(root, "music"), tempDir, logger: rootLogger };
    const songs = async (): Promise<string[]> => (await readdir(join(root, "music", "Rock"))).filter((f) => f.endsWith(".mp3")).sort();
    const watcher = new PlaylistWatcher(source, rootLogger);
    watcher.record((await runCycle(config, deps)).playlists);

    const edits = [
      { tracks: [a, b], revision: "2" },
      { tracks: [b], revision: "3" },
    ];
    const seen: string[][] = [await songs()];
    const controller = new AbortController();
    Object.assign(spotify, edits.shift());
    const watching = watchPlaylists(
      config,
      watcher,
      async (only) => {
        watcher.record((await runCycle(config, deps, undefined, only)).playlists);
        seen.push(await songs());
        const next = edits.shift();
        if (next === undefined) {
          controller.abort();
        } else {
          Object.assign(spotify, next);
        }
      },
      Date.now() + 30_000,
      controller.signal,
    );
    await assert.rejects(watching, /Aborted/);
    assert.deepEqual(seen, [["Artist - Alpha.mp3"], ["Artist - Alpha.mp3", "Artist - Beta.mp3"], ["Artist - Beta.mp3"]]);
  });
});

test("with watching off it only waits for the next full check", async () => {
  const polled: string[] = [];
  const watcher = new PlaylistWatcher(revisions({ A: "2" }, polled), rootLogger);
  await watchPlaylists(makeConfig({ playlists: [playlist("A")] }), watcher, async () => assert.fail("no sync expected"), Date.now() + 20);
  assert.deepEqual(polled, []);
});

test("paused playlists are not checked, and the others report every check", async () => {
  const polled: string[] = [];
  const checks: string[] = [];
  const hub = new StatusHub(rootLogger);
  hub.playlistChecked = (name, error) => checks.push(`${name}:${error ?? "ok"}`);
  const watcher = new PlaylistWatcher(revisions({ A: "1", B: new Error("down") }, polled), rootLogger, hub);
  await watcher.findChanged([playlist("A"), playlist("B"), { ...playlist("C"), enabled: false }], HOUR);
  assert.deepEqual(polled, ["A", "B"]);
  assert.deepEqual(checks, ["A:ok", "B:down"]);
});

test("a playlist that syncs again after being unreachable is watched again at once", async () => {
  const current: Record<string, string | Error> = { A: new Error("down") };
  const watcher = new PlaylistWatcher(revisions(current), rootLogger);
  await watcher.findChanged([playlist("A")], HOUR);
  watcher.record([synced("A", "1")]);
  current["A"] = "2";
  assert.equal((await watcher.findChanged([playlist("A")], HOUR)).length, 1);
});
