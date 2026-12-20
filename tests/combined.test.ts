import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AccountRequiredError } from "../src/account/account.js";
import { renderFileName } from "../src/filesystem/paths.js";
import { commitFile } from "../src/filesystem/files.js";
import type { CombinedSource } from "../src/playlist/combined.js";
import { NotPublicError } from "../src/playlist/embedPage.js";
import { PlaylistWatcher } from "../src/sync/watch.js";
import { runCycle } from "../src/sync/cycle.js";
import { rootLogger } from "../src/utils/logger.js";
import { apiEntry, apiTrack, json, quotaExceeded, withSpotify, type World } from "./fakeSpotify.js";
import { makeConfig, withTempDir } from "./helpers.js";

const INTERVAL = 120_000;
const FULL_LIST = "https://api-partner.spotify.com/";

function scenario(name: string, fn: (world: World) => Promise<void>): void {
  test(name, () => withTempDir((dir) => withSpotify(dir, fn)));
}

function ids(list: { readonly tracks: readonly { readonly id: string }[] }): string[] {
  return list.tracks.map((track) => track.id);
}

async function assertSettled(source: CombinedSource, id: string): Promise<void> {
  const list = await source.getPlaylist(id);
  assert.notEqual(list.revision, undefined);
  assert.equal(await source.getRevision(id), list.revision);
}

scenario("without a session everything is anonymous and the account is never called", async ({ spotify, openAccount, source }) => {
  spotify.add("pub");
  spotify.add("priv", { reachable: false });
  const combined = source(await openAccount());
  assert.equal(combined.accountSession(), "none");
  const list = await combined.getPlaylist("pub");
  assert.equal(list.origin, "anonymous");
  assert.equal(list.revision, "anon:rev-1");
  assert.equal(list.name, "List pub");
  assert.equal(list.degraded, undefined);
  assert.equal(await combined.getRevision("pub"), "anon:rev-1");
  await assert.rejects(combined.getPlaylist("priv"), AccountRequiredError);
  await assert.rejects(combined.getRevision("priv"), AccountRequiredError);
  await assert.rejects(combined.inspect("priv"), AccountRequiredError);
  assert.equal(spotify.accountCalls().length, 0);
});

scenario("a private playlist is read and watched with the account", async ({ spotify, connect, source, clock }) => {
  const playlist = spotify.add("priv", { reachable: false, snapshot: "s1" });
  const combined = source(await connect());
  const list = await combined.getPlaylist("priv");
  assert.deepEqual(ids(list), ["a", "b"]);
  assert.deepEqual([list.origin, list.isPrivate, list.complete, list.source, list.name], ["account", true, true, "full", "List priv"]);
  assert.equal(list.revision, "account:s1");
  assert.equal(list.coverUrl, "list-cover");
  const before = spotify.calls.length;
  for (let i = 0; i < 20; i += 1) {
    assert.equal(await combined.getRevision("priv"), "account:s1");
  }
  assert.equal(spotify.calls.length, before);
  playlist.snapshot = "s2";
  clock.now += INTERVAL;
  assert.equal(await combined.getRevision("priv"), "account:s2");
  await assertSettled(combined, "priv");
});

scenario("the watch interval of the account can change while running", async ({ spotify, connect, source, clock }) => {
  spotify.add("priv", { reachable: false });
  const combined = source(await connect(), 30_000);
  await combined.getRevision("priv");
  clock.now += 30_000;
  await combined.getRevision("priv");
  assert.equal(spotify.accountCalls("/me/playlists").length, 2);
});

scenario("a public playlist is read with the account only when both show the same version", async ({ spotify, connect, source }) => {
  const playlist = spotify.add("pub");
  const combined = source(await connect());
  const list = await combined.getPlaylist("pub");
  assert.deepEqual([list.origin, list.isPrivate, list.revision], ["account", false, "anon:rev-1"]);
  assert.equal(await combined.getRevision("pub"), "anon:rev-1");
  playlist.revision = "rev-2";
  playlist.anonymousIds = ["a", "b", "c"];
  const fresh = await combined.getPlaylist("pub");
  assert.deepEqual(ids(fresh), ["a", "b", "c"]);
  assert.deepEqual([fresh.origin, fresh.revision, fresh.degraded, fresh.complete], ["anonymous", "anon:rev-2", undefined, true]);
});

scenario("if the two kinds of version never match, public playlists settle on the anonymous list", async ({ spotify, connect, source }) => {
  spotify.add("pub", { snapshot: "another-format" });
  const combined = source(await connect());
  await assertSettled(combined, "pub");
  assert.equal(spotify.accountCalls("/items").length, 0);
});

scenario("when versions differ and only the embed list is left, the account list may add but not remove", async ({ spotify, connect, source }) => {
  spotify.add("pub", { snapshot: "older", entries: [apiEntry("a"), apiEntry("b"), apiEntry("c")] });
  spotify.onAnonymous = (url) => (url.startsWith(FULL_LIST) ? json({ data: { playlistV2: {} } }) : undefined);
  const list = await source(await connect()).getPlaylist("pub");
  assert.deepEqual(ids(list), ["a", "b", "c"]);
  assert.deepEqual([list.origin, list.complete, list.revision], ["account", false, undefined]);
});

scenario("the watcher synchronizes each change once, for public and private playlists", async ({ spotify, connect, source, clock }) => {
  const pub = spotify.add("pub");
  const priv = spotify.add("priv", { reachable: false });
  const combined = source(await connect());
  const watcher = new PlaylistWatcher(combined, rootLogger);
  const playlists = ["pub", "priv"].map((id) => ({ name: id, playlistId: id, url: "", mode: "mirror" as const, enabled: true }));
  const synchronize = async (names: readonly string[]): Promise<void> => {
    for (const name of names) {
      const { revision } = await combined.getPlaylist(name);
      watcher.record([{ name, total: 0, unavailable: 0, downloaded: 0, renamed: 0, removed: 0, unchanged: 0, failed: 0, revision, error: undefined }]);
    }
  };
  const changed = async (): Promise<string[]> => {
    clock.now += INTERVAL;
    return (await watcher.findChanged(playlists, 1)).map(({ name }) => name);
  };
  await synchronize(["pub", "priv"]);
  assert.deepEqual(await changed(), []);
  pub.revision = "rev-2";
  priv.snapshot = "rev-2";
  const found = await changed();
  assert.deepEqual(found, ["pub", "priv"]);
  await synchronize(found);
  assert.deepEqual(await changed(), []);
  pub.snapshot = "rev-2";
  assert.deepEqual(await changed(), []);
});

scenario("a playlist that changes between two pages is read again, at most three times", async ({ spotify, connect, source }) => {
  const entries = Array.from({ length: 150 }, (_, i) => apiEntry(`t${i}`));
  const playlist = spotify.add("priv", { reachable: false, snapshot: "s1", entries });
  let moved = false;
  spotify.onApi = (path) => {
    if (path.includes("offset=100") && !moved) {
      moved = true;
      playlist.snapshot = "s2";
      playlist.entries = entries.slice(1);
    }
    return undefined;
  };
  const combined = source(await connect());
  const list = await combined.getPlaylist("priv");
  assert.equal(list.revision, "account:s2");
  assert.equal(list.tracks.length, 149);
  assert.equal(ids(list).includes("t100"), true);
  let version = 0;
  spotify.onApi = () => {
    playlist.snapshot = `restless-${(version += 1)}`;
    return undefined;
  };
  const before = spotify.accountCalls("/items").length;
  await assert.rejects(combined.getPlaylist("priv"), /kept changing/);
  assert.equal(spotify.accountCalls("/items").length - before, 6);
});

scenario("an account list that stops short of its total is not complete", async ({ spotify, connect, source }) => {
  spotify.add("priv", { reachable: false });
  const combined = source(await connect());
  spotify.onApi = (path) => (path.includes("/items") ? json({ total: 5, items: path.includes("offset=0") ? [apiEntry("a")] : [] }) : undefined);
  assert.equal((await combined.getPlaylist("priv")).complete, false);
  spotify.onApi = (path) => (path.includes("/items") ? json({ items: path.includes("offset=0") ? [apiEntry("a")] : [] }) : undefined);
  assert.equal((await combined.getPlaylist("priv")).complete, false);
  spotify.onApi = (path) => (path.includes("/items") ? json({ total: 5 }) : undefined);
  await assert.rejects(combined.getPlaylist("priv"), /no items/);
});

scenario("skips null, local and episode items, counts unavailable ones and keeps positions", async ({ spotify, connect, source }) => {
  spotify.add("priv", {
    reachable: false,
    entries: [
      { is_local: true, item: apiTrack("", { id: null, is_local: true }) },
      { is_local: false, item: null },
      null,
      { is_local: false, item: { type: "episode", id: "ep", name: "Episode" } },
      apiEntry("gone", { is_playable: false }),
      apiEntry("market", { restrictions: { reason: "market" } }),
      apiEntry("explicit", { is_playable: false, restrictions: { reason: "explicit" } }),
      apiEntry("relinked", { linked_from: { id: "original" } }),
      { is_local: false, track: apiTrack("legacy") },
      apiEntry("legacy"),
      apiEntry("silent", { is_playable: undefined }),
    ],
  });
  const list = await source(await connect()).getPlaylist("priv");
  assert.deepEqual(list.tracks.map(({ id, position }) => [id, position]), [["explicit", 7], ["original", 8], ["legacy", 9], ["silent", 11]]);
  assert.equal(list.unavailable, 4);
  assert.equal(list.complete, true);
});

scenario("the same song gets the same file, tags and position from both sources", async ({ spotify, connect, source, openAccount }) => {
  spotify.add("pub");
  const anonymous = await source(await openAccount()).getPlaylist("pub");
  const account = await source(await connect()).getPlaylist("pub");
  assert.deepEqual([anonymous.origin, account.origin], ["anonymous", "account"]);
  assert.deepEqual(account.tracks, anonymous.tracks);
  const [track] = account.tracks;
  assert.equal(renderFileName("{artists} - {title}", track ?? assert.fail("no track")), "Main Artist, Feature - Song a.mp3");
});

scenario("a playlist owned by Spotify is read anonymously even when it is in the library", async ({ spotify, connect, source }) => {
  spotify.add("mix", { owner: "spotify" });
  const list = await source(await connect()).getPlaylist("mix");
  assert.deepEqual([list.origin, list.degraded, list.revision], ["anonymous", undefined, "anon:rev-1"]);
  assert.equal(spotify.accountCalls("/playlists/mix").length, 0);
});

scenario("a failing account read falls back to a degraded anonymous list and recovers on its own", async ({ spotify, connect, source, clock }) => {
  spotify.add("pub");
  spotify.add("priv", { reachable: false });
  const account = await connect();
  const combined = source(account);
  assert.equal(combined.accountSession(), "active");
  await combined.getPlaylist("pub");
  spotify.onApi = () => json({}, 503);
  clock.now += INTERVAL;
  const list = await combined.getPlaylist("pub");
  assert.deepEqual([list.origin, list.degraded, list.revision], ["anonymous", true, "degraded:rev-1"]);
  assert.deepEqual(ids(list), ["a", "b"]);
  assert.equal(combined.accountSession(), "failing");
  await assert.rejects(combined.getPlaylist("priv"), /503/);
  assert.equal(await combined.getRevision("pub"), "degraded:rev-1");
  spotify.onApi = () => undefined;
  clock.now += INTERVAL;
  assert.equal(await combined.getRevision("pub"), "anon:rev-1");
  assert.equal(combined.accountSession(), "active");
  const recovered = await combined.getPlaylist("pub");
  assert.deepEqual([recovered.origin, recovered.degraded, recovered.revision], ["account", undefined, "anon:rev-1"]);
});

scenario("an error in a single playlist degrades it while the session stays active", async ({ spotify, connect, source }) => {
  spotify.add("pub");
  const combined = source(await connect());
  spotify.onApi = (path) => (path.includes("/items") ? json({}, 403) : undefined);
  const list = await combined.getPlaylist("pub");
  assert.deepEqual([list.origin, list.degraded], ["anonymous", true]);
  assert.equal(combined.accountSession(), "active");
});

scenario("with the quota used up, public playlists go on and the account is left alone", async ({ spotify, connect, source, clock }) => {
  spotify.add("pub");
  const combined = source(await connect());
  spotify.onApi = () => quotaExceeded("86400");
  assert.equal((await combined.getPlaylist("pub")).degraded, true);
  assert.equal(combined.accountSession(), "failing");
  const before = spotify.accountCalls().length;
  for (let i = 0; i < 5; i += 1) {
    clock.now += INTERVAL;
    await combined.getRevision("pub");
    assert.equal((await combined.getPlaylist("pub")).degraded, true);
  }
  assert.equal(spotify.accountCalls().length, before);
});

scenario("an expired login asks for the account again and never holds playlists outside the library", async ({ spotify, connect, source, clock }) => {
  spotify.add("priv", { reachable: false });
  spotify.add("mine");
  spotify.add("other", { listed: false });
  const combined = source(await connect());
  assert.equal((await combined.getPlaylist("other")).origin, "anonymous");
  await combined.getPlaylist("mine");
  spotify.onToken = () => json({ error: "invalid_grant" }, 400);
  spotify.revokeAccessToken();
  clock.now += INTERVAL;
  await assert.rejects(combined.getPlaylist("priv"), AccountRequiredError);
  assert.equal(combined.accountSession(), "failing");
  assert.equal((await combined.getPlaylist("mine")).degraded, true);
  assert.equal((await combined.getPlaylist("other")).degraded, undefined);
  await assert.rejects(combined.getRevision("priv"), AccountRequiredError);
});

scenario("losing access to a private playlist is an error, never an empty list", async ({ spotify, connect, source, clock }) => {
  const playlist = spotify.add("priv", { reachable: false });
  const combined = source(await connect());
  await combined.getPlaylist("priv");
  playlist.listed = false;
  clock.now += INTERVAL;
  await assert.rejects(combined.getRevision("priv"), NotPublicError);
  await assert.rejects(combined.getPlaylist("priv"), NotPublicError);
  playlist.reachable = true;
  assert.equal(await combined.getRevision("priv"), "anon:rev-1");
});

scenario("an anonymous outage neither hides changes nor turns a public playlist private", async ({ spotify, connect, source }) => {
  spotify.add("pub");
  const combined = source(await connect());
  spotify.onAnonymous = (url) => (url.includes("/metadata") ? new Response("", { status: 500 }) : undefined);
  const list = await combined.getPlaylist("pub");
  assert.deepEqual([list.origin, list.isPrivate, list.revision], ["account", false, undefined]);
  await assert.rejects(combined.getRevision("pub"), /500/);
});

scenario("inspects public, private and unknown playlists with few requests", async ({ spotify, connect, source, clock }) => {
  spotify.add("other", { listed: false, anonymousIds: Array.from({ length: 130 }, (_, i) => `t${i}`) });
  const combined = source(await connect());
  const other = await combined.inspect("other");
  assert.deepEqual([other.name, other.total, other.isPrivate, other.origin], ["List other", 130, false, "anonymous"]);
  await assert.rejects(combined.inspect("priv"), NotPublicError);
  spotify.add("priv", { reachable: false, entries: [apiEntry("a"), { is_local: false, item: null }] });
  clock.now += 10_000;
  const before = spotify.accountCalls().length;
  assert.deepEqual(await combined.inspect("priv"), {
    playlistId: "priv",
    name: "List priv",
    coverUrl: "list-cover",
    total: 2,
    unavailable: 1,
    isPrivate: true,
    origin: "account",
  });
  assert.equal(spotify.accountCalls().length - before, 2);
});

async function syncFolder(world: World, source: CombinedSource, id: string): Promise<{ readonly songs: string[]; readonly revision: string | undefined }> {
  const root = dirname(world.secretsPath);
  const musicDir = join(root, "music");
  const tempDir = join(root, "tmp");
  await mkdir(tempDir, { recursive: true });
  const ops = {
    resolve: async () => ({
      candidate: { source: "ytmusic" as const, url: "u", title: "", track: "", artists: [], channel: "", album: undefined, durationSec: 200 },
      doubtful: false,
    }),
    download: async (_source: unknown, dir: string, trackId: string) => {
      const path = join(dir, `${trackId}.mp3`);
      await writeFile(path, trackId);
      return path;
    },
    tag: async () => undefined,
    retag: async () => undefined,
    fetchImage: async () => undefined,
    commit: commitFile,
  };
  const playlists = [{ name: id, playlistId: id, url: "", mode: "mirror" as const, enabled: true }];
  const summary = await runCycle(makeConfig({ playlists }), { source, ops, musicDir, tempDir, logger: rootLogger });
  const names = await readdir(join(musicDir, id));
  return { songs: names.filter((name) => name.endsWith(".mp3")).sort(), revision: summary.playlists[0]?.revision };
}

const SONG_A = "Main Artist, Feature - Song a.mp3";
const SONG_B = "Main Artist, Feature - Song b.mp3";

test("a song that leaves a private playlist is removed, but losing the account or the access removes nothing", () =>
  withTempDir((dir) =>
    withSpotify(dir, async (world) => {
      const { spotify, connect, source, clock } = world;
      const playlist = spotify.add("priv", { reachable: false });
      const account = await connect();
      const combined = source(account);
      assert.deepEqual((await syncFolder(world, combined, "priv")).songs, [SONG_A, SONG_B]);
      playlist.entries = [apiEntry("a")];
      playlist.snapshot = "s2";
      const attempts: (() => void | Promise<void>)[] = [
        () => void (spotify.onApi = () => json({}, 503)),
        () => void (spotify.onApi = () => quotaExceeded("60")),
        () => void (spotify.onApi = (path) => (path.includes("/items") ? json({ total: 2, items: path.includes("offset=0") ? [apiEntry("a")] : [] }) : undefined)),
        () => void (spotify.onApi = (path) => (path.includes("/items") ? json({ total: 0, items: [] }) : undefined)),
        () => void (spotify.onApi = () => undefined, playlist.listed = false),
      ];
      for (const attempt of attempts) {
        clock.now += INTERVAL;
        await attempt();
        assert.deepEqual((await syncFolder(world, combined, "priv")).songs, [SONG_A, SONG_B]);
      }
      playlist.listed = true;
      clock.now += INTERVAL;
      assert.deepEqual((await syncFolder(world, combined, "priv")).songs, [SONG_A]);
      await account.logout();
      assert.deepEqual((await syncFolder(world, combined, "priv")).songs, [SONG_A]);
    }),
  ));
