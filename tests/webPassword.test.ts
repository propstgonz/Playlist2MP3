import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { isPrivateNetworkHost } from "../src/web/http.js";
import { AttemptLimiter } from "../src/web/limiter.js";
import { hashPassword, verifyPassword } from "../src/web/password.js";
import { logLines } from "./helpers.js";
import { Fakes, HOST, LAN_HOST, makeStatus, PORT, withServer, type Harness } from "./webHelpers.js";

const PASSWORD = "correct horse";
const LAN = { applied: { musicDir: undefined, port: PORT, lan: true } };
const storedHash = await hashPassword(PASSWORD);

function lastCode(): string {
  const code = logLines.map((line) => / ERROR .*one-time code: (\S+)/.exec(line)?.[1]).findLast((found) => found !== undefined);
  assert.ok(code !== undefined);
  return code;
}

function withPassword(): Fakes {
  const fakes = new Fakes();
  fakes.passwordHash = storedHash;
  return fakes;
}

async function signIn(web: Harness, password = PASSWORD): Promise<string> {
  const reply = await web.call("POST", "/api/auth/login", { body: { password } });
  assert.equal(reply.status, 204);
  return reply.cookies;
}

test("in the home network nothing works without a password", async () => {
  await withServer(
    async (web) => {
      const state = await web.call("GET", "/api/state");
      assert.deepEqual(state.json, { auth: { required: true, passwordSet: true, signedIn: false } });
      const closed = [
        ["GET", "/api/events"],
        ["PUT", "/api/config"],
        ["POST", "/api/playlists/inspect"],
        ["POST", "/api/sync"],
        ["GET", "/api/unknown"],
      ] as const;
      for (const [method, path] of closed) {
        const reply = await web.call(method, path, { cookie: "playlist2mp3_session=forged" });
        assert.deepEqual([reply.status, reply.json["error"]], [401, "sign-in"], path);
      }
      assert.equal(web.fakes.syncs, 0);
    },
    { ...LAN, fakes: withPassword() },
  );
});

test("in the home network only the sign-in page and its assets open without a session", async () => {
  await withServer(
    async (web) => {
      for (const path of ["/", "/ajustes", "/acceso/../ajustes", "/ACCESO", "/favicon.svg", "/covers/"]) {
        const reply = await web.call("GET", path);
        assert.deepEqual([reply.status, reply.headers.location, reply.text], [303, "/acceso", ""], path);
      }
      for (const path of ["/partials/list", `/covers/37i9dQZF1DXcBWIGoYBM5M.jpg`]) {
        const reply = await web.call("GET", path);
        assert.deepEqual([reply.status, reply.json["error"]], [401, "sign-in"], path);
      }
      assert.equal((await web.call("GET", "/_astro/app.B1x2.js")).status, 200);
      assert.equal((await web.call("GET", "/_astro/../ajustes")).status, 404);
      assert.equal((await web.call("GET", "/acceso?next=1")).status, 200);
      assert.equal((await web.call("GET", "/acceso/")).status, 200);
      assert.deepEqual(
        web.fakes.rendered.map(({ path, panel }) => [path, panel]),
        [
          ["/acceso?next=1", { auth: { required: true, passwordSet: true, signedIn: false }, lan: true, state: undefined }],
          ["/acceso/", { auth: { required: true, passwordSet: true, signedIn: false }, lan: true, state: undefined }],
        ],
      );
      const cookie = await signIn(web);
      assert.equal((await web.call("GET", "/ajustes", { cookie })).status, 200);
      assert.equal((await web.call("GET", "/partials/list", { cookie })).status, 200);
      const panel = web.fakes.rendered.at(-1)?.panel;
      assert.equal(panel?.auth.signedIn, true);
      assert.deepEqual(JSON.parse(JSON.stringify(panel?.state)), (await web.call("GET", "/api/state", { cookie })).json);
    },
    { ...LAN, fakes: withPassword() },
  );
});

test("the mode follows what is published, never the saved configuration", async () => {
  const open = new Fakes();
  open.raw = { web: { lan: false } };
  await withServer(
    async (web) => assert.deepEqual(Object.keys((await web.call("GET", "/api/state")).json), ["auth"]),
    { ...LAN, fakes: open },
  );
  const saved = new Fakes();
  saved.raw = { web: { lan: true } };
  await withServer(
    async (web) => {
      const { json } = await web.call("GET", "/api/state");
      assert.deepEqual(json["auth"], { required: false, passwordSet: false, signedIn: true });
      assert.equal((await web.call("GET", "/api/state", { host: LAN_HOST })).status, 403);
    },
    { fakes: saved },
  );
});

test("without knowing what is published, a reachable server asks for the password", async () => {
  await withServer(
    async (web) => assert.deepEqual(Object.keys((await web.call("GET", "/api/state", { host: HOST })).json), ["auth"]),
    { unapplied: true, bind: "0.0.0.0" },
  );
  await withServer(
    async (web) => {
      const reply = await web.call("GET", "/api/state", { host: `127.0.0.1:${web.server.port}` });
      assert.equal(reply.json["applied"], undefined);
      assert.deepEqual(reply.json["needsStart"], ["musicDir", "web.port", "web.lan"]);
    },
    { unapplied: true },
  );
});

test("the home network mode refuses names of the public internet", async () => {
  await withServer(async (web) => {
    const refused = [
      "evil.example:8006",
      "192.168.1.20.evil.example:8006",
      "a@192.168.1.20:8006",
      "lan.evil.example",
    ];
    for (const host of refused) {
      assert.equal((await web.call("GET", "/api/state", { host })).status, 403, host);
    }
    assert.equal(isPrivateNetworkHost(""), false);
    for (const host of ["192.168.1.20:8006", "[fe80::1]:8006", "nas:8006", "nas.local:8006", "localhost:8006"]) {
      assert.equal((await web.call("GET", "/api/state", { host })).status, 200, host);
    }
    const foreign = await web.call("POST", "/api/auth/login", {
      body: { password: PASSWORD },
      headers: { origin: "http://nas:8006" },
    });
    assert.equal(foreign.status, 403);
  }, LAN);
});

test("the first password needs the code of the logs, which works once", async () => {
  await withServer(async (web) => {
    const setup = (code: string, password: string) =>
      web.call("POST", "/api/auth/setup", { body: { code, password } });
    const code = lastCode();
    assert.match(code, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    assert.equal((await setup(code, "short")).status, 400);
    const wrong = await setup("0000-0000", PASSWORD);
    assert.deepEqual([wrong.status, wrong.json["error"]], [401, "wrong-password"]);
    const [first, second] = await Promise.all([setup(code.toLowerCase(), PASSWORD), setup(code, "another password")]);
    assert.deepEqual([first.status, second.status].sort(), [204, 401]);
    const winner = first.status === 204 ? first : second;
    assert.equal((await setup(code, "another password")).status, 401);
    assert.match(web.fakes.passwordHash ?? "", /^scrypt\$\d+\$\d+\$\d+\$[\w-]{22}\$[\w-]{43}$/);
    const state = await web.call("GET", "/api/state", { cookie: winner.cookies });
    assert.deepEqual(state.json["auth"], { required: true, passwordSet: true, signedIn: true });
    for (const secret of ["scrypt$", PASSWORD]) {
      assert.equal(state.text.includes(secret), false);
      assert.equal(logLines.some((line) => line.includes(secret)), false);
    }
  }, LAN);
});

test("a password lost while running can be created again with a new code of the logs", async () => {
  const fakes = withPassword();
  await withServer(
    async (web) => {
      fakes.passwordHash = undefined;
      const before = logLines.length;
      const login = await web.call("POST", "/api/auth/login", { body: { password: PASSWORD } });
      assert.deepEqual([login.status, login.json["error"]], [401, "sign-in"]);
      const code = lastCode();
      assert.ok(logLines.slice(before).some((line) => line.includes(code)));
      const again = await web.call("POST", "/api/auth/login", { body: { password: PASSWORD } });
      assert.equal(again.status, 401);
      assert.equal(lastCode(), code);
      const setup = await web.call("POST", "/api/auth/setup", { body: { code, password: "new password" } });
      assert.equal(setup.status, 204);
      fakes.passwordHash = undefined;
      const blind = await web.call("POST", "/api/auth/setup", { body: { code: "0000-0000", password: "other password" } });
      assert.deepEqual([blind.status, blind.json["error"]], [401, "sign-in"]);
      assert.notEqual(lastCode(), code);
      const second = await web.call("POST", "/api/auth/setup", { body: { code: lastCode(), password: "other password" } });
      assert.equal(second.status, 204);
    },
    { ...LAN, fakes },
  );
});

test("every start has a new code, and a failed save gives another one", async () => {
  await withServer(async () => undefined, LAN);
  const previous = lastCode();
  await withServer(async (web) => {
    const code = lastCode();
    assert.notEqual(code, previous);
    const setup = (value: string) =>
      web.call("POST", "/api/auth/setup", { body: { code: value, password: PASSWORD } });
    assert.equal((await setup(previous)).status, 401);
    web.fakes.failPasswordUpdate = true;
    assert.equal((await setup(code)).status, 500);
    web.fakes.failPasswordUpdate = false;
    assert.equal((await setup(code)).status, 401);
    assert.equal((await setup(lastCode())).status, 204);
  }, LAN);
  const before = logLines.length;
  await withServer(async () => undefined, { ...LAN, fakes: withPassword() });
  assert.equal(logLines.slice(before).some((line) => line.includes("one-time code")), false);
});

test("the session cookie is protected, random and checked", async () => {
  await withServer(
    async (web) => {
      const login = (password: string) => web.call("POST", "/api/auth/login", { body: { password } });
      const replies = await Promise.all([login(PASSWORD), login(PASSWORD)]);
      for (const reply of replies) {
        const cookies = reply.headers["set-cookie"] ?? [];
        assert.equal(cookies.length, 2);
        for (const cookie of cookies) {
          assert.match(cookie, /; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict$/);
        }
        assert.match(cookies[0] ?? "", /^playlist2mp3_session=[\w-]{43}; Path=\/; Max-Age=2592000;/);
      }
      assert.notEqual(replies[0].cookies, replies[1].cookies);
      assert.equal((await web.call("POST", "/api/sync", { cookie: replies[0].cookies })).status, 202);
      const wrong = await login("wrong password");
      assert.deepEqual([wrong.status, wrong.json["error"], wrong.cookies], [401, "wrong-password", ""]);
    },
    { ...LAN, fakes: withPassword() },
  );
});

test("signing out ends the session and its event stream, and only those", async () => {
  await withServer(
    async (web) => {
      const [mine, other] = [await signIn(web), await signIn(web)];
      const [reader, otherReader] = [await web.listen(mine), await web.listen(other)];
      const reply = await web.call("POST", "/api/auth/logout", { cookie: mine });
      assert.equal(reply.status, 204);
      assert.match(reply.headers["set-cookie"]?.[0] ?? "", /^playlist2mp3_session=; Path=\/; Max-Age=0;/);
      await reader.ended;
      assert.equal((await web.call("POST", "/api/sync", { cookie: mine })).status, 401);
      assert.equal((await web.call("POST", "/api/sync", { cookie: other })).status, 202);
      web.fakes.setStatus(makeStatus({ lastFullCheckAt: 7 }));
      await otherReader.until((events) => events.some((event) => event.type === "status" && event.status.lastFullCheckAt === 7));
    },
    { ...LAN, fakes: withPassword() },
  );
});

test("a session expires after 30 days and does not survive a restart", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    let cookie = "";
    const sync = async (web: Harness): Promise<number> => (await web.call("POST", "/api/sync", { cookie })).status;
    await withServer(
      async (web) => {
        cookie = await signIn(web);
        mock.timers.tick(30 * 86_400_000 - 1);
        assert.equal(await sync(web), 202);
        mock.timers.tick(1);
        assert.equal(await sync(web), 401);
        cookie = await signIn(web);
      },
      { ...LAN, fakes: withPassword() },
    );
    await withServer(async (web) => assert.equal(await sync(web), 401), { ...LAN, fakes: withPassword() });
  } finally {
    mock.timers.reset();
  }
});

test("changing the password needs a session and ends the others", async () => {
  await withServer(
    async (web) => {
      const change = (cookie?: string) =>
        web.call("POST", "/api/auth/setup", { body: { password: "a new password", code: "" }, cookie });
      const refused = await change();
      assert.deepEqual([refused.status, refused.json["error"]], [401, "sign-in"]);
      assert.equal(web.fakes.passwordHash, storedHash);
      const [mine, other] = [await signIn(web), await signIn(web)];
      const reader = await web.listen(other);
      const changed = await change(mine);
      assert.equal(changed.status, 204);
      await reader.ended;
      assert.equal((await web.call("POST", "/api/sync", { cookie: other })).status, 401);
      assert.equal((await web.call("POST", "/api/sync", { cookie: mine })).status, 401);
      assert.equal((await web.call("POST", "/api/sync", { cookie: changed.cookies })).status, 202);
      assert.equal((await web.call("POST", "/api/auth/login", { body: { password: PASSWORD } })).status, 401);
      await signIn(web, "a new password");
    },
    { ...LAN, fakes: withPassword() },
  );
});

test("a sign-in with the old password does not survive a change at the same time", async () => {
  const fakes = withPassword();
  const build = fakes.deps.bind(fakes);
  const reads = [storedHash, storedHash];
  fakes.deps = (staticDir, applied) => ({
    ...build(staticDir, applied),
    passwords: {
      read: async () => ({ passwordHash: reads.shift() ?? "changed meanwhile" }),
      update: async () => undefined,
    },
  });
  await withServer(
    async (web) => {
      const reply = await web.call("POST", "/api/auth/login", { body: { password: PASSWORD } });
      assert.deepEqual([reply.status, reply.json["error"], reply.cookies], [401, "sign-in", ""]);
      assert.deepEqual(reads, []);
    },
    { ...LAN, fakes },
  );
});

test("wrong passwords are limited, and a known browser is not locked out by others", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const fakes = withPassword();
    let known = "";
    await withServer(
      async (web) => {
        known = await signIn(web);
      },
      { ...LAN, fakes },
    );
    await withServer(
      async (web) => {
        const login = (password: string, cookie?: string) =>
          web.call("POST", "/api/auth/login", { body: { password }, cookie });
        const guesses = await Promise.all(Array.from({ length: 12 }, () => login("wrong password")));
        assert.equal(guesses.filter((reply) => reply.status === 401).length, 5);
        assert.equal(guesses.filter((reply) => reply.status === 429).length, 7);
        const limited = await login(PASSWORD);
        assert.deepEqual([limited.status, limited.json["error"]], [429, "too-many-attempts"]);
        assert.ok(Number(limited.json["retryAfterSec"]) <= 30);
        assert.equal(limited.headers["retry-after"], String(limited.json["retryAfterSec"]));
        assert.equal((await login(PASSWORD, "playlist2mp3_device=abc.def")).status, 429);
        assert.equal((await login(PASSWORD, known)).status, 204);
        const knownGuesses = await Promise.all(Array.from({ length: 6 }, () => login("wrong password", known)));
        assert.equal(knownGuesses.filter((reply) => reply.status === 429).length, 1);
        mock.timers.tick(30_000);
        assert.equal((await login(PASSWORD)).status, 204);
      },
      { ...LAN, fakes },
    );
  } finally {
    mock.timers.reset();
  }
});

test("wrong codes are limited by address and in total", async () => {
  await withServer(async (web) => {
    const guess = (localAddress: string, code = "00000000") =>
      web.call("POST", "/api/auth/setup", { body: { code, password: PASSWORD }, localAddress });
    for (const address of ["127.0.0.2", "127.0.0.3", "127.0.0.4", "127.0.0.5"]) {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        assert.equal((await guess(address)).status, 401);
      }
      assert.equal((await guess(address)).status, 429);
    }
    assert.equal((await guess("127.0.0.6", lastCode())).status, 429);
    assert.equal(web.fakes.passwordHash, undefined);
  }, LAN);
});

test("the limiter recovers with time and refused attempts do not extend the wait", () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const limiter = new AttemptLimiter();
    const limit = [{ key: "a", burst: 2, intervalMs: 1000 }];
    limiter.take(limit);
    limiter.take(limit);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      assert.throws(() => limiter.take(limit));
    }
    mock.timers.tick(1000);
    limiter.take(limit);
    assert.throws(() => limiter.take(limit));
    limiter.refund(limit);
    limiter.take(limit);
  } finally {
    mock.timers.reset();
  }
});

test("passwords are salted and a damaged hash is never accepted", async () => {
  assert.notEqual(await hashPassword(PASSWORD), storedHash);
  assert.equal(await verifyPassword(PASSWORD, storedHash), true);
  assert.equal(await verifyPassword(`${PASSWORD} `, storedHash), false);
  assert.equal(await verifyPassword("caf\u00e9 caf\u00e9", await hashPassword("cafe\u0301 cafe\u0301")), true);
  for (const damaged of ["", "plain", "scrypt$1$1$1$$"]) {
    await assert.rejects(verifyPassword(PASSWORD, damaged), /damaged/);
  }
});
