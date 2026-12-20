import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { AccountRequiredError, WebApiAccount } from "../src/account/account.js";
import { SecretsStore } from "../src/account/secrets.js";
import { ConfigStore } from "../src/config/store.js";
import { NotPublicError } from "../src/playlist/embedPage.js";
import { rootLogger } from "../src/utils/logger.js";
import { startWebServer } from "../src/web/server.js";
import { parseApplied, webDeps } from "../src/web/wiring.js";
import { logLines, withTempDir } from "./helpers.js";
import { Fakes, Harness, HOST, LAN_HOST, PLAYLIST_ID } from "./webHelpers.js";

async function withRealStores(
  lan: boolean,
  fn: (web: Harness, dir: string, fail: (error: Error) => void) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "web"));
    const secrets = new SecretsStore(join(dir, "secrets.json"));
    const fakes = new Fakes();
    const applied = { musicDir: "C:/Music", port: 8006, lan };
    let failure = new Error("unset");
    const deps = webDeps({
      applied,
      staticDir: join(dir, "web"),
      log: rootLogger.child("web"),
      store: new ConfigStore(join(dir, "config.json")),
      secrets,
      service: fakes.deps(dir, applied).service,
      account: await WebApiAccount.open({ secrets }),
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
    const code = /one-time code: (\S+)/.exec(logLines.findLast((line) => line.includes("one-time code")) ?? "")?.[1];
    const password = "correct horse battery";
    assert.equal((await web.call("POST", "/api/auth/setup", { body: { code, password } })).status, 204);
    const stored = await readFile(join(dir, "secrets.json"), "utf8");
    assert.equal(stored.includes(password), false);
    assert.equal((await web.call("POST", "/api/auth/login", { body: { password } })).status, 204);
    assert.equal((await web.call("GET", "/api/state")).text.includes("passwordHash"), false);
  });
});

test("a private playlist asks for the account and any other failure blames Spotify", async () => {
  await withRealStores(false, async (web, _dir, fail) => {
    const inspect = async (): Promise<unknown[]> => {
      const body = { url: `https://open.spotify.com/playlist/${PLAYLIST_ID}` };
      const { status, json } = await web.call("POST", "/api/playlists/inspect", { body });
      return [status, json["error"]];
    };
    fail(new NotPublicError("private"));
    assert.deepEqual(await inspect(), [409, "account-needed"]);
    fail(new AccountRequiredError("private"));
    assert.deepEqual(await inspect(), [409, "account-needed"]);
    fail(new Error("timeout"));
    assert.deepEqual(await inspect(), [502, "spotify-unavailable"]);
  });
});
