import { posix } from "node:path";
import type { AppConfig } from "../types/index.js";
import type { AppliedSettings } from "../web/api.js";

export const OVERRIDE_FILE = "docker-compose.override.yml";
export const OTHER_OVERRIDE_FILES = ["compose.override.yml", "compose.override.yaml", "docker-compose.override.yaml"];
export const APPLIED_VARIABLE = "P2M3_APPLIED";
const CONTAINER_PORT = 8006;
const OWNER_KEY = "x-playlist2mp3";
const EXAMPLE_FOLDER = /^C:[\\/]Users[\\/](?:YourName|TuNombre)[\\/]/i;

export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

export function isExampleFolder(folder: string): boolean {
  return EXAMPLE_FOLDER.test(folder);
}

export function hostFolder(folder: string): string {
  if (/^[A-Za-z]:[\\/]/.test(folder)) {
    const path = folder.replace(/\\/g, "/");
    if (posix.normalize(path.slice(2)) === "/") {
      throw new SetupError(`"${folder}" es el disco entero. Elige una carpeta para la música.`);
    }
    return path;
  }
  if (/^(?:\\\\|\/\/)/.test(folder)) {
    throw new SetupError(`"${folder}" es una carpeta de red y Docker no puede usarla así. Elige una carpeta de este ordenador.`);
  }
  if (folder.startsWith("/")) {
    if (posix.normalize(folder) === "/") {
      throw new SetupError('"/" es el disco entero. Elige una carpeta para la música.');
    }
    return folder;
  }
  if (/^\.[\\/]/.test(folder)) {
    const inside = posix.normalize(folder.replace(/\\/g, "/")).replace(/\/$/, "");
    if (inside === "." || inside === ".." || inside.startsWith("../")) {
      throw new SetupError(`"${folder}" no está dentro de la carpeta del proyecto. Escribe la ruta completa.`);
    }
    return `./${inside}`;
  }
  throw new SetupError(
    `"${folder}" no es una ruta completa. Escríbela entera, sin abreviaturas como ~: ` +
      "C:/Users/Ana/Music/Playlist en Windows, /Users/ana/Music/Playlist en Mac o /home/ana/Music/Playlist en Linux.",
  );
}

export function isOwnOverride(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && OWNER_KEY in parsed;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return false;
    }
    throw error;
  }
}

function escapeForCompose(text: string): string {
  return text.replaceAll("$", "$$$$");
}

export function buildOverride(config: AppConfig, musicDir: string): string {
  const { enabled, port, lan } = config.web;
  const applied: AppliedSettings = { musicDir, port, lan };
  const service = {
    volumes: [
      {
        type: "bind",
        source: escapeForCompose(hostFolder(musicDir)),
        target: "/music",
        bind: { create_host_path: true },
      },
    ],
    ...(enabled ? { ports: [`${lan ? "0.0.0.0" : "127.0.0.1"}:${port}:${CONTAINER_PORT}`] } : {}),
    environment: { [APPLIED_VARIABLE]: escapeForCompose(JSON.stringify(applied)) },
  };
  const override = {
    [OWNER_KEY]: "Generated from config/config.json by start.cmd and start.sh. Changes made here are lost.",
    services: { playlist2mp3: service },
  };
  return `${JSON.stringify(override, null, 2)}\n`;
}
