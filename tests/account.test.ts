import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { inspect } from "node:util";
import { AccountRequiredError, LoginError, type WebApiAccount } from "../src/account/account.js";
import { CLIENT_ID, REDIRECT_URI, json, quotaExceeded, withSpotify, type World } from "./fakeSpotify.js";
import { logLines, withTempDir } from "./helpers.js";

const MINUTE = 60_000;
const LIBRARY = "/me/playlists?limit=50&offset=0";

function scenario(name: string, fn: (world: World) => Promise<void>): void {
  test(name, () => withTempDir((dir) => withSpotify(dir, fn)));
}

function begin(account: WebApiAccount): { readonly state: string; readonly url: URL } {
  const url = new URL(account.beginLogin(CLIENT_ID, REDIRECT_URI).authorizeUrl);
  return { state: url.searchParams.get("state") ?? "", url };
}

function login(account: WebApiAccount, state: string): Promise<unknown> {
  return account.completeLogin({ code: "the-code", state, error: undefined });
}

function gate(): { readonly opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

scenario("logs in with PKCE, the two read scopes and no client secret", async ({ spotify, openAccount, secrets }) => {
  const account = await openAccount();
  assert.deepEqual(account.state(), { status: "none" });
  let changes = 0;
  account.onChange(() => (changes += 1));
  const { state, url } = begin(account);
  assert.equal(url.origin + url.pathname, "https://accounts.spotify.com/authorize");
  assert.equal(url.searchParams.get("scope"), "playlist-read-private playlist-read-collaborative");
  assert.equal(url.searchParams.get("redirect_uri"), REDIRECT_URI);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(state.length >= 43, true);
  const result = await account.completeLogin({ code: "the-code", state, error: undefined });
  assert.equal(result.status, "connected");
  assert.equal(result.status === "connected" && result.name, "Alex");
  assert.equal(result.status === "connected" && result.expiresAt - result.authorizedAt, 180 * 86_400_000);
  const { form } = spotify.calls[0] ?? assert.fail("no token request");
  assert.equal(createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url"), url.searchParams.get("code_challenge"));
  assert.equal(form.has("client_secret"), false);
  assert.equal((await secrets.read("spotify"))?.refreshToken, spotify.refreshToken);
  assert.equal(changes, 1);
});

scenario("a login state works once, for ten minutes, and only if it was issued here", async ({ spotify, openAccount, clock }) => {
  const account = await openAccount();
  await assert.rejects(login(account, "made-up"), LoginError);
  const first = begin(account);
  await login(account, first.state);
  await assert.rejects(login(account, first.state), LoginError);
  const late = begin(account);
  clock.now += 10 * MINUTE;
  await assert.rejects(login(account, late.state), LoginError);
  const denied = begin(account);
  await assert.rejects(account.completeLogin({ code: undefined, state: denied.state, error: "access_denied" }), /not granted/);
  await assert.rejects(login(account, denied.state), LoginError);
  assert.equal(spotify.accountCalls("/api/token").length, 1);
});

scenario("a user outside the app's allowlist gets an explanation and no session", async ({ spotify, openAccount, secrets }) => {
  const account = await openAccount();
  spotify.onApi = () => json({ error: { status: 403 } }, 403);
  await assert.rejects(login(account, begin(account).state), /User Management/);
  assert.equal(account.state().status, "none");
  assert.equal(await secrets.read("spotify"), undefined);
});

scenario("a rotated refresh token is on disk before the new access token is used", async ({ spotify, connect, secretsPath, openAccount }) => {
  spotify.rotate = true;
  const account = await connect();
  let onDisk = "";
  spotify.onApi = async () => {
    onDisk = await readFile(secretsPath, "utf8");
    return undefined;
  };
  await account.get(LIBRARY);
  assert.equal(onDisk.includes(spotify.refreshToken), true);
  const restarted = await openAccount();
  await restarted.get(LIBRARY);
  assert.equal(restarted.state().status, "connected");
});

scenario("simultaneous requests share one refresh", async ({ spotify, connect }) => {
  spotify.rotate = true;
  const account = await connect();
  await Promise.all([account.get(LIBRARY), account.get(LIBRARY), account.get("/me")]);
  assert.equal(spotify.accountCalls("/api/token").length, 1);
  spotify.revokeAccessToken();
  await Promise.all([account.get(LIBRARY), account.get(LIBRARY), account.get("/me")]);
  assert.equal(spotify.accountCalls("/api/token").length, 2);
});

scenario("an aborted caller does not abort the refresh, which would lose a rotated token", async ({ spotify, connect, secrets }) => {
  spotify.rotate = true;
  const account = await connect();
  const waiting = gate();
  const asked = gate();
  spotify.onToken = async () => {
    asked.open();
    await waiting.opened;
    return undefined;
  };
  const controller = new AbortController();
  const request = account.get(LIBRARY, controller.signal);
  await asked.opened;
  controller.abort();
  await assert.rejects(request, /Aborted/);
  waiting.open();
  await account.get(LIBRARY);
  assert.equal(spotify.accountCalls("/api/token").length, 1);
  assert.equal((await secrets.read("spotify"))?.refreshToken, spotify.refreshToken);
});

scenario("the access token is renewed shortly before it expires", async ({ spotify, connect, clock }) => {
  const account = await connect();
  await account.get("/me");
  clock.now += 58 * MINUTE;
  await account.get("/me");
  assert.equal(spotify.accountCalls("/api/token").length, 1);
  clock.now += 2 * MINUTE;
  await account.get("/me");
  assert.equal(spotify.accountCalls("/api/token").length, 2);
});

scenario("invalid_grant deletes the token, keeps the password and stays expired after a restart", async ({ spotify, connect, secrets, openAccount }) => {
  await secrets.update("web", () => ({ passwordHash: "hash" }));
  const account = await connect();
  spotify.onToken = () => json({ error: "invalid_grant" }, 400);
  await assert.rejects(account.get(LIBRARY), AccountRequiredError);
  assert.deepEqual(account.state(), { status: "expired", name: "Alex" });
  await assert.rejects(account.playlists(0), AccountRequiredError);
  assert.equal(spotify.accountCalls().length, 1);
  assert.equal((await secrets.read("spotify"))?.refreshToken, undefined);
  assert.equal((await secrets.read("web"))?.passwordHash, "hash");
  assert.deepEqual((await openAccount()).state(), { status: "expired", name: "Alex" });
});

scenario("network errors, 429 and 5xx while refreshing keep the token", async ({ spotify, connect, secrets }) => {
  const account = await connect();
  const answers = [
    () => Promise.reject(new TypeError("fetch failed")),
    () => json({ error: "server_error" }, 503),
    () => new Response("<html>", { status: 502 }),
    () => json({}, 429),
    () => json({ error: "invalid_client" }, 400),
  ];
  for (const answer of answers) {
    spotify.onToken = answer;
    await assert.rejects(account.get(LIBRARY));
    const state = account.state();
    assert.equal(state.status === "connected" && state.problem !== undefined, true);
    assert.equal((await secrets.read("spotify"))?.refreshToken, "refresh-secret-0");
  }
  spotify.onToken = () => undefined;
  await account.playlists(0);
  const state = account.state();
  assert.equal(state.status === "connected" && state.problem, undefined);
});

scenario("a used up quota stops every account request until Retry-After has passed", async ({ spotify, connect, clock }) => {
  const account = await connect();
  spotify.onApi = () => quotaExceeded("7200");
  await assert.rejects(account.get(LIBRARY), /quota/);
  const state = account.state();
  assert.equal(state.status === "connected" && state.blockedUntil, clock.now + 7_200_000);
  const before = spotify.calls.length;
  spotify.onApi = () => undefined;
  clock.now += 7_199_000;
  await assert.rejects(account.get(LIBRARY), /quota/);
  await assert.rejects(account.playlists(0), /quota/);
  assert.equal(spotify.calls.length, before);
  clock.now += 1_000;
  await account.playlists(0);
  const after = account.state();
  assert.equal(after.status === "connected" && after.blockedUntil, undefined);
});

scenario("a plain rate limit is retried a few times", async ({ spotify, connect }) => {
  const account = await connect();
  let left = 2;
  spotify.onApi = () => (left-- > 0 ? json({ error: { status: 429 } }, 429, { "retry-after": "0" }) : undefined);
  await account.get("/me");
  spotify.onApi = () => json({ error: { status: 429 } }, 429, { "retry-after": "0" });
  const before = spotify.accountCalls("/v1/me").length;
  await assert.rejects(account.get("/me"), /rate limiting/);
  assert.equal(spotify.accountCalls("/v1/me").length - before, 3);
  const state = account.state();
  assert.equal(state.status === "connected" && state.blockedUntil, undefined);
});

scenario("a rejected access token is renewed once, not forever", async ({ spotify, connect }) => {
  const account = await connect();
  await account.get("/me");
  spotify.revokeAccessToken();
  await account.get("/me");
  spotify.onApi = () => json({ error: { status: 401 } }, 401);
  const before = spotify.accountCalls("/api/token").length;
  await assert.rejects(account.get("/me"), /twice/);
  assert.equal(spotify.accountCalls("/api/token").length - before, 1);
});

scenario("a refresh that ends after logout does not bring the token back", async ({ spotify, connect, secrets, openAccount }) => {
  spotify.rotate = true;
  const account = await connect();
  const waiting = gate();
  const asked = gate();
  spotify.onToken = async () => {
    asked.open();
    await waiting.opened;
    return undefined;
  };
  const request = assert.rejects(account.get(LIBRARY), AccountRequiredError);
  await asked.opened;
  await account.logout();
  waiting.open();
  await request;
  assert.deepEqual(account.state(), { status: "none" });
  assert.equal(await secrets.read("spotify"), undefined);
  assert.deepEqual((await openAccount()).state(), { status: "none" });
});

scenario("a login that ends after logout is discarded, and logout cancels open login links", async ({ spotify, openAccount, secrets }) => {
  const account = await openAccount();
  const waiting = gate();
  const asked = gate();
  spotify.onToken = async () => {
    asked.open();
    await waiting.opened;
    return undefined;
  };
  const open = begin(account);
  const finishing = assert.rejects(login(account, begin(account).state), LoginError);
  await asked.opened;
  await account.logout();
  waiting.open();
  await finishing;
  await assert.rejects(login(account, open.state), LoginError);
  assert.equal(account.state().status, "none");
  assert.equal(await secrets.read("spotify"), undefined);
});

scenario("a new login replaces the session even while the old one is refreshing", async ({ spotify, connect, secrets }) => {
  spotify.rotate = true;
  const account = await connect();
  const waiting = gate();
  const asked = gate();
  spotify.onToken = async (form) => {
    if (form.get("grant_type") !== "refresh_token") {
      return undefined;
    }
    asked.open();
    await waiting.opened;
    return json({ access_token: "old-account", refresh_token: "old-account-rotated", expires_in: 3600 });
  };
  const old = assert.rejects(account.get(LIBRARY), AccountRequiredError);
  await asked.opened;
  const url = new URL(account.beginLogin("d".repeat(32), REDIRECT_URI).authorizeUrl);
  await login(account, url.searchParams.get("state") ?? "");
  waiting.open();
  await old;
  const stored = await secrets.read("spotify");
  assert.equal(stored?.clientId, "d".repeat(32));
  assert.equal(stored?.refreshToken, spotify.refreshToken);
});

scenario("the library is read page by page, cached and shared, and failures are not hammered", async ({ spotify, connect, clock }) => {
  for (let i = 0; i < 120; i += 1) {
    spotify.add(`p${i}`, { owner: i === 0 ? "spotify" : "me" });
  }
  const account = await connect();
  const [first] = await Promise.all(Array.from({ length: 10 }, () => account.playlists(MINUTE)));
  assert.equal(first?.length, 120);
  assert.equal(first?.[0]?.ownedBySpotify, true);
  assert.equal(first?.[1]?.owner, "Name of me");
  assert.equal(spotify.accountCalls("/me/playlists").length, 3);
  clock.now += MINUTE - 1;
  await account.playlists(MINUTE);
  assert.equal(spotify.accountCalls("/me/playlists").length, 3);
  clock.now += 1;
  spotify.onApi = () => json({}, 404);
  await assert.rejects(account.playlists(MINUTE));
  await assert.rejects(account.playlists(MINUTE));
  assert.equal(spotify.accountCalls("/me/playlists").length, 4);
});

scenario("a new login while the library is being read never mixes two accounts", async ({ spotify, connect }) => {
  for (let i = 0; i < 60; i += 1) {
    spotify.add(`old${i}`);
  }
  const account = await connect();
  const waiting = gate();
  const asked = gate();
  spotify.onApi = async (path) => {
    if (path.includes("offset=50")) {
      asked.open();
      await waiting.opened;
    }
    return undefined;
  };
  const reading = assert.rejects(account.playlists(MINUTE), AccountRequiredError);
  await asked.opened;
  await login(account, begin(account).state);
  spotify.playlists.clear();
  spotify.add("new");
  waiting.open();
  await reading;
  assert.deepEqual((await account.playlists(MINUTE)).map(({ playlistId }) => playlistId), ["new"]);
});

scenario("a library that arrives in part is an error, not a shorter library", async ({ spotify, connect }) => {
  spotify.onApi = () => json({ total: 80, next: null, items: [] });
  await assert.rejects((await connect()).playlists(0), /only part/);
});

scenario("the secrets file keeps the other section, sets corrupt files aside and is only for its owner", async ({ secrets, secretsPath }) => {
  await Promise.all([
    secrets.update("web", () => ({ passwordHash: "hash" })),
    secrets.update("spotify", () => ({ clientId: CLIENT_ID, name: "Alex", authorizedAt: 1, refreshToken: "r" })),
  ]);
  assert.equal((await secrets.read("web"))?.passwordHash, "hash");
  if (process.platform !== "win32") {
    assert.equal((await stat(secretsPath)).mode & 0o777, 0o600);
  }
  await writeFile(secretsPath, JSON.stringify({ spotify: "damaged", web: { passwordHash: "hash" } }));
  assert.equal(await secrets.read("spotify"), undefined);
  await secrets.update("spotify", () => ({ clientId: CLIENT_ID, name: "Alex", authorizedAt: 1, refreshToken: "r" }));
  assert.equal((await secrets.read("web"))?.passwordHash, "hash");
  await writeFile(secretsPath, '{"spotify": {"refreshToken": "half');
  assert.equal(await secrets.read("web"), undefined);
  await secrets.update("web", () => ({ passwordHash: "new" }));
  const names = await readdir(secretsPath.replace(/[\\/]secrets\.json$/, ""));
  assert.equal(names.filter((name) => name.startsWith("secrets.json.corrupt-")).length, 1);
  assert.equal((await secrets.read("web"))?.passwordHash, "new");
});

scenario("no token, code or verifier reaches the logs, the state or the account object", async ({ spotify, openAccount }) => {
  const from = logLines.length;
  const account = await openAccount();
  const seen: unknown[] = [];
  account.onChange(() => seen.push(account.state()));
  const pending = begin(account);
  await login(account, pending.state);
  spotify.rotate = true;
  spotify.revokeAccessToken();
  await account.playlists(0);
  const errors: string[] = [];
  const keep = (error: unknown): void => {
    errors.push(inspect(error));
  };
  spotify.revokeAccessToken();
  spotify.onToken = () => json({ error: "server_error", refresh_token: spotify.refreshToken }, 500);
  await account.get("/me").catch(keep);
  spotify.onToken = () => new Response(`broken ${spotify.refreshToken}`);
  await account.get("/me").catch(keep);
  spotify.onToken = () => json({ error: "invalid_grant" }, 400);
  await account.get("/me").catch(keep);
  assert.equal(errors.length, 3);
  const verifier = spotify.calls[0]?.form.get("code_verifier") ?? assert.fail("no verifier");
  const text = [...logLines.slice(from), ...errors, JSON.stringify(seen), JSON.stringify(account), inspect(account, { depth: 9, showHidden: true })].join("\n");
  for (const secret of [...spotify.issued, "refresh-secret-0", "the-code", verifier]) {
    assert.equal(text.includes(secret), false, secret);
  }
});
