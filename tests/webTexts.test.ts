import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, parseConfig } from "../src/config/schema.js";

const pages = "../web/texts.js";
const { inSpanish } = (await import(pages)) as { inSpanish: (text: string) => string | undefined };

test("every mistake that can be made in the settings is explained in Spanish", () => {
  const url = "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M";
  const wrong: unknown[] = [
    { concurrency: 99 },
    { syncInterval: "soon" },
    { watchInterval: "1s" },
    { spotify: { watchInterval: "1s" } },
    { spotify: { clientId: "x" } },
    { defaults: { fileName: "{artists}" } },
    { defaults: { fileName: "{title} {foo}" } },
    { defaults: { mode: "x" } },
    { audio: { quality: "loud" } },
    { logLevel: "x" },
    { timezone: "Mars/Base" },
    { dryRun: "yes" },
    { musicDir: "" },
    { web: { port: 0 } },
    { web: { pot: 1 } },
    { random: { name: "" } },
    { playlists: [{ name: "A", url }, { name: "a", url }] },
    { playlists: [{ name: "A", url: "https://example.com" }] },
    { playlists: {} },
    { playlists: ["x"] },
    { playlists: [{ name: "A" }] },
    { audio: 1 },
    { musicDir: "C:/a\nb" },
    [],
  ];
  for (const config of wrong) {
    assert.throws(
      () => parseConfig(config),
      (error) => error instanceof ConfigError && inSpanish(error.message) !== undefined,
      JSON.stringify(config),
    );
  }
});

test("unknown reasons are left for the caller to show as they are", () => {
  assert.equal(inSpanish("something never seen"), undefined);
  assert.match(inSpanish('"concurrency" must be a whole number between 1 and 16') ?? "", /entre 1 y 16/);
});
