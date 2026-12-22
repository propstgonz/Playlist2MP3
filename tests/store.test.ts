import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.js";
import { ConfigError } from "../src/config/schema.js";
import { ConfigConflictError, ConfigStore, MISSING_ETAG } from "../src/config/store.js";
import { withTempDir } from "./helpers.js";

const PLAYLIST = { name: "Rock", url: "https://open.spotify.com/playlist/37i9dQZF1DWXRqgorJj26U" };

test("a missing config.json is a state the first save can start from", async () => {
  await withTempDir(async (dir) => {
    const store = new ConfigStore(join(dir, "config.json"));
    assert.deepEqual(await store.read(), { exists: false, raw: {}, etag: MISSING_ETAG });
    const etag = await store.write({ playlists: [PLAYLIST] }, MISSING_ETAG);
    const saved = await store.read();
    assert.deepEqual(saved, { exists: true, raw: { playlists: [PLAYLIST] }, etag });
    assert.equal(await readFile(store.path, "utf8"), `${JSON.stringify({ playlists: [PLAYLIST] }, null, 2)}\n`);
    assert.deepEqual(await readdir(dir), ["config.json"]);
  });
});

test("a hand edit made after reading is never overwritten", async () => {
  await withTempDir(async (dir) => {
    const store = new ConfigStore(join(dir, "config.json"));
    const etag = await store.write({ playlists: [] }, MISSING_ETAG);
    const edited = '{ "playlists": [], "concurrency": 3 }';
    await writeFile(store.path, edited);
    await assert.rejects(store.write({ playlists: [PLAYLIST] }, etag), ConfigConflictError);
    await assert.rejects(store.write({ playlists: [PLAYLIST] }, MISSING_ETAG), ConfigConflictError);
    assert.equal(await readFile(store.path, "utf8"), edited);
    assert.deepEqual(await readdir(dir), ["config.json"]);
  });
});

test("of two saves started from the same version only the first one wins", async () => {
  await withTempDir(async (dir) => {
    const store = new ConfigStore(join(dir, "config.json"));
    const etag = await store.write({ playlists: [] }, MISSING_ETAG);
    const results = await Promise.allSettled([store.write({ concurrency: 3 }, etag), store.write({ concurrency: 4 }, etag)]);
    assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected"]);
    assert.deepEqual((await store.read()).raw, { concurrency: 3 });
    const last = await store.write({ concurrency: 5 }, (await store.read()).etag);
    assert.equal((await store.read()).etag, last);
  });
});

test("an invalid configuration is refused before touching the file, naming the option", async () => {
  await withTempDir(async (dir) => {
    const store = new ConfigStore(join(dir, "config.json"));
    await assert.rejects(store.write({ concurrency: 99 }, MISSING_ETAG), (e: unknown) => e instanceof ConfigError && e.path === "concurrency");
    assert.deepEqual(await readdir(dir), []);
    await writeFile(store.path, '{ "concurrency": 99 }');
    await assert.rejects(loadConfig(store.path), (e: unknown) => e instanceof ConfigError && e.path === "concurrency");
    await writeFile(store.path, "{ broken");
    await assert.rejects(store.read(), ConfigError);
    await writeFile(store.path, "[]");
    await assert.rejects(store.read(), ConfigError);
  });
});

test("saving keeps the permissions the file had", { skip: process.platform === "win32" }, async () => {
  await withTempDir(async (dir) => {
    const store = new ConfigStore(join(dir, "config.json"));
    const etag = await store.write({}, MISSING_ETAG);
    await chmod(store.path, 0o640);
    await store.write({ concurrency: 3 }, etag);
    assert.equal((await stat(store.path)).mode & 0o777, 0o640);
  });
});
