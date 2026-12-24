import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { open, randomId, seal, sha256 } from "./crypto.ts";

export interface Tokens {
  accessToken: string;
  accessExpires: number;
  refreshToken: string;
}

const DAY = 24 * 60 * 60 * 1000;

/** Stores, sessions and seen webhooks, in one SQLite file. Tokens are locked before they are written. */
export class Store {
  readonly #db: DatabaseSync;
  readonly #key: Buffer;

  constructor(path: string, key: Buffer) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#key = key;
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS shops (
        shop TEXT PRIMARY KEY, access_token TEXT NOT NULL, access_expires INTEGER NOT NULL,
        refresh_token TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, installed_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sessions (
        id_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL,
        shop TEXT NOT NULL REFERENCES shops(shop) ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS webhooks (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL) STRICT;
    `);
  }

  close() {
    this.#db.close();
  }

  install(shop: string, tokens: Tokens, now = Date.now()) {
    this.#db
      .prepare(
        `INSERT INTO shops (shop, access_token, access_expires, refresh_token, installed_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (shop) DO UPDATE SET access_token = excluded.access_token, version = version + 1,
           access_expires = excluded.access_expires, refresh_token = excluded.refresh_token,
           installed_at = excluded.installed_at`,
      )
      .run(shop, this.#seal(tokens.accessToken, shop), tokens.accessExpires, this.#seal(tokens.refreshToken, shop), now);
  }

  tokens(shop: string): (Tokens & { version: number }) | undefined {
    const row = this.#db.prepare("SELECT * FROM shops WHERE shop = ?").get(shop);
    if (!row) return undefined;
    return {
      accessToken: open(String(row["access_token"]), this.#key, shop),
      refreshToken: open(String(row["refresh_token"]), this.#key, shop),
      accessExpires: Number(row["access_expires"]),
      version: Number(row["version"]),
    };
  }

  /** Saves renewed tokens, unless the store was removed or connected again in the meantime. */
  renew(shop: string, version: number, tokens: Tokens): boolean {
    const result = this.#db
      .prepare(
        `UPDATE shops SET access_token = ?, access_expires = ?, refresh_token = ?, version = version + 1
         WHERE shop = ? AND version = ?`,
      )
      .run(this.#seal(tokens.accessToken, shop), tokens.accessExpires, this.#seal(tokens.refreshToken, shop), shop, version);
    return result.changes === 1;
  }

  /** Forgets a store whose tokens stopped working, unless it has newer ones by now. */
  forget(shop: string, version: number) {
    this.#db.prepare("DELETE FROM shops WHERE shop = ? AND version = ?").run(shop, version);
  }

  /** Runs once for each webhook. Removes the store if it was installed before the event happened. */
  receive(id: string, removes: { shop: string; before: number } | undefined, now = Date.now()) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("DELETE FROM webhooks WHERE received_at < ?").run(now - 7 * DAY);
      const { changes } = this.#db.prepare("INSERT OR IGNORE INTO webhooks VALUES (?, ?)").run(id, now);
      if (changes === 1 && removes) {
        this.#db.prepare("DELETE FROM shops WHERE shop = ? AND installed_at <= ?").run(removes.shop, removes.before);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  startSession(shop: string, now = Date.now()): string {
    const id = randomId();
    this.#db.prepare("DELETE FROM sessions WHERE expires < ?").run(now);
    this.#db.prepare("INSERT INTO sessions (id_hash, expires, shop) VALUES (?, ?, ?)").run(sha256(id), now + DAY, shop);
    return id;
  }

  sessionShop(id: string, now = Date.now()): string | undefined {
    const row = this.#db.prepare("SELECT shop FROM sessions WHERE id_hash = ? AND expires >= ?").get(sha256(id), now);
    return row && String(row["shop"]);
  }

  endSession(id: string) {
    this.#db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(sha256(id));
  }

  #seal(text: string, shop: string) {
    return seal(text, this.#key, shop);
  }
}
