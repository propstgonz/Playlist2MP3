import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileInDir, playlistDir, renderFileName, sanitizeSegment, withIdSuffix } from "../src/filesystem/paths.js";
import { commitFile, fileExists, renameNoOverwrite, writeIfChanged } from "../src/filesystem/files.js";
import { loadManifest, manifestPath, serializeManifest } from "../src/filesystem/manifest.js";
import { makeTrack, withTempDir } from "./helpers.js";

test("keeps accents, casing and spaces", () => {
  assert.equal(sanitizeSegment("Café del Mar"), "Café del Mar");
});

test("neutralises path traversal, separators, control characters and reserved names", () => {
  assert.equal(sanitizeSegment("../../etc/passwd").includes(".."), false);
  assert.equal(sanitizeSegment("a/b\\c").includes("/"), false);
  assert.equal(sanitizeSegment("a\u0001b"), "a_b");
  assert.equal(sanitizeSegment("CON"), "_CON");
  assert.equal(sanitizeSegment("   "), "untitled");
});

test("playlist folders always stay inside the music directory", () => {
  const root = join(tmpdir(), "music-root");
  assert.equal(playlistDir(root, "../../outside").startsWith(resolve(root)), true);
  assert.throws(() => fileInDir(playlistDir(root, "Rock"), "../escape.mp3"));
  assert.throws(() => fileInDir(playlistDir(root, "Rock"), ".."));
});

test("renders file names from the template", () => {
  const track = makeTrack("abcdefgh123", "One More Time", { artists: ["Daft Punk", "Romanthony"], album: "Discovery", releaseYear: 2001 });
  assert.equal(renderFileName("{artists} - {title}", track), "Daft Punk, Romanthony - One More Time.mp3");
  assert.equal(renderFileName("{artist} - {title} ({year})", track), "Daft Punk - One More Time (2001).mp3");
  assert.equal(renderFileName("{artist} - {album} - {title}", { ...track, album: undefined }), "Daft Punk - One More Time.mp3");
  assert.equal(renderFileName("{artists} - {title}", { ...track, title: "AC/DC: Live?" }), "Daft Punk, Romanthony - AC_DC_ Live_.mp3");
  assert.equal(withIdSuffix("A - B.mp3", "abcdefgh123"), "A - B (abcdefgh).mp3");
});

test("commitFile never overwrites and renameNoOverwrite refuses existing targets", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "final.mp3"), "keep");
    await writeFile(join(dir, "temp.mp3"), "new");
    assert.equal(await commitFile(join(dir, "temp.mp3"), join(dir, "final.mp3")), false);
    assert.equal(await readFile(join(dir, "final.mp3"), "utf8"), "keep");
    assert.equal(await fileExists(join(dir, "temp.mp3")), false);

    await writeFile(join(dir, "other.mp3"), "other");
    assert.equal(await renameNoOverwrite(join(dir, "other.mp3"), join(dir, "final.mp3")), false);
    assert.equal(await renameNoOverwrite(join(dir, "other.mp3"), join(dir, "Other.mp3")), true);
    assert.deepEqual((await readdir(dir)).sort(), ["Other.mp3", "final.mp3"]);
  });
});

test("writeIfChanged skips identical content", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "list.m3u");
    assert.equal(await writeIfChanged(path, "a"), true);
    assert.equal(await writeIfChanged(path, "a"), false);
    assert.equal(await writeIfChanged(path, "b"), true);
  });
});

test("the folder index round-trips and a corrupt one is set aside", async () => {
  await withTempDir(async (dir) => {
    assert.equal((await loadManifest(dir, true)).status, "missing");
    await writeFile(manifestPath(dir), serializeManifest(new Map([["t1", "A - B.mp3"], ["bad", "../x.mp3"]])));
    const loaded = await loadManifest(dir, true);
    assert.equal(loaded.status, "loaded");
    assert.deepEqual([...loaded.tracks], [["t1", "A - B.mp3"]]);

    await writeFile(manifestPath(dir), "{ broken");
    assert.equal((await loadManifest(dir, false)).status, "corrupt");
    assert.equal(await fileExists(manifestPath(dir)), true);
    assert.equal((await loadManifest(dir, true)).status, "corrupt");
    const files = await readdir(dir);
    assert.equal(files.some((f) => f.startsWith(".playlist2mp3.corrupt-")), true);
    assert.equal(files.includes(".playlist2mp3.json"), false);
  });
});

test("an empty directory has no index and no files", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "sub"));
    assert.equal((await loadManifest(join(dir, "sub"), true)).tracks.size, 0);
  });
});

test("long names are cut to 200 UTF-8 bytes without splitting characters or leaving a trailing dot", () => {
  for (const raw of ["é".repeat(150), "😀".repeat(120), `${"a".repeat(199)}. b`]) {
    const cut = sanitizeSegment(raw);
    assert.equal(Buffer.byteLength(cut) <= 200, true);
    assert.equal(Buffer.from(cut).toString(), cut);
    assert.equal(cut.endsWith("."), false);
  }
});

test("Windows reserved device names are neutralised even when followed by an extension", () => {
  assert.equal(sanitizeSegment("nul.txt"), "_nul.txt");
  assert.equal(renderFileName("{title}", makeTrack("t1", "Aux. Cord")), "_Aux. Cord.mp3");
});

test("a case-only rename never overwrites a distinct file on a case-sensitive disk", async (t) => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "song.mp3"), "indexed");
    if (await fileExists(join(dir, "SONG.mp3"))) {
      t.skip("case-insensitive filesystem");
      return;
    }
    await writeFile(join(dir, "Song.mp3"), "mine");
    assert.equal(await renameNoOverwrite(join(dir, "song.mp3"), join(dir, "Song.mp3")), false);
    assert.equal(await readFile(join(dir, "Song.mp3"), "utf8"), "mine");
    assert.equal(await readFile(join(dir, "song.mp3"), "utf8"), "indexed");
  });
});

test("a file name never starts with a dot, which would hide it", () => {
  assert.equal(renderFileName("{artists} - {title}", makeTrack("d", "Hold On Loosely", { artists: [".38 Special"] })), "_38 Special - Hold On Loosely.mp3");
});
