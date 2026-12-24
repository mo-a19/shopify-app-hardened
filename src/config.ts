export interface Config {
  appUrl: string;
  apiKey: string;
  apiSecret: string;
  encryptionKey: Buffer;
  database: string;
  /** Only for the demo and the tests: a pretend Shopify on this computer. */
  demoShopify?: string;
}

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const need = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is missing. Put it in .env.local.`);
    return value;
  };
  const url = new URL(need("APP_URL"));
  if (url.protocol !== "https:") throw new Error("APP_URL must start with https://");
  const key = need("ENCRYPTION_KEY");
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error("ENCRYPTION_KEY must be 64 characters, 0-9 and a-f.");
  return {
    appUrl: url.origin,
    apiKey: need("SHOPIFY_API_KEY"),
    apiSecret: need("SHOPIFY_API_SECRET"),
    encryptionKey: Buffer.from(key, "hex"),
    database: env["DATABASE"]?.trim() || "data/app.db",
  };
}
