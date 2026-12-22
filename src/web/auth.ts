import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Logger } from "../utils/logger.js";
import type { PasswordStore } from "./deps.js";
import { HttpError, readCookie } from "./http.js";
import { AttemptLimiter, type AttemptLimit } from "./limiter.js";
import { hashPassword, verifyPassword } from "./password.js";

const SESSION_COOKIE = "playlist2mp3_session";
const DEVICE_COOKIE = "playlist2mp3_device";
const SESSION_SEC = 30 * 86_400;
const DEVICE_SEC = 365 * 86_400;
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 256;
const SINGLE_LIMIT = { burst: 5, intervalMs: 30_000 };
const GLOBAL_LIMIT: AttemptLimit = { key: "global", burst: 20, intervalMs: 6_000 };

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function sameText(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

function cookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Strict`;
}

function deviceProof(id: string, passwordHash: string): string {
  return createHmac("sha256", passwordHash).update(id).digest("base64url");
}

function knownDevice(request: IncomingMessage, passwordHash: string): string | undefined {
  const [id, proof] = readCookie(request, DEVICE_COOKIE)?.split(".") ?? [];
  if (id === undefined || proof === undefined || !sameText(proof, deviceProof(id, passwordHash))) {
    return undefined;
  }
  return id;
}

export class WebAuth {
  private readonly sessions = new Map<string, number>();
  private readonly limiter = new AttemptLimiter();
  private setupCode: string | undefined;

  constructor(
    private readonly passwords: PasswordStore,
    private readonly log: Logger,
    private readonly onSessionsEnded: () => void,
  ) {}

  async start(): Promise<void> {
    if (!(await this.hasPassword())) {
      this.issueCode();
    }
  }

  async hasPassword(): Promise<boolean> {
    return (await this.passwords.read())?.passwordHash !== undefined;
  }

  isActive(session: string): boolean {
    return (this.sessions.get(session) ?? 0) > Date.now();
  }

  sessionOf(request: IncomingMessage): string | undefined {
    const token = readCookie(request, SESSION_COOKIE);
    if (token === undefined) {
      return undefined;
    }
    const session = digest(token).toString("base64url");
    return this.isActive(session) ? session : undefined;
  }

  async setup(request: IncomingMessage, code: string, password: string): Promise<string[]> {
    const length = [...password].length;
    if (length < PASSWORD_MIN || length > PASSWORD_MAX) {
      throw new HttpError(400, "bad-request", `The password needs between ${PASSWORD_MIN} and ${PASSWORD_MAX} characters`);
    }
    const session = this.sessionOf(request);
    if (session === undefined) {
      await this.redeemCode(request, code);
    }
    let passwordHash: string;
    try {
      passwordHash = await hashPassword(password);
      if (session !== undefined && !this.isActive(session)) {
        throw new HttpError(401, "sign-in", "Sign in again to change the password");
      }
      await this.passwords.update({ passwordHash });
    } catch (error) {
      if (session === undefined) {
        this.issueCode();
      }
      throw error;
    }
    this.sessions.clear();
    this.onSessionsEnded();
    this.log.info("The web password was changed");
    return this.openSession(request, passwordHash);
  }

  async login(request: IncomingMessage, password: string): Promise<string[]> {
    const passwordHash = (await this.passwords.read())?.passwordHash;
    if (passwordHash === undefined) {
      if (this.setupCode === undefined) {
        this.issueCode();
      }
      throw new HttpError(401, "sign-in", "There is no password yet. Create it with the code shown in the logs.");
    }
    const device = knownDevice(request, passwordHash);
    const limits = device === undefined ? this.sharedLimits(request) : [{ key: `device ${device}`, ...SINGLE_LIMIT }];
    this.limiter.take(limits);
    if (!(await verifyPassword(password, passwordHash))) {
      this.log.warn("A sign-in to the web was rejected: wrong password");
      throw new HttpError(401, "wrong-password", "The password is not correct");
    }
    this.limiter.refund(limits);
    if ((await this.passwords.read())?.passwordHash !== passwordHash) {
      throw new HttpError(401, "sign-in", "The password has just changed. Sign in again.");
    }
    return this.openSession(request, passwordHash);
  }

  logout(session: string | undefined): string[] {
    if (session !== undefined) {
      this.sessions.delete(session);
      this.onSessionsEnded();
    }
    return [cookie(SESSION_COOKIE, "", 0)];
  }

  private sharedLimits(request: IncomingMessage): AttemptLimit[] {
    return [{ key: `address ${request.socket.remoteAddress ?? ""}`, ...SINGLE_LIMIT }, GLOBAL_LIMIT];
  }

  private async redeemCode(request: IncomingMessage, code: string): Promise<void> {
    if (this.setupCode === undefined) {
      if (await this.hasPassword()) {
        throw new HttpError(401, "sign-in", "Sign in to change the password");
      }
      this.issueCode();
      throw new HttpError(401, "sign-in", "There is no password yet. Create it with the new code shown in the logs.");
    }
    const limits = this.sharedLimits(request);
    this.limiter.take(limits);
    if (!sameText(code.toUpperCase().replace(/[\s-]/g, ""), this.setupCode)) {
      this.log.warn("A web password could not be created: wrong code");
      throw new HttpError(401, "wrong-password", "The code is not correct");
    }
    this.limiter.refund(limits);
    this.setupCode = undefined;
  }

  private issueCode(): void {
    const code = Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
    this.setupCode = code;
    this.log.error(`The web has no password yet. Create it with this one-time code: ${code.slice(0, 4)}-${code.slice(4)}`);
  }

  private openSession(request: IncomingMessage, passwordHash: string): string[] {
    const now = Date.now();
    for (const [session, expiresAt] of this.sessions) {
      if (expiresAt <= now) {
        this.sessions.delete(session);
      }
    }
    const token = randomBytes(32).toString("base64url");
    this.sessions.set(digest(token).toString("base64url"), now + SESSION_SEC * 1000);
    const device = knownDevice(request, passwordHash) ?? randomBytes(16).toString("base64url");
    return [
      cookie(SESSION_COOKIE, token, SESSION_SEC),
      cookie(DEVICE_COOKIE, `${device}.${deviceProof(device, passwordHash)}`, DEVICE_SEC),
    ];
  }
}
