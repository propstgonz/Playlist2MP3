import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildOverride, hostFolder, SetupError } from "../src/setup/compose.js";
import { envFolder, parseEnvFile } from "../src/setup/envFile.js";
import { isMountPoint, isMusicMounted } from "../src/setup/mount.js";
import { prepare, type SetupIo } from "../src/setup/prepare.js";
import { makeConfig, withTempDir } from "./helpers.js";

interface Override {
  readonly services: {
    readonly playlist2mp3: {
      readonly volumes: readonly { readonly type: string; readonly source: string; readonly target: string; readonly bind: unknown }[];
      readonly ports?: readonly string[];
      readonly environment: { readonly P2M3_APPLIED: string };
    };
  };
}

function answering(...answers: string[]): SetupIo & { readonly said: string[] } {
  const said: string[] = [];
  return {
    said,
    say: (message) => said.push(message),
    ask: async () => answers.shift() ?? assert.fail("asked too many times"),
  };
}

const silent: SetupIo = { say: () => undefined, ask: undefined };

async function project(dir: string, files: Record<string, string>): Promise<void> {
  await mkdir(join(dir, "config"), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(dir, name), text);
  }
}

const text = (dir: string, name: string): Promise<string> => readFile(join(dir, name), "utf8");
const json = async (dir: string, name: string): Promise<unknown> => JSON.parse(await text(dir, name));
const service = async (dir: string): Promise<Override["services"]["playlist2mp3"]> =>
  ((await json(dir, "docker-compose.override.yml")) as Override).services.playlist2mp3;

const MUSIC = "C:/Users/Ana/Music/Playlist";

test("a new installation asks for the folder until it is a full path", async () => {
  await withTempDir(async (dir) => {
    const io = answering("", "~/Music", "Music", '"C:\\Users\\Ana\\Música nueva"');
    await prepare(dir, io);
    assert.deepEqual(await json(dir, "config/config.json"), { musicDir: "C:/Users/Ana/Música nueva", playlists: [] });
    assert.deepEqual((await service(dir)).volumes, [
      { type: "bind", source: "C:/Users/Ana/Música nueva", target: "/music", bind: { create_host_path: true } },
    ]);
    assert.equal(io.said.at(-1)?.includes("http://127.0.0.1:8006"), true);
  });
});

test("without a terminal a missing folder is an error and nothing is written", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(prepare(dir, silent), SetupError);
    assert.deepEqual(await readdir(dir), []);
  });
});

test("the .env folder moves to config.json, keeping every other option, and the .env is set aside", async () => {
  await withTempDir(async (dir) => {
    await project(dir, {
      ".env": `# folder\r\nMUSIC_HOST_DIR=${MUSIC}\r\n`,
      ".env.bak": "older backup",
      "config/config.json": JSON.stringify({ concurrency: 3, playlists: [] }),
    });
    await prepare(dir, silent);
    assert.deepEqual(await json(dir, "config/config.json"), { musicDir: MUSIC, concurrency: 3, playlists: [] });
    assert.deepEqual((await readdir(dir)).sort(), [".env.bak", ".env.bak.2", "config", "docker-compose.override.yml"]);
    assert.equal(await text(dir, ".env.bak"), "older backup");
    assert.equal((await text(dir, ".env.bak.2")).includes(MUSIC), true);
  });
});

test("other variables of the .env stay in place", async () => {
  await withTempDir(async (dir) => {
    const original = `COMPOSE_PROJECT_NAME=mine\nMUSIC_HOST_DIR='${MUSIC}'\nTOKEN=a=b\n`;
    await project(dir, { ".env": original });
    await prepare(dir, silent);
    assert.equal(await text(dir, ".env"), "COMPOSE_PROJECT_NAME=mine\nTOKEN=a=b\n");
    assert.equal(await text(dir, ".env.bak"), original);
    const before = await readdir(dir);
    await prepare(dir, silent);
    assert.deepEqual(await readdir(dir), before);
  });
});

test("config.json wins over the .env, even over one that cannot be understood", async () => {
  await withTempDir(async (dir) => {
    const config = JSON.stringify({ musicDir: "/srv/music", playlists: [] });
    await project(dir, { ".env": "MUSIC_HOST_DIR=$HOME/Music\n", "config/config.json": config });
    await prepare(dir, silent);
    assert.equal(await text(dir, "config/config.json"), config);
    assert.equal((await service(dir)).volumes[0]?.source, "/srv/music");
    assert.equal((await readdir(dir)).includes(".env"), false);
  });
});

test("a .env folder that cannot be used stops the migration and leaves everything as it was", async () => {
  for (const value of ["$HOME/Music", "~/Music", "music"]) {
    await withTempDir(async (dir) => {
      await project(dir, { ".env": `MUSIC_HOST_DIR=${value}\n` });
      await assert.rejects(prepare(dir, answering()), SetupError);
      assert.deepEqual((await readdir(dir)).sort(), [".env", "config"]);
      assert.deepEqual(await readdir(join(dir, "config")), []);
    });
  }
});

test("a .env that would hide the generated file, or a folder that cannot be used, says which file to fix", async () => {
  const cases = [
    [{ ".env": `MUSIC_HOST_DIR=${MUSIC}\nCOMPOSE_FILE=docker-compose.yml\n` }, /COMPOSE_FILE.*\.env/],
    [{ ".env": "MUSIC_HOST_DIR=~/Music\n" }, /MUSIC_HOST_DIR, en el archivo \.env/],
    [{ "config/config.json": '{ "musicDir": "~/Music" }' }, /"musicDir", en config/],
  ] as const;
  for (const [files, message] of cases) {
    await withTempDir(async (dir) => {
      await project(dir, files);
      const before = await readdir(dir);
      await assert.rejects(prepare(dir, silent), message);
      assert.deepEqual(await readdir(dir), before);
    });
  }
});

test("the folder of the example files counts as missing", async () => {
  await withTempDir(async (dir) => {
    await project(dir, {
      ".env": "MUSIC_HOST_DIR=C:/Users/YourName/Music/Playlist\n",
      "config/config.json": JSON.stringify({ musicDir: "C:/Users/YourName/Music/Playlist" }),
    });
    await assert.rejects(prepare(dir, silent), SetupError);
    await prepare(dir, answering("/srv/music"));
    assert.equal((await service(dir)).volumes[0]?.source, "/srv/music");
  });
});

test("a broken or invalid config.json is explained and nothing is changed", async () => {
  for (const config of ['{ "musicDir": "C:\\Users" }', '{ "concurrency": 99 }']) {
    await withTempDir(async (dir) => {
      await project(dir, { ".env": `MUSIC_HOST_DIR=${MUSIC}\n`, "config/config.json": config });
      await assert.rejects(prepare(dir, silent), (e: unknown) => e instanceof SetupError && e.message.includes("config/config.json"));
      assert.deepEqual((await readdir(dir)).sort(), [".env", "config"]);
      assert.equal(await text(dir, "config/config.json"), config);
    });
  }
});

test("an override file written by the user is never touched", async () => {
  for (const name of ["docker-compose.override.yml", "compose.override.yaml"]) {
    await withTempDir(async (dir) => {
      await project(dir, { [name]: "services: {}\n", "config/config.json": JSON.stringify({ musicDir: MUSIC }) });
      await assert.rejects(prepare(dir, silent), (e: unknown) => e instanceof SetupError && e.message.includes(name));
      assert.equal(await text(dir, name), "services: {}\n");
    });
  }
});

test("the generated file follows the web settings and is regenerated when they change", async () => {
  await withTempDir(async (dir) => {
    const ports = async (web: object): Promise<readonly string[] | undefined> => {
      await project(dir, { "config/config.json": JSON.stringify({ musicDir: MUSIC, web }) });
      await prepare(dir, silent);
      return (await service(dir)).ports;
    };
    assert.deepEqual(await ports({}), ["127.0.0.1:8006:8006"]);
    assert.deepEqual(await ports({ port: 9000, lan: true }), ["0.0.0.0:9000:8006"]);
    assert.deepEqual(JSON.parse((await service(dir)).environment.P2M3_APPLIED), { musicDir: MUSIC, port: 9000, lan: true });
    assert.equal(await ports({ enabled: false }), undefined);
  });
});

test("dollar signs reach Compose escaped", () => {
  const override = JSON.parse(buildOverride(makeConfig(), "/srv/$HOME/a$$b")) as Override;
  assert.equal(override.services.playlist2mp3.volumes[0]?.source, "/srv/$$HOME/a$$$$b");
  assert.equal(override.services.playlist2mp3.environment.P2M3_APPLIED.includes("/srv/$$HOME/a$$$$b"), true);
});

test("host folders are absolute or inside the project", () => {
  assert.equal(hostFolder("D:\\Mi música\\x"), "D:/Mi música/x");
  assert.equal(hostFolder("/srv/my music"), "/srv/my music");
  assert.equal(hostFolder("./music/../songs/"), "./songs");
  assert.equal(hostFolder(".\\music"), "./music");
  for (const bad of ["~/Music", "Music", "C:Music", "C:", "../music", "./", "./../x", "/", "//", "C:/", "C:\\", "D:/", "c://", "C:/music/..", "\\\\nas\\music", "//nas/music"]) {
    assert.throws(() => hostFolder(bad), SetupError, bad);
  }
});

test("reads .env values the way Compose does", () => {
  const folder = (line: string): string => envFolder(parseEnvFile(line).folder ?? "");
  assert.equal(folder("\uFEFFMUSIC_HOST_DIR = C:/Mi música/x # mine"), "C:/Mi música/x");
  assert.equal(folder("MUSIC_HOST_DIR=/a#b"), "/a#b");
  assert.equal(folder('export MUSIC_HOST_DIR="/my music"  # mine'), "/my music");
  assert.equal(folder("MUSIC_HOST_DIR='/a$b'"), "/a$b");
  assert.equal(folder("MUSIC_HOST_DIR=/old\nMUSIC_HOST_DIR=/new"), "/new");
  assert.equal(parseEnvFile("# MUSIC_HOST_DIR=/a\nOTHER=1").folder, undefined);
});

test("only a real mount counts as the music folder", async () => {
  const line = (point: string): string => `612 598 0:58 / ${point} rw,relatime - fuse.grpcfuse grpcfuse rw`;
  assert.equal(isMountPoint([line("/"), line("/config")].join("\n"), "/music"), false);
  assert.equal(isMountPoint([line("/"), line("/music/rock"), line("/musica")].join("\n"), "/music"), false);
  assert.equal(isMountPoint([line("/"), line("/music")].join("\n"), "/music"), true);
  assert.equal(isMountPoint(line("/my\\040music\\134x"), "/my music\\x"), true);
  await withTempDir(async (dir) => {
    const info = join(dir, "mountinfo");
    await writeFile(info, line("/config"));
    assert.equal(await isMusicMounted("/music", {}, info), false);
    assert.equal(await isMusicMounted("/music", { MUSIC_DIR: "/music" }, info), true);
    assert.equal(await isMusicMounted("/music", {}, join(dir, "none")), true);
  });
});
