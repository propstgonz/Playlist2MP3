import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CommandError, runCommand } from "../src/utils/process.js";
import { withTempDir } from "./helpers.js";

const node = process.execPath;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}

test("returns stdout of a successful command", async () => {
  assert.equal(await runCommand(node, ["-e", "process.stdout.write('ok')"], { timeoutMs: 10_000 }), "ok");
});

test("a failing command rejects with its exit code, stderr and stdout", async () => {
  const error = await runCommand(node, ["-e", "process.stdout.write('{}');console.error('boom');process.exit(3)"], { timeoutMs: 10_000 }).catch((e: unknown) => e);
  assert.ok(error instanceof CommandError);
  assert.match(error.message, /exited with 3: boom/);
  assert.equal(error.stdout, "{}");
  assert.equal(error.killed, false);
});

test("a command over its time limit is killed", async () => {
  const error = await runCommand(node, ["-e", "setTimeout(() => {}, 60000)"], { timeoutMs: 200 }).catch((e: unknown) => e);
  assert.ok(error instanceof CommandError);
  assert.equal(error.killed, true);
  assert.match(error.message, /timed out/);
});

test("aborting kills the whole process group, children included", { skip: process.platform === "win32" }, async () => {
  await withTempDir(async (dir) => {
    const pidFile = join(dir, "pid");
    const script = `const c=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],{stdio:"ignore"});require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setTimeout(()=>{},60000)`;
    const controller = new AbortController();
    const running = runCommand(node, ["-e", script], { timeoutMs: 30_000, signal: controller.signal }).catch((e: unknown) => e);
    let grandchild = 0;
    for (let i = 0; i < 100 && grandchild === 0; i += 1) {
      grandchild = Number(await readFile(pidFile, "utf8").catch(() => "0"));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.notEqual(grandchild, 0);
    controller.abort();
    assert.ok((await running) instanceof CommandError);
    for (let i = 0; i < 40 && alive(grandchild); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(alive(grandchild), false);
  });
});
