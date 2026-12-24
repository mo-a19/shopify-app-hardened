/**
 * A pretend Shopify for the demo and the tests. It follows the documented rules for
 * sign-in, tokens that end, and webhooks, but it is not Shopify.
 */
import express from "express";
import { randomId, signBody, signQuery } from "../src/crypto.ts";
import { API_VERSION, shopName } from "../src/shopify.ts";

export interface PretendOptions {
  apiKey: string;
  apiSecret: string;
  appUrl: () => string;
}

export function pretendShopify({ apiKey, apiSecret, appUrl }: PretendOptions) {
  const codes = new Map<string, string>();
  const access = new Map<string, { shop: string; expires: number }>();
  const refresh = new Map<string, string>();
  const state = {
    expiresIn: 3600,
    scope: "read_products",
    failNext: 0,
    refreshes: 0,
    products: [
      ["Blue mug", 42], ["Candle, cedar", 3], ["Desk lamp", 0], ["Linen towel <large>", 18],
      ...Array.from({ length: 26 }, (_, i) => [`Notebook ${String(i + 1).padStart(2, "0")}`, i * 2] as const),
    ] as (readonly [string, number])[],
    revoke(shop: string) {
      for (const [token, value] of access) if (value.shop === shop) access.delete(token);
      for (const [token, value] of refresh) if (value === shop) refresh.delete(token);
    },
  };

  const app = express();
  app.use(express.urlencoded({ extended: false }), express.json());

  app.get("/:shop/admin/oauth/authorize", (req, res) => {
    const query = new URL(req.originalUrl, "http://shopify").searchParams;
    if (query.get("client_id") !== apiKey || query.get("redirect_uri") !== `${appUrl()}/auth/callback`) {
      res.status(400).send("Unknown app or address");
      return;
    }
    const code = randomId();
    codes.set(code, req.params.shop);
    const back = new URLSearchParams({
      code,
      shop: req.params.shop,
      state: query.get("state") ?? "",
      timestamp: String(Math.floor(Date.now() / 1000)),
    });
    back.set("hmac", signQuery(back, apiSecret));
    const target = `${appUrl()}/auth/callback?${back.toString()}`.replaceAll("&", "&amp;");
    res.send(`<!doctype html><title>Pretend Shopify</title><h1>Pretend Shopify</h1>
      <p>Stock watch wants to see your products.</p><a href="${target}">Install app</a>`);
  });

  app.post("/:shop/admin/oauth/access_token", (req, res) => {
    const { shop } = req.params;
    const body = req.body as Record<string, string>;
    if (state.failNext > 0) {
      state.failNext--;
      res.sendStatus(503);
      return;
    }
    const token = body["refresh_token"] ?? "";
    const code = body["code"] ?? "";
    const renewing = body["grant_type"] === "refresh_token";
    const known = renewing ? refresh.get(token) === shop : codes.get(code) === shop && body["expiring"] === "1";
    if (body["client_id"] !== apiKey || body["client_secret"] !== apiSecret || !known) {
      res.status(renewing ? 401 : 400).json({ error: "invalid_grant" });
      return;
    }
    codes.delete(code);
    refresh.delete(token);
    if (renewing) state.refreshes++;
    const fresh = { access_token: `shpat_${randomId()}`, refresh_token: `shprt_${randomId()}` };
    access.set(fresh.access_token, { shop, expires: Date.now() + state.expiresIn * 1000 });
    refresh.set(fresh.refresh_token, shop);
    res.json({ ...fresh, scope: state.scope, expires_in: state.expiresIn, refresh_token_expires_in: 7776000 });
  });

  app.post(`/:shop/admin/api/${API_VERSION}/graphql.json`, (req, res) => {
    const token = access.get(req.get("X-Shopify-Access-Token") ?? "");
    if (token?.shop !== req.params.shop || token.expires < Date.now()) {
      res.status(401).json({ errors: "Invalid API key or access token" });
      return;
    }
    const { first, after } = (req.body as { variables: { first: number; after: string | null } }).variables;
    const start = Number(after ?? 0);
    const nodes = state.products.slice(start, start + first).map(([title, stock], i) => ({
      id: `gid://shopify/Product/${start + i + 1}`, title, status: "ACTIVE", totalInventory: stock,
    }));
    const end = start + nodes.length;
    const pageInfo = { hasNextPage: end < state.products.length, endCursor: String(end) };
    res.json({ data: { products: { nodes, pageInfo } } });
  });

  app.get("/:shop/uninstall", async (req, res) => {
    const shop = shopName(req.params.shop);
    if (!shop) {
      res.sendStatus(404);
      return;
    }
    state.revoke(shop);
    const reply = await sendWebhook(appUrl(), apiSecret, "app/uninstalled", shop);
    res.send(`<title>Pretend Shopify</title><p>App removed. The app answered ${reply.status}.</p><a href="${appUrl()}">Back to the app</a>`);
  });

  return { app, state };
}

export function sendWebhook(
  appUrl: string, secret: string, topic: string, shop: string, headers: Record<string, string> = {},
): Promise<Response> {
  const body = Buffer.from(JSON.stringify(topic === "app/uninstalled" ? { myshopify_domain: shop } : { shop_domain: shop }));
  return fetch(`${appUrl}/webhooks`, {
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Topic": topic,
      "X-Shopify-Shop-Domain": shop,
      "X-Shopify-Webhook-Id": randomId(),
      "X-Shopify-Triggered-At": new Date().toISOString(),
      "X-Shopify-Hmac-Sha256": signBody(body, secret),
      ...headers,
    },
  });
}
