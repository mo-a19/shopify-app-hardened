import type { Config } from "./config.ts";
import type { Store, Tokens } from "./store.ts";

export const API_VERSION = "2026-10";
export const SCOPES = ["read_products"];
const PAGE = 25;
const RENEW_BEFORE = 5 * 60 * 1000;

/** The store must be connected again: it removed the app, or the tokens are too old. */
export class NotConnected extends Error {}
/** Shopify did not give a usable answer. */
export class ShopifyError extends Error {}

export interface Product {
  id: string;
  title: string;
  status: string;
  stock: number;
}

/**
 * The full name of a store, or undefined. Shopify's own rule, closed at both ends:
 * without that, "shop.myshopify.com.evil.example" would be sent the app's secret.
 */
export function shopName(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  const text = input.trim().toLowerCase();
  const name = text.includes(".") ? text : `${text}.myshopify.com`;
  return /^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/.test(name) ? name : undefined;
}

export class Shopify {
  readonly #config: Config;
  readonly #store: Store;
  readonly #renewing = new Map<string, Promise<string>>();

  constructor(config: Config, store: Store) {
    this.#config = config;
    this.#store = store;
  }

  installUrl(shop: string, state: string): string {
    const query = new URLSearchParams({
      client_id: this.#config.apiKey,
      scope: SCOPES.join(","),
      redirect_uri: `${this.#config.appUrl}/auth/callback`,
      state,
    });
    return `${this.#origin(shop)}/admin/oauth/authorize?${query.toString()}`;
  }

  /** Trades the one-time code for tokens. */
  async connect(shop: string, code: string) {
    this.#store.install(shop, await this.#askForTokens(shop, { code, expiring: "1" }));
  }

  async products(shop: string, after?: string): Promise<{ products: Product[]; next: string | undefined }> {
    const data = await this.#graphql(
      shop,
      `query Products($first: Int!, $after: String) {
        products(first: $first, after: $after, sortKey: TITLE) {
          nodes { id title status totalInventory }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { first: PAGE, after: after ?? null },
    );
    const { nodes, pageInfo } = (data as {
      products: {
        nodes: { id: string; title: string; status: string; totalInventory: number }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    }).products;
    return {
      products: nodes.map(({ totalInventory, ...product }) => ({ ...product, stock: totalInventory })),
      next: pageInfo.hasNextPage ? (pageInfo.endCursor ?? undefined) : undefined,
    };
  }

  async #graphql(shop: string, query: string, variables: object): Promise<unknown> {
    const response = await this.#post(shop, `/admin/api/${API_VERSION}/graphql.json`, JSON.stringify({ query, variables }), {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": await this.#accessToken(shop),
    });
    if (response.status === 401) {
      const tokens = this.#store.tokens(shop);
      if (tokens) this.#store.forget(shop, tokens.version);
      throw new NotConnected();
    }
    const body = (await json(response)) as { data?: unknown; errors?: unknown } | null;
    if (!response.ok || !body?.data || body.errors) throw new ShopifyError(`products: status ${response.status}`);
    return body.data;
  }

  /** The stored token, renewed when it is about to end. Questions at the same time share one renewal. */
  async #accessToken(shop: string): Promise<string> {
    const tokens = this.#store.tokens(shop);
    if (!tokens) throw new NotConnected();
    if (tokens.accessExpires - Date.now() > RENEW_BEFORE) return tokens.accessToken;
    let work = this.#renewing.get(shop);
    if (!work) {
      work = this.#renew(shop, tokens).finally(() => this.#renewing.delete(shop));
      this.#renewing.set(shop, work);
    }
    return work;
  }

  async #renew(shop: string, old: Tokens & { version: number }): Promise<string> {
    let fresh: Tokens;
    try {
      fresh = await this.#askForTokens(shop, { grant_type: "refresh_token", refresh_token: old.refreshToken });
    } catch (error) {
      // Only a clear "no" ends the connection. After any other problem the old token still works.
      if (error instanceof NotConnected) this.#store.forget(shop, old.version);
      throw error;
    }
    if (!this.#store.renew(shop, old.version, fresh)) throw new NotConnected();
    return fresh.accessToken;
  }

  async #askForTokens(shop: string, fields: Record<string, string>): Promise<Tokens> {
    const body = new URLSearchParams({
      client_id: this.#config.apiKey,
      client_secret: this.#config.apiSecret,
      ...fields,
    });
    const response = await this.#post(shop, "/admin/oauth/access_token", body, { Accept: "application/json" });
    const answer = (await json(response)) as Record<string, unknown> | null;
    if (response.status === 400 || response.status === 401) throw new NotConnected();
    const { access_token, refresh_token, expires_in, scope } = answer ?? {};
    if (
      !response.ok || typeof access_token !== "string" || typeof refresh_token !== "string" ||
      typeof expires_in !== "number" || typeof scope !== "string"
    ) {
      throw new ShopifyError(`tokens: status ${response.status}`);
    }
    const granted = scope.split(",");
    if (!SCOPES.every((name) => granted.includes(name) || granted.includes(name.replace("read_", "write_")))) {
      throw new ShopifyError("tokens: a permission is missing");
    }
    return { accessToken: access_token, refreshToken: refresh_token, accessExpires: Date.now() + expires_in * 1000 };
  }

  async #post(shop: string, path: string, body: string | URLSearchParams, headers: Record<string, string>) {
    try {
      return await fetch(this.#origin(shop) + path, {
        method: "POST",
        body,
        headers,
        redirect: "error", // The secret must not travel to another address.
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new ShopifyError("no connection", { cause: error });
    }
  }

  #origin(shop: string) {
    return this.#config.demoShopify ? `${this.#config.demoShopify}/${shop}` : `https://${shop}`;
  }
}

const json = (response: Response): Promise<unknown> => response.json().catch(() => null);
