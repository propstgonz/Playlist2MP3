import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigStore } from "../src/config/store.js";
import { NotPublicError } from "../src/playlist/embedPage.js";
import { rootLogger } from "../src/utils/logger.js";
import { startWebServer } from "../src/web/server.js";
import { WebSecrets } from "../src/web/secrets.js";
import { loadPages, parseApplied, webDeps } from "../src/web/wiring.js";
import { logLines, withTempDir } from "./helpers.js";
import { Fakes, Harness, HOST, LAN_HOST, PLAYLIST_ID } from "./webHelpers.js";

async function withRealStores(
  lan: boolean,
  fn: (web: Harness, dir: string, fail: (error: Error) => void) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "web"));
    const fakes = new Fakes();
    const applied = { musicDir: "C:/Music", port: 8006, lan };
    let failure = new Error("unset");
    const deps = webDeps({
      applied,
      staticDir: join(dir, "web"),
      musicDir: join(dir, "music"),
      pages: fakes.deps(dir, applied).pages,
      log: rootLogger.child("web"),
      store: new ConfigStore(join(dir, "config.json")),
      passwords: new WebSecrets(join(dir, "secrets.json"), rootLogger.child("web")),
      service: fakes.deps(dir, applied).service,
      source: { inspect: () => Promise.reject(failure) },
    });
    const server = await startWebServer(deps, { host: "127.0.0.1", port: 0 });
    assert.ok(server);
    try {
      await fn(new Harness(server, fakes, lan ? LAN_HOST : HOST), dir, (error) => (failure = error));
    } finally {
      await server.close();
    }
  });
}

test("what the start program applied is read back, and anything else counts as not applied", () => {
  const applied = { musicDir: "C:/Music", port: 8006, lan: false };
  assert.deepEqual(parseApplied(JSON.stringify(applied)), applied);
  for (const text of [undefined, "", "{", "[]", "null", '{"port":"8006","lan":false}', '{"port":8006}']) {
    assert.equal(parseApplied(text), undefined, String(text));
  }
});

test("the first save creates config.json, and a hand edit afterwards is never overwritten", async () => {
  await withRealStores(false, async (web, dir) => {
    const file = join(dir, "config.json");
    const { etag } = (await web.call("GET", "/api/state")).json;
    const config = { musicDir: "C:/Music", playlists: [] };
    const saved = await web.call("PUT", "/api/config", { body: { config, etag } });
    assert.equal(saved.status, 200);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), config);

    const edited = JSON.stringify({ ...config, logLevel: "debug" });
    await writeFile(file, edited);
    const late = await web.call("PUT", "/api/config", { body: { config, etag: saved.json["etag"] } });
    assert.deepEqual([late.status, late.json["error"]], [409, "conflict"]);
    assert.equal(await readFile(file, "utf8"), edited);

    const wrong = await web.call("PUT", "/api/config", { body: { config: { ...config, musicDir: "//server/share" }, etag } });
    assert.deepEqual([wrong.status, wrong.json["path"]], [422, "musicDir"]);
  });
});

test("the password survives in the secrets file only as a hash", async () => {
  await withRealStores(true, async (web, dir) => {
    const old = { spotify: { refreshToken: "old-refresh-token" }, web: { passwordHash: "scrypt$1" } };
    assert.deepEqual(await new WebSecrets(join(dir, "secrets.json"), rootLogger).read(), undefined);
    await writeFile(join(dir, "secrets.json"), JSON.stringify(old));
    assert.deepEqual(await new WebSecrets(join(dir, "secrets.json"), rootLogger).read(), { passwordHash: "scrypt$1" });
    const code = /one-time code: (\S+)/.exec(logLines.findLast((line) => line.includes("one-time code")) ?? "")?.[1];
    const password = "correct horse battery";
    assert.equal((await web.call("POST", "/api/auth/setup", { body: { code, password } })).status, 204);
    const stored = await readFile(join(dir, "secrets.json"), "utf8");
    assert.equal(stored.includes(password), false);
    assert.deepEqual(Object.keys(JSON.parse(stored) as object), ["web"]);
    if (process.platform !== "win32") {
      assert.equal((await stat(join(dir, "secrets.json"))).mode & 0o777, 0o600);
    }
    const hash = (JSON.parse(stored) as { web: { passwordHash: string } }).web.passwordHash;
    assert.equal((await web.call("POST", "/api/auth/login", { body: { password } })).status, 204);
    const cookie = (await web.call("POST", "/api/auth/login", { body: { password } })).cookies;
    const state = await web.call("GET", "/api/state", { cookie });
    assert.equal(state.status, 200);
    assert.equal(state.text.includes("passwordHash") || state.text.includes(hash), false);
    assert.equal(logLines.some((line) => line.includes(hash) || line.includes(password)), false);
    const page = web.fakes.rendered.length;
    assert.equal((await web.call("GET", "/", { cookie })).status, 200);
    assert.equal(JSON.stringify(web.fakes.rendered.slice(page)).includes(hash), false);
  });
});

test("a private playlist asks to make it public and any other failure blames Spotify", async () => {
  await withRealStores(false, async (web, _dir, fail) => {
    const inspect = async (): Promise<unknown[]> => {
      const body = { url: `https://open.spotify.com/playlist/${PLAYLIST_ID}` };
      const { status, json } = await web.call("POST", "/api/playlists/inspect", { body });
      return [status, json["error"]];
    };
    fail(new NotPublicError("private"));
    assert.deepEqual(await inspect(), [404, "not-accessible"]);
    fail(new Error("timeout"));
    assert.deepEqual(await inspect(), [502, "spotify-unavailable"]);
  });
});

test("the page renderer is loaded from the build, and a missing build is explained", async () => {
  await withTempDir(async (dir) => {
    const entry = join(dir, "server", "entry.mjs");
    assert.equal(await loadPages(entry, rootLogger.child("web")), undefined);
    assert.ok(logLines.some((line) => line.includes("ERROR") && line.includes("npm run build:web")));
    await mkdir(join(dir, "server"));
    await writeFile(entry, "export const other = 1;");
    assert.equal(await loadPages(entry, rootLogger.child("web")), undefined);
    const built = join(dir, "server", "built.mjs");
    await writeFile(built, "export function handler(req, res) { res.end('page'); }");
    assert.equal(typeof (await loadPages(built, rootLogger.child("web"))), "function");
  });
});

test("a config.json broken by hand keeps the panel open and only a known good one is saved over it", async () => {
  await withRealStores(false, async (web, dir) => {
    const file = join(dir, "config.json");
    const broken = '{ "playlists": [ ], }';
    await writeFile(file, broken);
    const blind = await web.call("GET", "/api/state");
    assert.equal(blind.status, 200);
    assert.deepEqual(blind.json["config"], {});
    assert.match(String((blind.json["status"] as Record<string, unknown>)["configError"]), /config\.json has a mistake/);
    assert.equal((await web.call("GET", "/")).status, 200);
    const refused = await web.call("PUT", "/api/config", { body: { config: { playlists: [] }, etag: blind.json["etag"] } });
    assert.deepEqual([refused.status, refused.json["error"]], [409, "invalid-config"]);
    assert.match(String(refused.json["message"]), /by hand/);
    assert.equal(await readFile(file, "utf8"), broken);

    const good = { musicDir: "C:/Music", playlists: [{ name: "A", url: `https://open.spotify.com/playlist/${PLAYLIST_ID}` }] };
    await writeFile(file, JSON.stringify(good));
    assert.deepEqual((await web.call("GET", "/api/state")).json["config"], good);
    await writeFile(file, broken);
    const recovered = await web.call("GET", "/api/state");
    assert.equal(recovered.status, 200);
    assert.deepEqual(recovered.json["config"], good);
    assert.match(String((recovered.json["status"] as Record<string, unknown>)["configError"]), /previous settings keep working/);
    const fixed = { ...good, logLevel: "debug" };
    const saved = await web.call("PUT", "/api/config", { body: { config: fixed, etag: recovered.json["etag"] } });
    assert.equal(saved.status, 200);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), fixed);
  });
});
