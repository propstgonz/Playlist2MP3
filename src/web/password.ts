import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { Semaphore } from "../utils/concurrency.js";

const COST = { N: 32_768, r: 8, p: 3 };
const MAX_MEMORY_BYTES = 128 * 1024 * 1024;
const KEY_BYTES = 32;
const STORED_PATTERN = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([\w-]+)\$([\w-]+)$/;
const slots = new Semaphore(2);

async function derive(password: string, salt: Buffer, length: number, cost: ScryptOptions): Promise<Buffer> {
  const release = await slots.acquire();
  try {
    return await new Promise((resolve, reject) => {
      scrypt(password.normalize("NFKC"), salt, length, { ...cost, maxmem: MAX_MEMORY_BYTES }, (error, key) =>
        error === null ? resolve(key) : reject(error),
      );
    });
  } finally {
    release();
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, KEY_BYTES, COST);
  return ["scrypt", COST.N, COST.r, COST.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [, N, r, p, salt, key] = STORED_PATTERN.exec(stored) ?? [];
  if (salt === undefined || key === undefined) {
    throw new Error("The stored password is damaged. Delete config/secrets.json and restart to create a new one.");
  }
  const expected = Buffer.from(key, "base64url");
  const actual = await derive(password, Buffer.from(salt, "base64url"), expected.length, {
    N: Number(N),
    r: Number(r),
    p: Number(p),
  });
  return timingSafeEqual(actual, expected);
}
