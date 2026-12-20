import { SetupError } from "./compose.js";

const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*[=:]\s*(.*?)\s*$/;
export const MUSIC_VARIABLE = "MUSIC_HOST_DIR";

export interface EnvFile {
  readonly folder: string | undefined;
  readonly rest: string | undefined;
}

export function envFolder(raw: string): string {
  const single = /^'([^']*)'/.exec(raw)?.[1];
  if (single !== undefined) {
    return single;
  }
  const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(raw)?.[1];
  const value = quoted?.replace(/\\(["\\])/g, "$1") ?? raw.replace(/(?:^|\s+)#.*$/, "");
  if (/(?:^|[^$])\$[A-Za-z_{]/.test(value)) {
    throw new SetupError(
      `La carpeta de música de tu .env usa una variable (${value}). Escribe la ruta completa en "musicDir", dentro de config/config.json.`,
    );
  }
  return value.replaceAll("$$", "$").trim();
}

export function parseEnvFile(text: string): EnvFile {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const nameOf = (line: string): string | undefined => ASSIGNMENT.exec(line)?.[1];
  const folder = lines.flatMap((line) => (nameOf(line) === MUSIC_VARIABLE ? [ASSIGNMENT.exec(line)?.[2] ?? ""] : [])).at(-1);
  const others = lines.filter((line) => nameOf(line) !== MUSIC_VARIABLE);
  return {
    folder,
    rest: others.some((line) => line.trim() !== "" && !line.trim().startsWith("#")) ? others.join("\n") : undefined,
  };
}
