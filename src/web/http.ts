import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import type { ApiError, ApiErrorCode, JsonObject } from "./api.js";

const BODY_LIMIT_BYTES = 256 * 1024;
const JSON_CONTENT_TYPE = /^application\/json\s*(?:;|$)/i;
const IMAGE_HOSTS = [
  "https://i.scdn.co",
  "https://mosaic.scdn.co",
  "https://image-cdn-ak.spotifycdn.com",
  "https://image-cdn-fa.spotifycdn.com",
];
const PRIVATE_NAME = /^[^.]+$|\.(?:local|lan|home|internal|localdomain|home\.arpa)$/;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": [
    "default-src 'self'",
    `img-src 'self' data: ${IMAGE_HOSTS.join(" ")}`,
    "object-src 'none'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details: Pick<ApiError, "path" | "removals" | "retryAfterSec"> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function setSecurityHeaders(response: ServerResponse): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    response.setHeader(name, value);
  }
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

export function sendEmpty(response: ServerResponse, status: number): void {
  response.writeHead(status);
  response.end();
}

export function sendRedirect(response: ServerResponse, location: string, status = 302): void {
  response.writeHead(status, { Location: location });
  response.end();
}

export function sendError(response: ServerResponse, error: HttpError): void {
  if (error.details.retryAfterSec !== undefined) {
    response.setHeader("Retry-After", String(error.details.retryAfterSec));
  }
  const body: ApiError = { error: error.code, message: error.message, ...error.details };
  sendJson(response, error.status, body);
}

export function isLocalHost(host: string, port: number): boolean {
  const allowed = ["127.0.0.1", "localhost"].flatMap((name) =>
    port === 80 ? [name, `${name}:80`] : [`${name}:${port}`],
  );
  return allowed.includes(host);
}

export function isPrivateNetworkHost(host: string): boolean {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::\d{1,5})?$/.exec(host);
  const name = match?.[1]?.replace(/^\[|\]$/g, "");
  return name !== undefined && (isIP(name) !== 0 || PRIVATE_NAME.test(name));
}

export function assertSameOrigin(request: IncomingMessage, host: string): void {
  const { origin } = request.headers;
  const site = request.headers["sec-fetch-site"];
  const writes = request.method !== "GET" && request.method !== "HEAD";
  const foreign = origin !== undefined && origin.toLowerCase() !== `http://${host}`;
  if (foreign || (writes && origin === undefined) || (site !== undefined && site !== "same-origin" && site !== "none")) {
    throw new HttpError(403, "bad-request", "This request does not come from the Playlist2MP3 page");
  }
}

export function assertJsonContent(request: IncomingMessage): void {
  const length = request.headers["content-length"];
  const hasBody = request.headers["transfer-encoding"] !== undefined || (length !== undefined && Number(length) !== 0);
  if (hasBody && !JSON_CONTENT_TYPE.test(request.headers["content-type"] ?? "")) {
    throw new HttpError(415, "bad-request", "The content must be application/json");
  }
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const tooLarge = (): void => {
      chunks.length = 0;
      reject(new HttpError(413, "bad-request", "The request is too large"));
      request.resume();
    };
    request.on("error", () => reject(new HttpError(400, "bad-request", "The request was interrupted")));
    if (Number(request.headers["content-length"] ?? 0) > BODY_LIMIT_BYTES) {
      tooLarge();
      return;
    }
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        tooLarge();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readJsonObject(request: IncomingMessage): Promise<JsonObject> {
  const text = await readBody(request);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new HttpError(400, "bad-request", error instanceof SyntaxError ? "The request is not valid JSON" : "Bad request");
  }
  if (!isJsonObject(value)) {
    throw new HttpError(400, "bad-request", "The request must be a JSON object");
  }
  return value;
}

export function requiredText(body: JsonObject, key: string): string {
  const value = body[key];
  if (typeof value !== "string") {
    throw new HttpError(400, "bad-request", `"${key}" must be text`);
  }
  return value;
}

export function readCookie(request: IncomingMessage, name: string): string | undefined {
  const prefix = `${name}=`;
  return request.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);
}
