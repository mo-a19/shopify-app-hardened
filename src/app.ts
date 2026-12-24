import { fileURLToPath } from "node:url";
import express, { type CookieOptions, type NextFunction, type Request, type Response } from "express";
import type { Config } from "./config.ts";
import { isSignedBody, isSignedQuery, randomId, readSignedValue, signValue } from "./crypto.ts";
import { connectPage, messagePage, productsPage } from "./pages.ts";
import { NotConnected, Shopify, ShopifyError, shopName } from "./shopify.ts";
import type { Store } from "./store.ts";

const MINUTE = 60 * 1000;

export function createApp(config: Config, store: Store) {
  const shopify = new Shopify(config, store);
  const app = express();
  app.disable("x-powered-by");

  const secure = config.appUrl.startsWith("https:");
  const cookie: CookieOptions = { httpOnly: true, secure, sameSite: "lax", path: "/" };
  // With the __Host- name, a browser takes the cookie only from this exact address.
  const STATE = secure ? "__Host-state" : "state";
  const SESSION = secure ? "__Host-session" : "session";

  app.use((_req, res, next) => {
    res.set({
      "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    if (secure) res.set("Strict-Transport-Security", "max-age=31536000");
    next();
  });
  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));
  app.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  app.get("/health", (_req, res) => {
    store.sessionShop("");
    res.json({ status: "ok" });
  });

  app.get("/", async (req, res) => {
    const query = queryOf(req);
    const session = store.sessionShop(readCookie(req, SESSION) ?? "");
    const asked = shopName(query.get("shop"));
    // Shopify opens the app with the name of the store. Never show the products of another one.
    if (asked && asked !== session) {
      res.redirect(`/auth?shop=${asked}`);
      return;
    }
    if (!session) {
      res.send(connectPage());
      return;
    }
    const { products, next } = await shopify.products(session, query.get("after") ?? undefined);
    res.send(productsPage(session, products, next));
  });

  app.get("/auth", (req, res) => {
    const shop = shopName(queryOf(req).get("shop"));
    if (!shop) {
      res.status(400).send(connectPage("Type the name of your store, like my-store.myshopify.com."));
      return;
    }
    const state = randomId();
    const value = signValue(`${state}|${shop}|${Date.now() + 10 * MINUTE}`, config.encryptionKey);
    res.cookie(STATE, value, { ...cookie, maxAge: 10 * MINUTE });
    res.redirect(shopify.installUrl(shop, state));
  });

  app.get("/auth/callback", async (req, res) => {
    const query = queryOf(req);
    const [state, startedFor, expires] = (
      readSignedValue(readCookie(req, STATE) ?? "", config.encryptionKey) ?? ""
    ).split("|");
    res.clearCookie(STATE, cookie); // Good for one try.

    const shop = shopName(query.get("shop"));
    const code = query.get("code");
    const age = Math.abs(Date.now() - Number(query.get("timestamp")) * 1000);
    const valid =
      isSignedQuery(query, config.apiSecret) && age < 5 * MINUTE &&
      state && state === query.get("state") && Number(expires) > Date.now() && shop === startedFor;
    if (!valid || !shop || !code) {
      res.status(403).send(messagePage("This did not work", "The request could not be checked. Please connect your store again."));
      return;
    }
    await shopify.connect(shop, code);
    res.cookie(SESSION, store.startSession(shop), { ...cookie, maxAge: 24 * 60 * MINUTE });
    res.redirect("/");
  });

  app.post("/sign-out", (req, res) => {
    store.endSession(readCookie(req, SESSION) ?? "");
    res.clearCookie(SESSION, cookie);
    res.redirect(303, "/");
  });

  // The signature is made over the exact bytes, so the body must not be read as JSON first.
  app.post("/webhooks", express.raw({ type: () => true, limit: "1mb" }), (req, res) => {
    const body: unknown = req.body;
    if (!Buffer.isBuffer(body) || !isSignedBody(body, req.get("X-Shopify-Hmac-Sha256") ?? "", config.apiSecret)) {
      res.sendStatus(401);
      return;
    }
    const id = req.get("X-Shopify-Webhook-Id");
    const shop = shopName(req.get("X-Shopify-Shop-Domain"));
    // Only the body is signed. The store named in it must be the store named in the header.
    if (!id || !shop || shopIn(body) !== shop) {
      res.sendStatus(400);
      return;
    }
    const topic = req.get("X-Shopify-Topic");
    const happened = Date.parse(req.get("X-Shopify-Triggered-At") ?? "");
    const removes = topic === "app/uninstalled" || topic === "shop/redact";
    // customers/data_request and customers/redact need no work: this app keeps nothing about customers.
    store.receive(id, removes ? { shop, before: Number.isNaN(happened) ? Date.now() : happened } : undefined);
    res.sendStatus(200);
  });

  app.use((_req, res) => {
    res.status(404).send(messagePage("Not found", "There is no page at this address."));
  });

  // Express knows an error handler by its four parameters.
  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof NotConnected) {
      res.clearCookie(SESSION, cookie);
      res.status(401).send(connectPage("Please connect your store again."));
    } else if (error instanceof ShopifyError) {
      console.error("Shopify:", error.message);
      res.status(502).send(messagePage("Shopify did not answer", "Please try again in a moment."));
    } else {
      const status = (error as { status?: unknown }).status;
      const code = typeof status === "number" && status >= 400 && status < 500 ? status : 500;
      if (code === 500) console.error(error);
      res.status(code).send(messagePage("Something went wrong", "Please try again."));
    }
  });

  return app;
}

/** Read from the address itself, so that a name given twice is seen as twice. */
const queryOf = (req: Request) => new URL(req.originalUrl, "http://app").searchParams;

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) {
      try {
        return decodeURIComponent(part.slice(at + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function shopIn(body: Buffer): string | undefined {
  try {
    const data = JSON.parse(body.toString("utf8")) as Record<string, unknown> | null;
    return shopName(data?.["shop_domain"] ?? data?.["myshopify_domain"]);
  } catch {
    return undefined;
  }
}
