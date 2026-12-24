import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const randomId = () => randomBytes(32).toString("base64url");
export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Compares without telling, through the time it takes, how much was right. */
export function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Locks a text. `owner` must be the same to open it, so a token cannot be moved to another store. */
export function seal(text: string, key: Buffer, owner: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(owner));
  const locked = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), locked]).toString("base64");
}

export function open(sealed: string, key: Buffer, owner: string): string {
  const bytes = Buffer.from(sealed, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), { authTagLength: 16 })
    .setAAD(Buffer.from(owner))
    .setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
}

const hmac = (secret: string | Buffer, data: string | Buffer) => createHmac("sha256", secret).update(data).digest();

/** Signs the address parameters the way Shopify does: sorted, without `hmac`. */
export function signQuery(query: URLSearchParams, secret: string): string {
  const rest = new URLSearchParams(query);
  rest.delete("hmac");
  rest.sort();
  return hmac(secret, rest.toString()).toString("hex");
}

export function isSignedQuery(query: URLSearchParams, secret: string): boolean {
  const names = [...query.keys()];
  if (new Set(names).size !== names.length) return false; // Which of two values was signed?
  const given = Buffer.from(query.get("hmac") ?? "", "hex");
  return sameBytes(given, Buffer.from(signQuery(query, secret), "hex"));
}

export const signBody = (body: Buffer, secret: string) => hmac(secret, body).toString("base64");

export function isSignedBody(body: Buffer, given: string, secret: string): boolean {
  return sameBytes(Buffer.from(given, "base64"), hmac(secret, body));
}

/** A text that the browser may keep but not change. */
export const signValue = (value: string, key: Buffer) =>
  `${value}.${hmac(key, `cookie:${value}`).toString("base64url")}`;

export function readSignedValue(signed: string, key: Buffer): string | undefined {
  const value = signed.slice(0, signed.lastIndexOf("."));
  return sameBytes(Buffer.from(signed), Buffer.from(signValue(value, key))) ? value : undefined;
}
