import { readTextIfExists } from "../filesystem/files.js";

export const MUSIC_NOT_MOUNTED =
  "The music folder is not connected to the container, so nothing is synchronized and no file is touched. " +
  "Run start.cmd (Windows) or ./start.sh (Mac and Linux) in the project folder to connect it.";

export function isMountPoint(mountInfo: string, dir: string): boolean {
  return mountInfo.split("\n").some((line) => {
    const mountPoint = line.split(" ")[4];
    return mountPoint?.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8))) === dir;
  });
}

export async function isMusicMounted(
  musicDir: string,
  env: NodeJS.ProcessEnv = process.env,
  mountInfoFile = "/proc/self/mountinfo",
): Promise<boolean> {
  if (env["MUSIC_DIR"]) {
    return true;
  }
  const mountInfo = await readTextIfExists(mountInfoFile);
  return mountInfo === undefined || isMountPoint(mountInfo, musicDir);
}
