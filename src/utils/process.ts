import { spawn } from "node:child_process";

const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;
const STDERR_TAIL_CHARS = 2000;
const GROUP_KILL = process.platform !== "win32";

export class CommandError extends Error {
  readonly stdout: string;
  readonly killed: boolean;

  constructor(message: string, stdout: string, killed: boolean) {
    super(message);
    this.name = "CommandError";
    this.stdout = stdout;
    this.killed = killed;
  }
}

export interface RunOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  readonly maxBuffer?: number;
}

export function runCommand(bin: string, args: readonly string[], options: RunOptions): Promise<string> {
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new CommandError(`${bin} not started: aborted`, "", true));
      return;
    }
    const child = spawn(bin, [...args], { detached: GROUP_KILL, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let killReason: string | undefined;
    let settled = false;

    const kill = (reason: string): void => {
      killReason ??= reason;
      if (child.pid === undefined) {
        return;
      }
      try {
        if (GROUP_KILL) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch (error) {
        child.kill("SIGKILL");
        stderr += `\nkill failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    };
    const onAbort = (): void => kill("aborted");
    const timer = setTimeout(() => kill(`timed out after ${options.timeoutMs} ms`), options.timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (error: CommandError | undefined, stdout: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error) {
        reject(error);
      } else {
        resolve(stdout);
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        kill(`output exceeded ${maxBuffer} bytes`);
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
    });
    child.on("error", (error) => {
      finish(new CommandError(`${bin} could not start: ${error.message}`, "", false), "");
    });
    child.on("close", (code, signal) => {
      const stdout = Buffer.concat(chunks).toString("utf8");
      const detail = stderr.trim() === "" ? "" : `: ${stderr.trim()}`;
      if (killReason !== undefined) {
        finish(new CommandError(`${bin} ${killReason}${detail}`, stdout, true), stdout);
      } else if (code !== 0) {
        finish(new CommandError(`${bin} exited with ${code ?? signal}${detail}`, stdout, false), stdout);
      } else {
        finish(undefined, stdout);
      }
    });
  });
}
