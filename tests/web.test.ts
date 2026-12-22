import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { mock, test } from "node:test";
import { ConfigError } from "../src/config/schema.js";
import { PlaylistNotAccessibleError } from "../src/web/deps.js";
import { EventStream } from "../src/web/events.js";
import { startWebServer } from "../src/web/server.js";
import { logLines } from "./helpers.js";
import { Fakes, HOST, makeStatus, PLAYLIST_ID, withServer } from "./webHelpers.js";

const PLAYLIST_URL = `https://open.spotify.com/playlist/${PLAYLIST_ID}`;

test("asking for a sync reads a hand edit first, and an invalid file does not prevent it", async () => {
  await withServer(async (web) => {
    assert.equal((await web.call("POST", "/api/sync")).status, 202);
    web.fakes.applyError = new Error("broken file");
    assert.equal((await web.call("POST", "/api/sync")).status, 202);
    assert.deepEqual([web.fakes.applied, web.fakes.syncs], [2, 2]);
  });
});

test("only the local address is accepted as host", async () => {
  await withServer(async (web) => {
    const foreign = [
      "evil.example:8006",
      "localhost.evil.example:8006",
      "127.0.0.1:8006.evil.example",
      "127.0.0.2:8006",
      "192.168.1.20:8006",
    ];
    for (const host of foreign) {
      for (const path of ["/", "/api/state", "/_astro/app.B1x2.js", "/covers/x.jpg", "/api/events"]) {
        assert.equal((await web.call("GET", path, { host })).status, 403, `${host} ${path}`);
      }
    }
    assert.equal((await web.call("GET", "/api/state")).status, 200);
    assert.equal((await web.call("GET", "/api/state", { host: "localhost:8006" })).status, 200);
    assert.deepEqual(web.fakes.rendered, []);
  });
});

test("the local address works on any port, so an SSH tunnel can use another local port", async () => {
  await withServer(async (web) => {
    for (const host of ["127.0.0.1:9000", "127.0.0.1", "[::1]:9000", "localhost:9000"]) {
      assert.equal((await web.call("GET", "/api/state", { host })).status, 200, host);
    }
    assert.equal((await web.call("POST", "/api/sync", { host: "127.0.0.1:9000" })).status, 202);
    const moved = await web.call("GET", "/ajustes", { host: "localhost:9000" });
    assert.deepEqual([moved.status, moved.headers.location], [302, "http://127.0.0.1:9000/ajustes"]);
  });
});

test("pages opened with localhost move to 127.0.0.1 and keep the path", async () => {
  await withServer(async (web) => {
    const cases = [
      ["/", "/"],
      ["/_astro/app.B1x2.js?x=1", "/_astro/app.B1x2.js"],
      ["//evil.example/a", "//evil.example/a"],
    ] as const;
    for (const [path, target] of cases) {
      const reply = await web.call("GET", path, { host: "localhost:8006" });
      assert.equal(reply.status, 302);
      assert.equal(reply.headers.location, `http://${HOST}${target}`);
    }
  });
});

test("every answer carries the security headers and never CORS", async () => {
  await withServer(async (web) => {
    const replies = [
      await web.call("GET", "/"),
      await web.call("GET", "/nothing"),
      await web.call("GET", "/api/state"),
      await web.call("GET", "/", { host: "evil.example" }),
      await web.call("GET", "/_astro/app.B1x2.js"),
      await web.call("OPTIONS", "/api/config", {
        headers: { origin: "http://evil.example", "access-control-request-method": "PUT" },
      }),
    ];
    for (const { headers } of replies) {
      const policy = String(headers["content-security-policy"]);
      assert.equal(
        policy,
        "default-src 'self'; img-src 'self' data: https://i.scdn.co https://mosaic.scdn.co " +
          "https://image-cdn-ak.spotifycdn.com https://image-cdn-fa.spotifycdn.com; object-src 'none'; " +
          "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      );
      assert.doesNotMatch(policy, /unsafe/);
      assert.equal(headers["x-content-type-options"], "nosniff");
      assert.equal(headers["referrer-policy"], "no-referrer");
      assert.equal(headers["cross-origin-opener-policy"], "same-origin");
      assert.equal(headers["cross-origin-resource-policy"], "same-origin");
      assert.equal(Object.keys(headers).some((name) => name.startsWith("access-control")), false);
    }
    assert.equal(replies[2]?.headers["cache-control"], "no-store");
    assert.equal(replies[5]?.status, 403);
  });
});

test("changes need the origin of the page and JSON content", async () => {
  await withServer(async (web) => {
    const origins = [
      undefined,
      "null",
      "http://evil.example",
      "http://127.0.0.1:9999",
      "http://localhost:8006",
      "https://127.0.0.1:8006",
    ];
    const changes = [["PUT", "/api/config"], ["POST", "/api/sync"], ["POST", "/api/playlists/inspect"]] as const;
    for (const origin of origins) {
      for (const [method, path] of changes) {
        assert.equal((await web.call(method, path, { headers: { origin } })).status, 403, `${origin} ${path}`);
      }
    }
    for (const site of ["cross-site", "same-site"]) {
      assert.equal((await web.call("GET", "/api/events", { headers: { "sec-fetch-site": site } })).status, 403);
      assert.equal((await web.call("POST", "/api/sync", { headers: { "sec-fetch-site": site } })).status, 403);
    }
    const body = { config: {}, etag: "v1" };
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "application/jsonp", undefined]) {
      const reply = await web.call("PUT", "/api/config", { body, headers: { "content-type": type } });
      assert.equal(reply.status, 415);
    }
    assert.equal(web.fakes.syncs, 0);
    assert.equal(web.fakes.writes, 0);
    assert.equal((await web.call("POST", "/api/sync", { headers: { "sec-fetch-site": "same-origin" } })).status, 202);
    assert.equal(web.fakes.syncs, 1);
  });
});

test("static files come from the client build and only /_astro is cached forever", async () => {
  await withServer(async (web) => {
    const script = await web.call("GET", "/_astro/app.B1x2.js");
    assert.equal(script.status, 200);
    assert.equal(script.headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal(script.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal((await web.call("GET", "/_astro/site.C3y4.css")).headers["content-type"], "text/css; charset=utf-8");
    const icon = await web.call("GET", "/favicon.svg");
    assert.deepEqual([icon.status, icon.headers["cache-control"]], [200, "no-cache"]);
    const cached = await web.call("GET", "/favicon.svg", { headers: { "if-none-match": icon.headers.etag } });
    assert.equal(cached.status, 304);
    const head = await web.call("HEAD", "/_astro/app.B1x2.js");
    assert.deepEqual([head.status, head.text], [200, ""]);
    assert.equal((await web.call("GET", "/_astro/missing.js")).status, 404);
    assert.equal((await web.call("GET", "/_astro/../index")).status, 404);
    assert.deepEqual(web.fakes.rendered, []);
    const attempts = [
      "/../secrets.json",
      "/%2e%2e/secrets.json",
      "/..%2fsecrets.json",
      "/..\\secrets.json",
      "/_astro/../../secrets.json",
      "/_astro/..%2f..%2fsecrets.json",
      "/%252e%252e/secrets.json",
      "/secrets.json%00.js",
      "//secrets.json",
      "/index.html",
    ];
    for (const path of attempts) {
      const reply = await web.call("GET", path);
      assert.doesNotMatch(reply.text, /top-secret|prerendered/, path);
    }
    assert.equal((await web.call("GET", "http://evil.example/")).status, 400);
  });
});

test("pages go to the renderer with the state of GET /api/state", async () => {
  await withServer(async (web) => {
    web.fakes.raw = { playlists: [] };
    const page = await web.call("GET", "/ajustes?tab=1");
    assert.equal(page.status, 200);
    assert.equal(page.headers["content-type"], "text/html; charset=utf-8");
    assert.match(String(page.headers["content-security-policy"]), /^default-src 'self';/);
    const [rendered] = web.fakes.rendered;
    assert.equal(rendered?.path, "/ajustes?tab=1");
    assert.deepEqual(rendered?.panel.auth, { required: false, passwordSet: false, signedIn: true });
    assert.equal(rendered?.panel.lan, false);
    assert.deepEqual(JSON.parse(JSON.stringify(rendered?.panel.state)), (await web.call("GET", "/api/state")).json);
    assert.equal((await web.call("HEAD", "/")).status, 200);
    web.fakes.renderMissing = true;
    const missing = await web.call("GET", "/nothing");
    assert.deepEqual([missing.status, missing.json["error"]], [404, "not-found"]);
    assert.equal((await web.call("POST", "/ajustes", { body: {} })).status, 404);
    assert.equal(web.fakes.rendered.length, 2);
  });
});

test("a partial needs a request of the page itself", async () => {
  await withServer(async (web) => {
    assert.equal((await web.call("GET", "/partials/list")).status, 200);
    const foreign = await web.call("GET", "/partials/list", { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(foreign.status, 403);
    assert.equal((await web.call("GET", "/partials/list", { headers: { origin: "http://evil.example" } })).status, 403);
    const navigation = await web.call("GET", "/", { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(navigation.status, 200);
  });
});

test("the state shows the raw configuration and what is really published", async () => {
  await withServer(
    async (web) => {
      web.fakes.raw = { musicDir: "C:/New", web: { port: 9000, lan: true } };
      const { json } = await web.call("GET", "/api/state");
      assert.deepEqual(json["config"], web.fakes.raw);
      assert.deepEqual(json["auth"], { required: false, passwordSet: false, signedIn: true });
      assert.deepEqual(json["applied"], { musicDir: "C:/Old", port: 8006, lan: false });
      assert.deepEqual(json["needsStart"], ["musicDir", "web.port", "web.lan"]);
      web.fakes.raw = { musicDir: "C:/Old", web: { port: 8006 } };
      assert.deepEqual((await web.call("GET", "/api/state")).json["needsStart"], []);
      web.fakes.raw = { nonsense: true };
      const broken = await web.call("GET", "/api/state");
      assert.equal(broken.status, 200);
      assert.deepEqual(broken.json["needsStart"], []);
    },
    { applied: { musicDir: "C:/Old", port: 8006, lan: false } },
  );
});

test("saving writes, applies and announces the new version", async () => {
  await withServer(async (web) => {
    const reader = await web.listen();
    const config = { web: { port: 9000 }, playlists: [{ name: "A", url: PLAYLIST_URL }] };
    const reply = await web.call("PUT", "/api/config", { body: { config, etag: "v1" } });
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.json, { etag: "v2", needsStart: ["web.port"] });
    assert.deepEqual(web.fakes.raw, config);
    assert.equal(web.fakes.applied, 1);
    await reader.until((events) => events.some((event) => event.type === "config" && event.etag === "v2"));
    web.fakes.applyError = new Error("busy");
    assert.equal((await web.call("PUT", "/api/config", { body: { config, etag: "v2" } })).status, 200);
    const off = await web.call("PUT", "/api/config", { body: { config: { web: { enabled: false } }, etag: "v3" } });
    assert.deepEqual(off.json["needsStart"], ["web.enabled"]);
  });
});

test("invalid or outdated configurations are never written", async () => {
  await withServer(async (web) => {
    const put = (config: unknown, etag: unknown = "v1") => web.call("PUT", "/api/config", { body: { config, etag } });
    const cases: [unknown, string][] = [
      [{ playlists: [{ name: "A", url: "https://evil.example/" }] }, "playlists[0].url"],
      [{ web: { port: 0 } }, "web.port"],
      [{ web: { lan: "yes" } }, "web.lan"],
      [{ musicDir: "music" }, "musicDir"],
      [{ musicDir: "C:/Music\nports: x" }, "musicDir"],
      [{ unknown: 1 }, "unknown"],
    ];
    for (const [config, path] of cases) {
      const reply = await put(config);
      assert.equal(reply.status, 422, path);
      assert.equal(reply.json["error"], "invalid-config");
      assert.equal(reply.json["path"], path);
    }
    for (const config of [null, [], "text"]) {
      assert.equal((await put(config)).status, 400);
    }
    assert.equal((await put({}, 5)).status, 400);
    const conflict = await put({}, "v0");
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json["error"], "conflict");
    assert.deepEqual(web.fakes.previewed, []);
    assert.equal(web.fakes.writes, 0);
    assert.equal(web.fakes.applied, 0);
    assert.equal((await put({ musicDir: "C:/Users/Someone/Music" })).status, 200);
  });
});

test("saving something that deletes songs asks first", async () => {
  await withServer(async (web) => {
    const removal = { playlist: "A", files: ["x.mp3"], unknown: false };
    const nothing = { playlist: "C", files: [], unknown: false };
    const unknown = { playlist: "B", files: [], unknown: true };
    const put = (etag: string, confirmRemovals?: unknown) =>
      web.call("PUT", "/api/config", { body: { config: {}, etag, confirmRemovals } });
    web.fakes.removals = [removal, nothing, unknown];
    const asked = await put("v1");
    assert.equal(asked.status, 428);
    assert.equal(asked.json["error"], "confirm-removals");
    assert.deepEqual(asked.json["removals"], [removal, unknown]);
    web.fakes.removals = [unknown];
    assert.equal((await put("v1")).status, 428);
    assert.equal((await put("v1", "true")).status, 428);
    assert.equal(web.fakes.writes, 0);
    assert.equal((await put("v1", true)).status, 200);
    web.fakes.removals = [nothing];
    assert.equal((await put("v2")).status, 200);
  });
});

test("large and malformed bodies are refused", async () => {
  await withServer(async (web) => {
    const rawBody = JSON.stringify({ config: { a: "x".repeat(260 * 1024) }, etag: "v1" });
    assert.equal((await web.call("PUT", "/api/config", { rawBody })).status, 413);
    const chunked = await web.call("PUT", "/api/config", {
      rawBody,
      headers: { "content-length": undefined, "transfer-encoding": "chunked" },
    });
    assert.equal(chunked.status, 413);
    for (const text of ["{", "", "[]", "null"]) {
      assert.equal((await web.call("PUT", "/api/config", { rawBody: text })).status, 400, text);
    }
    assert.equal(web.fakes.writes, 0);
  });
});

test("inspecting passes on only the playlist id", async () => {
  await withServer(async (web) => {
    const inspect = (url: unknown) => web.call("POST", "/api/playlists/inspect", { body: { url } });
    const refused = [
      "http://169.254.169.254/",
      `https://open.spotify.com.evil.example/playlist/${PLAYLIST_ID}`,
      "file:///etc/passwd",
      5,
    ];
    for (const url of refused) {
      assert.equal((await inspect(url)).status, 400);
    }
    assert.deepEqual(web.fakes.inspected, []);
    const found = await inspect(`${PLAYLIST_URL}?si=abc`);
    assert.equal(found.status, 200);
    assert.equal(found.headers["content-type"], "application/json; charset=utf-8");
    assert.deepEqual(web.fakes.inspected, [PLAYLIST_ID]);
    web.fakes.inspectError = new PlaylistNotAccessibleError();
    const missing = await inspect(PLAYLIST_URL);
    assert.deepEqual([missing.status, missing.json["error"]], [404, "not-accessible"]);
    assert.match(String(missing.json["message"]), /Make it public/);
    web.fakes.inspectError = new Error("socket hang up");
    const failed = await inspect(PLAYLIST_URL);
    assert.deepEqual([failed.status, failed.json["error"]], [502, "spotify-unavailable"]);
    assert.doesNotMatch(failed.text, /socket/);
  });
});

test("an unexpected failure gives no details and the server goes on", async () => {
  await withServer(async (web) => {
    web.fakes.readError = new Error("EACCES /config/private-path");
    const reply = await web.call("GET", "/api/state");
    assert.deepEqual([reply.status, reply.json["error"]], [500, "internal"]);
    assert.doesNotMatch(reply.text, /EACCES|private-path|server\.ts/);
    assert.ok(logLines.some((line) => line.includes("GET /api/state") && line.includes("EACCES")));
    web.fakes.readError = new ConfigError("not valid JSON");
    assert.equal((await web.call("GET", "/api/state")).status, 422);
    web.fakes.readError = undefined;
    assert.equal((await web.call("GET", "/api/state")).status, 200);
    assert.equal((await web.call("GET", "/api/unknown")).status, 404);
    assert.equal((await web.call("POST", "/api/auth/login", { body: { password: "x" } })).status, 404);
  });
});

test("events start with the status, and bursts are joined", async () => {
  await withServer(async (web) => {
    const reader = await web.listen();
    assert.equal(reader.response.headers["content-type"], "text/event-stream; charset=utf-8");
    await reader.until((events) => events.length >= 1);
    assert.deepEqual(reader.events.map((event) => event.type), ["status"]);
    for (let count = 1; count <= 50; count += 1) {
      web.fakes.setStatus(makeStatus({ lastFullCheckAt: count }));
    }
    await reader.until((events) =>
      events.some((event) => event.type === "status" && event.status.lastFullCheckAt === 50),
    );
    assert.equal(reader.events.length, 3);
  });
});

test("the number of open event streams is limited and closing frees a place", async () => {
  await withServer(async (web) => {
    const readers = await Promise.all(Array.from({ length: 20 }, () => web.listen()));
    assert.ok(readers.every((reader) => reader.response.statusCode === 200));
    assert.equal((await web.call("GET", "/api/events")).status, 429);
    readers[0]?.response.destroy();
    let next = await web.listen();
    while (next.response.statusCode === 429) {
      next = await web.listen();
    }
    assert.equal(next.response.statusCode, 200);
  });
});

class FakeResponse extends EventEmitter {
  readonly frames: string[] = [];
  accepts = true;
  finished = "";

  writeHead(): void {
    this.finished = "";
  }

  write(frame: string): boolean {
    this.frames.push(frame);
    return this.accepts;
  }

  end(): void {
    this.finished = "ended";
  }

  destroy(): void {
    this.finished = "destroyed";
  }
}

test("a slow client receives only the latest state and a dead one is dropped", () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const fakes = new Fakes();
  const deps = fakes.deps("", undefined);
  const stream = new EventStream(deps.service, () => true);
  try {
    const slow = new FakeResponse();
    slow.accepts = false;
    stream.open(slow as unknown as ServerResponse, undefined);
    assert.equal(slow.frames.length, 1);
    for (let count = 1; count <= 100; count += 1) {
      stream.configSaved(`v${count}`);
    }
    assert.equal(slow.frames.length, 1);
    slow.accepts = true;
    slow.emit("drain");
    assert.deepEqual(slow.frames.slice(1), ['data: {"type":"config","etag":"v100"}\n\n']);
    mock.timers.tick(25_000);
    assert.equal(slow.frames.at(-1), ": keep-alive\n\n");
    slow.accepts = false;
    stream.configSaved("v101");
    mock.timers.tick(25_000);
    assert.equal(slow.finished, "");
    mock.timers.tick(25_000);
    assert.equal(slow.finished, "destroyed");
  } finally {
    stream.close();
    mock.timers.reset();
  }
  assert.equal(fakes.statusListeners.size, 0);
});

test("a busy port or a missing page folder is logged and does not throw", async () => {
  await withServer(async (web) => {
    const fakes = new Fakes();
    const deps = fakes.deps("src/web", { musicDir: undefined, port: 8006, lan: false });
    assert.equal(await startWebServer(deps, { host: "127.0.0.1", port: web.server.port }), undefined);
    assert.ok(logLines.some((line) => line.includes("ERROR") && line.includes("EADDRINUSE")));
    assert.equal(fakes.statusListeners.size, 0);
    const missing = { ...deps, staticDir: "does-not-exist" };
    assert.equal(await startWebServer(missing, { host: "127.0.0.1", port: 0 }), undefined);
  });
});

test("closing ends the event streams and idle connections at once", async () => {
  let closed: Promise<unknown>[] = [];
  let startedAt = 0;
  await withServer(async (web) => {
    const reader = await web.listen();
    const idle = connect(web.server.port, "127.0.0.1");
    await new Promise((resolve) => idle.once("connect", resolve));
    idle.on("error", () => idle.destroy());
    closed = [reader.ended, new Promise((resolve) => idle.once("close", resolve))];
    startedAt = performance.now();
  });
  await Promise.all(closed);
  assert.ok(performance.now() - startedAt < 3_000);
});

test("a cover is only the image the sync saved for a configured playlist", async () => {
  await withServer(async (web) => {
    const other = "0123456789abcdefABCDEF";
    web.fakes.raw = {
      playlists: [
        { name: "Mis: Favoritas", url: PLAYLIST_URL },
        { name: "Sin portada", url: `https://open.spotify.com/playlist/${other}` },
      ],
    };
    const folder = join(web.fakes.musicDir, "Mis_ Favoritas");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, ".playlist2mp3.json"), JSON.stringify({ version: 1, cover: "https://i.scdn.co/image/a", tracks: {} }));
    await writeFile(join(folder, "Mis_ Favoritas.jpg"), "jpeg-bytes");
    await mkdir(join(web.fakes.musicDir, "Sin portada"), { recursive: true });
    await writeFile(join(web.fakes.musicDir, "Sin portada", "Sin portada.jpg"), "user image");
    await writeFile(join(web.fakes.musicDir, "secret.jpg"), "top-secret");

    const cover = await web.call("GET", `/covers/${PLAYLIST_ID}.jpg`);
    assert.deepEqual([cover.status, cover.headers["content-type"], cover.text], [200, "image/jpeg", "jpeg-bytes"]);
    const refused = [
      `/covers/${other}.jpg`,
      "/covers/AAAAAAAAAAAAAAAAAAAAAA.jpg",
      `/covers/${PLAYLIST_ID}.png`,
      `/covers/${PLAYLIST_ID}`,
      `/covers/${PLAYLIST_ID.slice(1)}.jpg`,
      "/covers/../secret.jpg",
      "/covers/..%2fsecret.jpg",
      "/covers/%2e%2e%2fsecret.jpg",
      "/covers/Mis%20Favoritas.jpg",
      "/covers/secret.jpg",
      `/covers/${PLAYLIST_ID}.jpg/..`,
    ];
    for (const path of refused) {
      const reply = await web.call("GET", path);
      assert.equal(reply.status, 404, path);
      assert.doesNotMatch(reply.text, /top-secret|user image/, path);
    }
    web.fakes.raw = { nonsense: true };
    assert.equal((await web.call("GET", `/covers/${PLAYLIST_ID}.jpg`)).status, 404);
    assert.deepEqual(web.fakes.rendered, []);
  });
});
