import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { updateYtDlp, type UpdaterDeps } from "../src/downloader/updater.js";
import { rootLogger } from "../src/utils/logger.js";
import { logLines, withTempDir } from "./helpers.js";

async function withPip(fn: (pip: string) => Promise<void>): Promise<void> {
  await withTempDir(async (dir) => {
    const pip = join(dir, "pip");
    await writeFile(pip, "");
    await fn(pip);
  });
}

function deps(pip: string, versions: string[], pipCalls: string[][], failPip = false): UpdaterDeps {
  return {
    pip,
    runPip: async (args) => {
      pipCalls.push([...args]);
      if (failPip) {
        throw new Error("no network");
      }
      return "";
    },
    runYtDlp: async () => versions.shift() ?? "",
  };
}

test("upgrades yt-dlp through pip and logs the new version", async () => {
  await withPip(async (pip) => {
    const calls: string[][] = [];
    await updateYtDlp(rootLogger, undefined, deps(pip, ["2026.08.19\n", "2026.12.01\n"], calls));
    assert.equal(calls[0]?.includes("yt-dlp[default]"), true);
    assert.equal(calls[0]?.includes("--upgrade"), true);
    assert.equal(logLines.some((line) => line.includes("yt-dlp updated 2026.08.19 -> 2026.12.01")), true);
  });
});

test("a failed update only warns and keeps the installed version", async () => {
  await withPip(async (pip) => {
    await updateYtDlp(rootLogger, undefined, deps(pip, ["2026.08.19"], [], true));
    assert.equal(logLines.some((line) => line.includes("Could not update yt-dlp") && line.includes("no network")), true);
  });
});

test("does nothing where yt-dlp is not installed in the managed environment", async () => {
  await withTempDir(async (dir) => {
    const calls: string[][] = [];
    await updateYtDlp(rootLogger, undefined, deps(join(dir, "missing-pip"), [], calls));
    assert.deepEqual(calls, []);
  });
});
