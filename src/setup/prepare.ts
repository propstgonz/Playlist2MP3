import { constants } from "node:fs";
import { chown, copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { ConfigStore } from "../config/store.js";
import { ConfigError, parseConfig } from "../config/schema.js";
import { readTextIfExists, removeIfExists, writeFileAtomic, writeIfChanged } from "../filesystem/files.js";
import type { AppConfig } from "../types/index.js";
import { errorMessage } from "../utils/logger.js";
import type { JsonObject } from "../web/api.js";
import {
  buildOverride,
  hostFolder,
  isExampleFolder,
  isOwnOverride,
  OTHER_OVERRIDE_FILES,
  OVERRIDE_FILE,
  SetupError,
} from "./compose.js";
import { envFolder, parseEnvFile } from "./envFile.js";

const QUESTION = `
¿En qué carpeta de tu ordenador quieres guardar la música?
Dentro se creará una carpeta por cada playlist. Si ya usabas una, escribe la misma y no se descargará nada dos veces.
Escribe la ruta completa, por ejemplo:
  Windows:  C:/Users/Ana/Music/Playlist
  Mac:      /Users/ana/Music/Playlist
  Linux:    /home/ana/Music/Playlist
`;

export interface SetupIo {
  readonly say: (message: string) => void;
  readonly ask: ((question: string) => Promise<string>) | undefined;
}

async function askMusicDir(io: SetupIo): Promise<string> {
  if (io.ask === undefined) {
    throw new SetupError(
      'Falta la carpeta de la música. Escribe "musicDir" en config/config.json, por ejemplo "musicDir": "C:/Users/Ana/Music/Playlist", y vuelve a intentarlo.',
    );
  }
  io.say(QUESTION);
  for (;;) {
    const answer = (await io.ask("Carpeta: ")).trim().replace(/^(["'])(.*)\1$/, "$2").trim();
    if (answer === "") {
      continue;
    }
    try {
      hostFolder(answer);
      parseConfig({ musicDir: answer });
      return /^(?:[A-Za-z]:|\.)\\/.test(answer) ? answer.replace(/\\/g, "/") : answer;
    } catch (error) {
      if (!(error instanceof SetupError || error instanceof ConfigError)) {
        throw error;
      }
      io.say(error.message);
    }
  }
}

function assertFolder(folder: string, origin: string): void {
  try {
    hostFolder(folder);
  } catch (error) {
    throw error instanceof SetupError ? new SetupError(`${error.message}\nCorrígelo en ${origin}.`) : error;
  }
}

function validate(raw: JsonObject): AppConfig {
  try {
    return parseConfig(raw);
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new SetupError(`config/config.json tiene un error. Corrígelo y vuelve a intentarlo.\n  ${error.message}`);
    }
    throw error;
  }
}

async function readConfig(store: ConfigStore): ReturnType<ConfigStore["read"]> {
  try {
    return await store.read();
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new SetupError(
        `No se puede leer config/config.json. Comprueba las comas y las comillas, y escribe las rutas con / en vez de \\.\n  ${error.message}`,
      );
    }
    throw error;
  }
}

async function assertOverrideIsOurs(projectDir: string): Promise<void> {
  const present = await readdir(projectDir);
  const current = await readTextIfExists(join(projectDir, OVERRIDE_FILE));
  const foreign =
    OTHER_OVERRIDE_FILES.find((name) => present.includes(name)) ??
    (current !== undefined && !isOwnOverride(current) ? OVERRIDE_FILE : undefined);
  if (foreign !== undefined) {
    throw new SetupError(
      `Ya tienes un archivo ${foreign} que no ha creado este programa, y no se va a tocar. ` +
        `Este programa necesita crear ${OVERRIDE_FILE}: renombra el tuyo, vuelve a intentarlo y ` +
        "después carga tus cambios con docker compose -f.",
    );
  }
}

async function retireEnvFile(projectDir: string, rest: string | undefined): Promise<string> {
  const path = join(projectDir, ".env");
  const present = await readdir(projectDir);
  let backup = ".env.bak";
  for (let copy = 2; present.includes(backup); copy += 1) {
    backup = `.env.bak.${copy}`;
  }
  await copyFile(path, join(projectDir, backup), constants.COPYFILE_EXCL);
  await (rest === undefined ? removeIfExists(path) : writeFileAtomic(path, rest));
  return backup;
}

async function giveToOwner(projectDir: string, names: readonly string[], io: SetupIo): Promise<void> {
  if (process.getuid?.() !== 0) {
    return;
  }
  const owner = await stat(projectDir);
  if (owner.uid === 0) {
    return;
  }
  for (const name of names) {
    const path = join(projectDir, name);
    try {
      if ((await stat(path)).uid === 0) {
        await chown(path, owner.uid, owner.gid);
      }
    } catch (error) {
      io.say(`Aviso: ${name} no ha quedado a tu nombre (${errorMessage(error)}).`);
    }
  }
}

export async function prepare(projectDir: string, io: SetupIo): Promise<AppConfig> {
  await assertOverrideIsOurs(projectDir);
  const store = new ConfigStore(join(projectDir, "config", "config.json"));
  const stored = await readConfig(store);
  const configured = validate(stored.raw).musicDir;
  const usable = configured !== undefined && !isExampleFolder(configured) ? configured : undefined;

  const envText = await readTextIfExists(join(projectDir, ".env"));
  const env = envText === undefined ? undefined : parseEnvFile(envText);
  if (env?.rest !== undefined && /^\s*(?:export\s+)?COMPOSE_FILE\s*[=:]/m.test(env.rest)) {
    throw new SetupError(
      `Tu .env define COMPOSE_FILE, y con eso Docker no leería ${OVERRIDE_FILE}. Quita esa línea de .env y vuelve a intentarlo.`,
    );
  }
  const migrated = usable === undefined && env?.folder !== undefined ? envFolder(env.folder) : "";
  const fromEnv = migrated === "" || isExampleFolder(migrated) ? undefined : migrated;

  const musicDir = usable ?? fromEnv ?? (await askMusicDir(io));
  assertFolder(musicDir, fromEnv === musicDir ? "MUSIC_HOST_DIR, en el archivo .env" : '"musicDir", en config/config.json');
  const raw: JsonObject = Object.assign({ musicDir }, stored.exists ? {} : { playlists: [] }, stored.raw, { musicDir });
  const config = validate(raw);
  const created = [OVERRIDE_FILE, "config", "config/config.json"];

  if (configured !== musicDir) {
    await mkdir(join(projectDir, "config"), { recursive: true });
    await store.write(raw, stored.etag);
    io.say(`Carpeta de la música guardada en config/config.json: ${musicDir}`);
  }
  if (env?.folder !== undefined) {
    if (usable !== undefined) {
      io.say(`Tu .env decía ${env.folder}. Se usa la carpeta de config/config.json: ${musicDir}`);
    }
    const backup = await retireEnvFile(projectDir, env.rest);
    created.push(backup, ...(env.rest === undefined ? [] : [".env"]));
    io.say(`El archivo .env ya no hace falta. Queda una copia en ${backup}.`);
  }
  await writeIfChanged(join(projectDir, OVERRIDE_FILE), buildOverride(config, musicDir));
  await giveToOwner(projectDir, created, io);

  if (config.web.enabled) {
    io.say(`Todo listo. La web de configuración estará en http://127.0.0.1:${config.web.port}`);
    if (config.web.lan) {
      io.say(`Desde otros dispositivos de tu red: http://<IP de este ordenador>:${config.web.port}`);
    }
  } else {
    io.say('Todo listo. La web está desactivada ("web.enabled": false).');
  }
  return config;
}

async function main(): Promise<void> {
  process.exitCode = 1;
  const terminal = process.stdin.isTTY && process.stdout.isTTY ? createInterface(process.stdin, process.stdout) : undefined;
  const say = (message: string): void => {
    process.stdout.write(`${message}\n`);
  };
  terminal?.on("SIGINT", () => {
    say("\nCancelado.");
    process.exit(1);
  });
  try {
    await prepare(process.argv[2] ?? "/project", { say, ask: terminal && ((question) => terminal.question(question)) });
    process.exitCode = 0;
  } catch (error) {
    process.stderr.write(`\n${errorMessage(error)}\n`);
  } finally {
    terminal?.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
