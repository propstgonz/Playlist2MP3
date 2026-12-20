import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PipelineOps } from "../src/downloader/pipeline.js";
import type { PlaylistFetchResult, PlaylistSource } from "../src/playlist/spotify.js";
import type { SpotifyTrack } from "../src/types/index.js";
import { parseConfig } from "../src/config/schema.js";
import { ConfigStore } from "../src/config/store.js";
import { commitFile } from "../src/filesystem/files.js";
import { Service, type ServiceDeps } from "../src/service.js";
import { StatusHub } from "../src/status/hub.js";
import type { ServiceStatus } from "../src/status/types.js";
import { configureLogger, rootLogger } from "../src/utils/logger.js";
import { logLines, makeTrack, withTempDir } from "./helpers.js";

const ROCK = "R".repeat(22);
const JAZZ = "J".repeat(22);
const POP = "P".repeat(22);
const a = makeTrack("a1", "Alpha", { position: 1 });
const b = makeTrack("b2", "Beta", { position: 2 });
const c = makeTrack("c3", "Gamma", { position: 3 });

function entry(name: string, id: string, extra: object = {}): object {
  return { name, url: `https://open.spotify.com/playlist/${id}`, ...extra };
}

interface World {
  readonly root: string;
  readonly service: Service;
  readonly store: ConfigStore;
  readonly lists: Map<string, PlaylistFetchResult>;
  readonly reads: string[];
  readonly polled: string[];
  readonly phases: string[];
  gate: Promise<void> | undefined;
  revisionGate: Promise<void> | undefined;
  readGate: Promise<void> | undefined;
  resolving: () => void;
  musicReady: () => Promise<boolean>;
  session: "none" | "active" | "failing";
  save(config: object): Promise<void>;
  until(condition: (status: ServiceStatus) => boolean): Promise<ServiceStatus>;
  start(): void;
  stop(): Promise<void>;
  songs(name: string): Promise<string[]>;
}

function list(tracks: readonly SpotifyTrack[], extra: Partial<PlaylistFetchResult> = {}): PlaylistFetchResult {
  return { tracks, unavailable: 0, complete: true, source: "full", revision: tracks.map((t) => t.id).join(), ...extra };
}

async function withWorld(config: object | string | undefined, fn: (world: World) => Promise<void>): Promise<void> {
  await withTempDir(async (root) => {
    const store = new ConfigStore(join(root, "config.json"));
    const save = (next: object): Promise<void> => writeFile(store.path, JSON.stringify({ logLevel: "debug", watchInterval: "off", ...next }));
    if (typeof config === "string") {
      await writeFile(store.path, config);
    } else if (config !== undefined) {
      await save(config);
    }
    const tempDir = join(root, "tmp");
    await mkdir(tempDir);
    const lists = new Map([[ROCK, list([a, b])], [JAZZ, list([a])], [POP, list([c])], ["random", list([b, c])]]);
    const reads: string[] = [];
    const polled: string[] = [];
    const phases: string[] = [];
    const read = (id: string): PlaylistFetchResult => {
      const found = lists.get(id);
      if (found === undefined) {
        throw new Error("the playlist cannot be read");
      }
      return found;
    };
    const source: PlaylistSource = {
      getPlaylist: async (id) => {
        reads.push(id);
        await world.readGate;
        return read(id);
      },
      getRevision: async (id) => {
        polled.push(id);
        await world.revisionGate;
        return read(id).revision ?? "";
      },
      findRandomPlaylist: async () => ({ playlistId: "random", name: "Mix" }),
      accountSession: () => world.session,
    };
    const ops: PipelineOps = {
      resolve: async (track) => {
        world.resolving();
        await world.gate;
        return {
          candidate: { source: "ytmusic", url: track.id, title: track.title, track: track.title, artists: [], channel: "", album: undefined, durationSec: 200 },
          doubtful: false,
        };
      },
      download: async (_source, dir, trackId) => {
        const path = join(dir, `${trackId}-${Math.random().toString(36).slice(2)}.mp3`);
        await writeFile(path, `audio-${trackId}`);
        return path;
      },
      tag: async () => undefined,
      retag: async () => undefined,
      fetchImage: async () => undefined,
      commit: commitFile,
    };
    const deps: ServiceDeps = {
      store,
      source,
      ops,
      musicDir: join(root, "music"),
      tempDir,
      logger: rootLogger,
      isMusicReady: () => world.musicReady(),
      updateDownloader: async () => undefined,
      retryIntervalMs: 5,
    };
    const service = new Service(deps);
    service.onStatus((status) => phases.push(status.phase));
    const controller = new AbortController();
    let running: Promise<void> | undefined;
    const world: World = {
      root, service, store, lists, reads, polled, phases, save,
      gate: undefined,
      revisionGate: undefined,
      readGate: undefined,
      resolving: () => undefined,
      musicReady: async () => true,
      session: "none",
      until: (condition) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`never happened: ${JSON.stringify(service.status())}`)), 5000);
          const check = (status: ServiceStatus): void => {
            if (condition(status)) {
              clearTimeout(timer);
              unsubscribe();
              resolve(status);
            }
          };
          const unsubscribe = service.onStatus(check);
          check(service.status());
        }),
      start: () => {
        running = service.run(controller.signal);
      },
      stop: async () => {
        controller.abort();
        await running;
      },
      songs: async (name) => (await readdir(join(root, "music", name))).filter((file) => file.endsWith(".mp3")).sort(),
    };
    try {
      await fn(world);
    } finally {
      await world.stop();
      configureLogger({ level: "debug", timezone: undefined });
    }
  });
}

const watching = (status: ServiceStatus): boolean => status.phase === "watching";

test("starts without config.json, waits, and works as soon as playlists are saved", async () => {
  await withWorld(undefined, async (world) => {
    world.start();
    const waiting = await world.until((s) => s.phase === "waiting-for-playlists");
    assert.equal(waiting.configError, undefined);
    await world.save({ playlists: [entry("Rock", ROCK)] });
    await world.service.applyConfig();
    const done = await world.until(watching);
    assert.deepEqual(await world.songs("Rock"), ["Artist - Alpha.mp3", "Artist - Beta.mp3"]);
    assert.equal(done.playlists[0]?.total, 2);
    assert.equal(done.recent.filter((event) => event.kind === "downloaded").length, 2);
    assert.equal(done.nextFullCheckAt, (done.lastFullCheckAt ?? 0) + 86_400_000);
  });
});

test("an invalid config.json on start is reported and picked up once fixed by hand, without the web", async () => {
  await withWorld("{ broken", async (world) => {
    world.start();
    const waiting = await world.until((s) => s.phase === "waiting-for-playlists");
    assert.equal(waiting.configError?.includes("not valid JSON"), true);
    await assert.rejects(world.service.applyConfig());
    await world.save({ web: { enabled: false }, playlists: [entry("Rock", ROCK)] });
    assert.equal((await world.until(watching)).configError, undefined);
    assert.equal((await world.songs("Rock")).length, 2);
  });
});

test("an invalid or deleted config.json while running keeps the previous settings", async () => {
  await withWorld({ playlists: [entry("Rock", ROCK)] }, async (world) => {
    world.start();
    await world.until(watching);
    await writeFile(world.store.path, '{ "concurrency": 99 }');
    await assert.rejects(world.service.applyConfig(), /concurrency/);
    assert.equal(world.service.status().configError?.includes("concurrency"), true);
    await rm(world.store.path);
    await assert.rejects(world.service.applyConfig(), /missing/);
    assert.deepEqual(world.service.status().playlists.map((p) => p.name), ["Rock"]);
    assert.deepEqual(world.reads, [ROCK]);
  });
});

test("without a music folder nothing is read or written and the service stays alive", async () => {
  await withWorld({ playlists: [entry("Rock", ROCK)] }, async (world) => {
    logLines.length = 0;
    world.musicReady = async () => false;
    world.start();
    await world.until((s) => s.phase === "no-music-folder");
    world.service.syncNow();
    await world.save({ playlists: [entry("Rock", ROCK), entry("Jazz", JAZZ)] });
    await world.service.applyConfig();
    assert.deepEqual((await world.until((s) => s.playlists.length === 2)).phase, "no-music-folder");
    assert.deepEqual(world.reads, []);
    assert.deepEqual(await readdir(world.root), ["config.json", "tmp"]);
    assert.equal(logLines.filter((line) => line.includes("start.cmd")).length, 1);
  });
});

test("saving while songs download lets them finish, and no change is lost", async () => {
  await withWorld({ playlists: [entry("Rock", ROCK)] }, async (world) => {
    let release = (): void => undefined;
    world.gate = new Promise((resolve) => (release = resolve));
    const downloading = new Promise<void>((resolve) => (world.resolving = resolve));
    world.start();
    await downloading;
    await world.save({ playlists: [entry("Rock", ROCK), entry("Jazz", JAZZ)] });
    await world.service.applyConfig();
    await world.save({ playlists: [entry("Pop", POP), entry("Jazz", JAZZ, { enabled: false })] });
    await Promise.all([world.service.applyConfig(), world.service.applyConfig()]);
    assert.deepEqual(world.service.status().playlists.map((p) => p.name), ["Rock"]);
    assert.equal(world.service.status().active.length > 0, true);
    release();
    await world.until((s) => watching(s) && s.playlists.some((p) => p.name === "Pop" && p.syncedAt !== undefined));
    assert.deepEqual(await world.songs("Rock"), ["Artist - Alpha.mp3", "Artist - Beta.mp3"]);
    assert.deepEqual(await world.songs("Pop"), ["Artist - Gamma.mp3"]);
    assert.deepEqual(world.reads, [ROCK, POP]);
    assert.deepEqual(world.service.status().playlists.map((p) => p.name), ["Pop", "Jazz"]);
  });
});

test("a playlist paused, removed or changed to only add while its list is being read loses no file", async () => {
  for (const next of [[entry("Rock", ROCK, { mode: "incremental" })], [entry("Rock", ROCK, { enabled: false })], []]) {
    await withWorld({ playlists: [entry("Rock", ROCK)] }, async (world) => {
      world.start();
      await world.until(watching);
      world.lists.set(ROCK, list([a]));
      let release = (): void => undefined;
      world.readGate = new Promise((resolve) => (release = resolve));
      world.service.syncNow();
      await world.until((s) => s.playlists[0]?.syncing === true);
      await world.save({ playlists: next });
      await world.service.applyConfig();
      release();
      await world.until((s) => s.phase !== "syncing" && s.playlists.length === next.length && !s.playlists.some((p) => p.syncing));
      assert.deepEqual(await world.songs("Rock"), ["Artist - Alpha.mp3", "Artist - Beta.mp3"], JSON.stringify(next));
    });
  }
});

test("pausing a playlist during its download stops the songs that have not started", async () => {
  await withWorld({ concurrency: 1, playlists: [entry("Rock", ROCK)] }, async (world) => {
    let release = (): void => undefined;
    world.gate = new Promise((resolve) => (release = resolve));
    const downloading = new Promise<void>((resolve) => (world.resolving = resolve));
    world.start();
    await downloading;
    await world.save({ concurrency: 1, playlists: [entry("Rock", ROCK, { enabled: false })] });
    await world.service.applyConfig();
    release();
    await world.until((s) => s.phase === "waiting-for-playlists");
    assert.equal((await world.songs("Rock")).length, 1);
    await world.save({ concurrency: 1, playlists: [entry("Rock", ROCK)] });
    await world.service.applyConfig();
    await world.until(watching);
    assert.equal((await world.songs("Rock")).length, 2);
  });
});

test("turning the dry run off previews the removals that piled up, and turning it on previews nothing", async () => {
  await withWorld({ playlists: [entry("Rock", ROCK)] }, async (world) => {
    world.start();
    await world.until(watching);
    const config = (dryRun: boolean): object => ({ logLevel: "debug", watchInterval: "off", dryRun, playlists: [entry("Rock", ROCK)] });
    await world.save(config(true));
    await world.service.applyConfig();
    await world.until((s) => watching(s) && s.dryRun);
    world.lists.set(ROCK, list([a]));
    assert.deepEqual(await world.service.previewRemovals(parseConfig(config(false))), [
      { playlist: "Rock", files: ["Artist - Beta.mp3"], unknown: false },
    ]);
    const renamed = { ...config(true), playlists: [entry("Rock", JAZZ)] };
    assert.deepEqual(await world.service.previewRemovals(parseConfig(renamed)), []);
  });
});

test("a change saved at the very moment a sync finishes is applied", async () => {
  await withWorld({ playlists: [entry("Rock", ROCK)] }, async (world) => {
    let saved: Promise<void> | undefined;
    world.service.onStatus((status) => {
      if (saved === undefined && status.playlists[0]?.syncedAt !== undefined) {
        saved = world.save({ playlists: [entry("Jazz", JAZZ)] }).then(() => world.service.applyConfig());
      }
    });
    world.start();
    await world.until((s) => watching(s) && s.playlists[0]?.name === "Jazz" && s.playlists[0].syncedAt !== undefined);
    assert.deepEqual(world.reads, [ROCK, JAZZ]);
  });
});

test("paused and removed playlists are neither read nor watched and keep their files", async () => {
  await withWorld({ watchInterval: "10s", playlists: [entry("Rock", ROCK), entry("Jazz", JAZZ)] }, async (world) => {
    world.start();
    await world.until(watching);
    world.lists.set(ROCK, list([c]));
    world.lists.set(JAZZ, list([c]));
    await world.save({ playlists: [entry("Rock", ROCK, { enabled: false }), entry("Pop", POP)] });
    await world.service.applyConfig();
    await world.until((s) => watching(s) && s.playlists[1]?.syncedAt !== undefined);
    world.service.syncNow();
    await world.until((s) => watching(s) && world.reads.length === 4);
    assert.deepEqual(world.reads.slice(2), [POP, POP]);
    assert.deepEqual(await world.songs("Rock"), ["Artist - Alpha.mp3", "Artist - Beta.mp3"]);
    assert.deepEqual(await world.songs("Jazz"), ["Artist - Alpha.mp3"]);
    assert.deepEqual(world.service.status().playlists.map((p) => p.name), ["Rock", "Pop"]);
  });
});

test("a change on Spotify is synchronized between full checks, only for that playlist", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await withWorld({ watchInterval: "10s", playlists: [entry("Rock", ROCK), entry("Jazz", JAZZ)] }, async (world) => {
      world.start();
      await world.until(watching);
      world.lists.set(ROCK, list([b, c]));
      mock.timers.tick(10_000);
      await world.until((s) => watching(s) && world.reads.length === 3);
      assert.deepEqual(world.reads.slice(2), [ROCK]);
      assert.deepEqual(await world.songs("Rock"), ["Artist - Beta.mp3", "Artist - Gamma.mp3"]);
    });
  } finally {
    mock.timers.reset();
  }
});

test("a playlist removed while it was being checked for changes is not synchronized with the old settings", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await withWorld({ watchInterval: "10s", playlists: [entry("Rock", ROCK)] }, async (world) => {
      world.start();
      await world.until(watching);
      let release = (): void => undefined;
      world.revisionGate = new Promise((resolve) => (release = resolve));
      world.lists.set(ROCK, list([c]));
      mock.timers.tick(10_000);
      await new Promise((resolve) => setImmediate(resolve));
      const polledWhileSaving = [...world.polled];
      await world.save({ watchInterval: "10s", playlists: [entry("Jazz", JAZZ)] });
      await world.service.applyConfig();
      release();
      assert.deepEqual(polledWhileSaving, [ROCK]);
      await world.until((s) => watching(s) && s.playlists[0]?.syncedAt !== undefined);
      assert.deepEqual(world.reads, [ROCK, JAZZ]);
      assert.deepEqual(await world.songs("Rock"), ["Artist - Alpha.mp3", "Artist - Beta.mp3"]);
    });
  } finally {
    mock.timers.reset();
  }
});

test("saving or asking for a sync leaves the random folder alone unless its own settings changed", async () => {
  const random = { enabled: true, name: "Mix" };
  await withWorld({ random, playlists: [entry("Rock", ROCK)] }, async (world) => {
    world.start();
    await world.until(watching);
    const count = (): number => world.reads.filter((id) => id === "random").length;
    assert.equal(count(), 1);
    const before = world.service.status().lastFullCheckAt ?? 0;
    await world.save({ syncInterval: "2h", random, playlists: [entry("Rock", ROCK), entry("Jazz", JAZZ)] });
    await world.service.applyConfig();
    const status = await world.until((s) => watching(s) && s.playlists.some((p) => p.name === "Jazz" && p.syncedAt !== undefined));
    assert.equal(count(), 1);
    assert.equal(status.lastFullCheckAt, before);
    assert.equal(status.nextFullCheckAt, before + 7_200_000);
    assert.equal(status.playlists.some((p) => p.name === "Mix"), true);
    await world.save({ syncInterval: "2h", random: { ...random, maxTracks: 1 }, playlists: [entry("Rock", ROCK), entry("Jazz", JAZZ)] });
    await world.service.applyConfig();
    await world.until((s) => watching(s) && count() === 2);
    assert.deepEqual(await world.songs("Mix"), ["Artist - Beta.mp3"]);
  });
});

test("an unexpected error neither stops the service nor makes it spin", async () => {
  await withWorld({ playlists: [entry("Rock", ROCK)] }, async (world) => {
    let calls = 0;
    world.musicReady = async () => {
      calls += 1;
      if (calls <= 2) {
        throw new Error("disk hiccup");
      }
      return true;
    };
    world.start();
    await world.until(watching);
    assert.equal(calls >= 3 && calls <= 5, true);
    assert.equal((await world.songs("Rock")).length, 2);
  });
});

test("stopping during a wait or a download ends the service", async () => {
  await withWorld({ playlists: [entry("Rock", ROCK)] }, async (world) => {
    let release = (): void => undefined;
    world.gate = new Promise((resolve) => (release = resolve));
    const downloading = new Promise<void>((resolve) => (world.resolving = resolve));
    world.start();
    await downloading;
    const stopped = world.stop();
    release();
    await stopped;
    assert.equal(world.service.status().phase, "stopping");
  });
});

test("the removal preview lists the files a saved change would delete and writes nothing", async () => {
  await withWorld({ playlists: [entry("Rock", ROCK), entry("Jazz", JAZZ, { mode: "incremental" })] }, async (world) => {
    world.start();
    await world.until(watching);
    await writeFile(join(world.root, "music", "Rock", "Mine.mp3"), "mine");
    const index = join(world.root, "music", "Rock", ".playlist2mp3.json");
    const before = await readFile(index, "utf8");
    const preview = (playlists: object[], extra: object = {}) => world.service.previewRemovals(parseConfig({ ...extra, playlists }));

    assert.deepEqual(await preview([entry("Rock", ROCK), entry("New", POP)]), []);
    assert.deepEqual(await preview([entry("Rock", POP, { mode: "incremental" }), entry("Jazz", POP, { enabled: false })]), []);
    const both = ["Artist - Alpha.mp3", "Artist - Beta.mp3"];
    assert.deepEqual(await preview([entry("Rock", POP)]), [{ playlist: "Rock", files: both, unknown: false }]);
    assert.deepEqual(await preview([entry("Jazz", POP)]), [{ playlist: "Jazz", files: ["Artist - Alpha.mp3"], unknown: false }]);
    assert.deepEqual(await preview([entry("Rock", "X".repeat(22))]), [{ playlist: "Rock", files: both, unknown: true }]);
    world.lists.set(POP, list([a], { complete: false, source: "embed" }));
    assert.deepEqual(await preview([entry("Rock", POP)]), [{ playlist: "Rock", files: ["Artist - Beta.mp3"], unknown: true }]);
    assert.deepEqual(await preview([], { random: { enabled: true, name: "Rock" } }), [{ playlist: "Rock", files: both, unknown: true }]);

    assert.equal(await readFile(index, "utf8"), before);
    assert.deepEqual(await world.songs("Rock"), [...both, "Mine.mp3"]);
    assert.deepEqual((await readdir(join(world.root, "music"))).sort(), ["Jazz", "Rock"]);
  });
});

test("resuming a paused playlist whose link changed while paused is previewed too", async () => {
  await withWorld({ playlists: [entry("Rock", ROCK)] }, async (world) => {
    world.start();
    await world.until(watching);
    await world.save({ playlists: [entry("Rock", POP, { enabled: false })] });
    await world.service.applyConfig();
    const removals = await world.service.previewRemovals(parseConfig({ playlists: [entry("Rock", POP)] }));
    assert.equal(removals[0]?.files.length, 2);
  });
});

test("the status keeps bounded lists and survives a broken listener", () => {
  const hub = new StatusHub(rootLogger);
  const seen: number[] = [];
  hub.onStatus(() => {
    throw new Error("client gone");
  });
  const stop = hub.onStatus((status) => seen.push(status.recent.length));
  hub.playlistStarted("Rock", ROCK);
  hub.playlistRead("Rock", { origin: "account", total: 300, unavailable: 1, pending: 300, removalsHeld: true });
  for (let i = 0; i < 300; i += 1) {
    hub.trackStarted("Rock", { trackId: `t${i}`, label: `Song ${i}` });
    hub.trackFinished("Rock", `t${i}`, { label: `Song ${i}`, stage: "searching", reason: "none" });
  }
  hub.playlistFinished("Rock");
  const { playlists, recent, active } = hub.status();
  assert.equal(recent.length, 50);
  assert.equal(recent[0]?.text, "Song 299: none");
  assert.equal(active.length, 0);
  assert.equal(playlists[0]?.failures.length, 200);
  assert.equal(playlists[0]?.failures.at(-1)?.trackId, "t299");
  assert.deepEqual([playlists[0]?.pending, playlists[0]?.removalsHeld, playlists[0]?.origin], [0, true, "account"]);
  hub.playlistChecked("Rock", "down");
  assert.equal(hub.status().playlists[0]?.error, "down");
  hub.playlistChecked("Rock");
  assert.equal(hub.status().playlists[0]?.error, undefined);
  const count = seen.length;
  stop();
  hub.playlistFinished("Rock", "broken");
  hub.playlistChecked("Rock");
  assert.equal(hub.status().playlists[0]?.error, "broken");
  assert.equal(seen.length, count);
});
