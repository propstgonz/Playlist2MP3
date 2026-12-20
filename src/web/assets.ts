import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, relative, sep } from "node:path";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

export const IMMUTABLE_PREFIX = "/_astro/";

interface Asset {
  readonly body: Buffer;
  readonly type: string;
  readonly etag: string;
}

export type Assets = ReadonlyMap<string, Asset>;

export async function loadAssets(dir: string): Promise<Assets> {
  const assets = new Map<string, Asset>();
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    const type = CONTENT_TYPES[extname(entry.name).toLowerCase()];
    if (!entry.isFile() || entry.name.startsWith(".") || type === undefined) {
      continue;
    }
    const file = join(entry.parentPath, entry.name);
    const body = await readFile(file);
    const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
    assets.set(`/${relative(dir, file).split(sep).join("/")}`, { body, type, etag });
  }
  return assets;
}

export function sendAsset(request: IncomingMessage, response: ServerResponse, path: string, asset: Asset): void {
  response.setHeader(
    "Cache-Control",
    path.startsWith(IMMUTABLE_PREFIX) ? "public, max-age=31536000, immutable" : "no-cache",
  );
  response.setHeader("ETag", asset.etag);
  if (request.headers["if-none-match"] === asset.etag) {
    response.writeHead(304);
    response.end();
    return;
  }
  response.writeHead(200, { "Content-Type": asset.type, "Content-Length": asset.body.length });
  response.end(asset.body);
}
