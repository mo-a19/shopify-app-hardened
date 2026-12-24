import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import express, { type Express } from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pretendShopify, sendWebhook } from "../demo/shopify.ts";
import { createApp } from "../src/app.ts";
import { readConfig, type Config } from "../src/config.ts";
import { open, seal, signQuery } from "../src/crypto.ts";
import { shopName } from "../src/shopify.ts";
import { Store } from "../src/store.ts";

const SHOP = "my-store.myshopify.com";
const secret = "test-secret";
const key = randomBytes(32);
const hour = 60 * 60 * 1000;

let appUrl = "";
let shopifyUrl = "";
let store: Store;
let pretend: ReturnType<typeof pretendShopify>;
let folder = "";
let servers: Server[] = [];

async function start(app: Express): Promise<string> {
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "stock-"));
  pretend = pretendShopify({ apiKey: "key", apiSecret: secret, appUrl: () => appUrl });
  shopifyUrl = await start(pretend.app);
  store = new Store(join(folder, "app.db"), key);
  const config: Config = { appUrl: "", apiKey: "key", apiSecret: secret, encryptionKey: key, database: "", demoShopify: shopifyUrl };
  // The app needs its own address, which is only known once it listens.
  const outer = express();
  appUrl = await start(outer);
  config.appUrl = appUrl;
  outer.use(createApp(config, store));
});

afterEach(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  servers = [];
  store.close();
  rmSync(folder, { recursive: true, force: true });
});

/** A small browser: keeps cookies and does not follow redirects. */
class Browser {
  readonly cookies = new Map<string, string>();

  async get(url: string, options: RequestInit = {}) {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await fetch(url.startsWith("/") ? appUrl + url : url, {
      ...options, redirect: "manual", headers: { cookie },
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      if (line.includes("1970")) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return { status: response.status, to: response.headers.get("location") ?? "", text: await response.text(), headers: response.headers };
  }

  /** Goes to the "Install app" button of the pretend Shopify and gives its address. */
  async approve(shop = SHOP): Promise<string> {
    const { to } = await this.get(`/auth?shop=${shop}`);
    const { text } = await this.get(to);
    return /href="([^"]+)"/.exec(text)?.[1]?.replaceAll("&amp;", "&") ?? "";
  }

  async install(shop = SHOP) {
    return this.get(await this.approve(shop));
  }
}

function changed(url: string, change: Record<string, string>, sign: boolean): string {
  const target = new URL(url);
  for (const [name, value] of Object.entries(change)) target.searchParams.set(name, value);
  if (sign) target.searchParams.set("hmac", signQuery(target.searchParams, secret));
  return target.href;
}

describe("the name of the store", () => {
  it("accepts only Shopify stores", () => {
    assert.equal(shopName("My-Store"), SHOP);
    assert.equal(shopName(` ${SHOP} `), SHOP);
    for (const bad of [
      "evil.example", `${SHOP}.evil.example`, `evil.example/${SHOP}`, `evil.example#.myshopify.com`,
      `user@${SHOP}`, `${SHOP}\n.evil`, "-a.myshopify.com", "a.b.myshopify.com", "", undefined, [SHOP],
    ]) {
      assert.equal(shopName(bad), undefined, String(bad));
    }
  });

  it("never sends a visitor to another site", async () => {
    const browser = new Browser();
    for (const shop of ["evil.example", `${SHOP}.evil.example`, ""]) {
      const reply = await browser.get(`/auth?shop=${encodeURIComponent(shop)}`);
      assert.deepEqual([reply.status, reply.to], [400, ""]);
    }
  });
});

describe("connecting a store", () => {
  it("shows the products, page by page", async () => {
    const browser = new Browser();
    assert.equal((await browser.install()).to, "/");
    const first = await browser.get("/");
    assert.match(first.text, /Candle, cedar.*?Low/s);
    assert.match(first.text, /Desk lamp.*?Sold out/s);
    assert.ok(!first.text.includes("<large>"));
    const next = /href="(\/\?after=[^"]+)"/.exec(first.text)?.[1] ?? "";
    assert.match((await browser.get(next)).text, /Notebook 26/);
  });

  it("refuses an answer without the cookie of the start", async () => {
    const url = await new Browser().approve();
    // The first version crashed here.
    assert.equal((await new Browser().get(url)).status, 403);
    assert.equal(store.tokens(SHOP), undefined);
  });

  it("refuses the same answer twice", async () => {
    const browser = new Browser();
    const url = await browser.approve();
    assert.equal((await browser.get(url)).status, 302);
    assert.equal((await browser.get(url)).status, 403);
  });

  it("refuses changed, old and doubled answers", async () => {
    const old = String(Math.floor(Date.now() / 1000) - 600);
    const tricks: ((url: string) => string)[] = [
      (url) => changed(url, { shop: "other.myshopify.com" }, false),
      (url) => changed(url, { shop: "other.myshopify.com" }, true),
      (url) => changed(url, { state: "guess" }, true),
      (url) => changed(url, { timestamp: old }, true),
      (url) => changed(url, { hmac: "" }, false),
      (url) => `${url}&shop=other.myshopify.com`,
    ];
    for (const trick of tricks) {
      const browser = new Browser();
      assert.equal((await browser.get(trick(await browser.approve()))).status, 403, trick.toString());
    }
    assert.equal(store.tokens(SHOP), undefined);
  });

  it("refuses when the store gave too few permissions", async () => {
    pretend.state.scope = "read_themes";
    assert.equal((await new Browser().install()).status, 502);
    assert.equal(store.tokens(SHOP), undefined);
  });

  it("keeps cookies away from scripts and other sites", async () => {
    const reply = await new Browser().install();
    const cookie = reply.headers.getSetCookie().find((line) => line.startsWith("session=")) ?? "";
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    const config: Config = { appUrl: "https://app.example", apiKey: "k", apiSecret: "s", encryptionKey: key, database: "" };
    const online = await start(createApp(config, store));
    const start302 = await fetch(`${online}/auth?shop=${SHOP}`, { redirect: "manual" });
    assert.equal(start302.headers.get("x-powered-by"), null);
    assert.match(start302.headers.getSetCookie()[0] ?? "", /^__Host-state=.*Secure/);
    assert.ok(start302.headers.get("location")?.startsWith(`https://${SHOP}/admin/oauth/authorize?`));
  });

  it("asks for the other store when Shopify opens the app for it", async () => {
    const browser = new Browser();
    await browser.install();
    assert.equal((await browser.get("/?shop=other.myshopify.com")).to, "/auth?shop=other.myshopify.com");
    assert.equal((await browser.get(`/?shop=${SHOP}`)).status, 200);
  });

  it("signs out", async () => {
    const browser = new Browser();
    await browser.install();
    const copy = new Map(browser.cookies);
    await browser.get("/sign-out", { method: "POST" });
    for (const [name, value] of copy) browser.cookies.set(name, value);
    assert.match((await browser.get("/")).text, /Connect store/);
  });
});

describe("tokens", () => {
  it("are locked in the database", async () => {
    await new Browser().install();
    const token = store.tokens(SHOP)?.accessToken ?? "";
    assert.match(token, /^shpat_/);
    for (const file of readdirSync(folder)) {
      assert.ok(!readFileSync(join(folder, file)).includes("shpat_"), file);
    }
    const sealed = seal(token, key, SHOP);
    assert.equal(open(sealed, key, SHOP), token);
    assert.throws(() => open(sealed, key, "other.myshopify.com"));
    assert.throws(() => open(sealed, randomBytes(32), SHOP));
  });

  it("are renewed once, also with many questions at the same time", async () => {
    pretend.state.expiresIn = 60;
    const browser = new Browser();
    await browser.install();
    pretend.state.expiresIn = 3600;
    const replies = await Promise.all(Array.from({ length: 8 }, () => browser.get("/")));
    assert.deepEqual(new Set(replies.map((reply) => reply.status)), new Set([200]));
    assert.equal(pretend.state.refreshes, 1);
  });

  it("survive a short problem at Shopify", async () => {
    pretend.state.expiresIn = 60;
    const browser = new Browser();
    await browser.install();
    pretend.state.failNext = 1;
    assert.equal((await browser.get("/")).status, 502);
    assert.equal((await browser.get("/")).status, 200);
  });

  it("are thrown away when Shopify no longer accepts them", async () => {
    const browser = new Browser();
    await browser.install();
    pretend.state.revoke(SHOP);
    assert.match((await browser.get("/")).text, /connect your store again/);
    assert.equal(store.tokens(SHOP), undefined);
  });

  it("do not come back when the store left during a renewal", () => {
    const tokens = { accessToken: "a", refreshToken: "r", accessExpires: 0 };
    store.install(SHOP, tokens);
    store.receive("w1", { shop: SHOP, before: Date.now() });
    assert.equal(store.renew(SHOP, 1, tokens), false);
    assert.equal(store.tokens(SHOP), undefined);
  });
});

describe("webhooks", () => {
  it("remove the store and its sessions", async () => {
    const browser = new Browser();
    await browser.install();
    assert.equal((await sendWebhook(appUrl, secret, "app/uninstalled", SHOP)).status, 200);
    assert.equal(store.tokens(SHOP), undefined);
    assert.match((await browser.get("/")).text, /Connect store/);
  });

  it("are refused with a wrong signature or another store in the header", async () => {
    await new Browser().install();
    const send = (use: string, headers = {}) => sendWebhook(appUrl, use, "app/uninstalled", SHOP, headers);
    assert.equal((await send("wrong")).status, 401);
    assert.equal((await send(secret, { "X-Shopify-Hmac-Sha256": "" })).status, 401);
    assert.equal((await send(secret, { "X-Shopify-Shop-Domain": "other.myshopify.com" })).status, 400);
    assert.ok(store.tokens(SHOP));
  });

  it("that come late or twice do not remove a store that connected again", async () => {
    await new Browser().install();
    const late = { "X-Shopify-Triggered-At": new Date(Date.now() - hour).toISOString() };
    assert.equal((await sendWebhook(appUrl, secret, "app/uninstalled", SHOP, late)).status, 200);
    assert.ok(store.tokens(SHOP));

    const same = { "X-Shopify-Webhook-Id": "same" };
    await sendWebhook(appUrl, secret, "app/uninstalled", SHOP, same);
    await new Browser().install();
    const again = { ...same, "X-Shopify-Triggered-At": new Date(Date.now() + 1000).toISOString() };
    assert.equal((await sendWebhook(appUrl, secret, "app/uninstalled", SHOP, again)).status, 200);
    assert.ok(store.tokens(SHOP));
  });

  it("about privacy are answered, and shop/redact removes everything", async () => {
    await new Browser().install();
    for (const topic of ["customers/data_request", "customers/redact"]) {
      assert.equal((await sendWebhook(appUrl, secret, topic, SHOP)).status, 200);
      assert.ok(store.tokens(SHOP));
    }
    await sendWebhook(appUrl, secret, "shop/redact", SHOP);
    assert.equal(store.tokens(SHOP), undefined);
  });
});

describe("the rest", () => {
  it("answers problems with a page and safe headers", async () => {
    const browser = new Browser();
    const missing = await browser.get("/nothing");
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.equal((await browser.get("/health")).text, '{"status":"ok"}');
    assert.equal((await browser.get("/style.css")).status, 200);
  });

  it("does not start with missing or unsafe settings", () => {
    const good = { APP_URL: "https://app.example/", SHOPIFY_API_KEY: "k", SHOPIFY_API_SECRET: "s", ENCRYPTION_KEY: "ab".repeat(32) };
    assert.equal(readConfig(good).appUrl, "https://app.example");
    for (const bad of [{ APP_URL: "http://app.example" }, { SHOPIFY_API_SECRET: " " }, { ENCRYPTION_KEY: "short" }]) {
      assert.throws(() => readConfig({ ...good, ...bad }));
    }
  });
});
