/** Starts the app with a pretend Shopify. Nothing is saved, and nothing leaves this computer. */
import { randomBytes } from "node:crypto";
import { createApp } from "../src/app.ts";
import { Store } from "../src/store.ts";
import { pretendShopify } from "./shopify.ts";

const appUrl = "http://localhost:3000";
const demoShopify = "http://localhost:9200";
const keys = { apiKey: "demo", apiSecret: randomBytes(16).toString("hex") };
const encryptionKey = randomBytes(32);

const pretend = pretendShopify({ ...keys, appUrl: () => appUrl });
pretend.app.listen(9200, "localhost");
createApp({ ...keys, appUrl, encryptionKey, database: ":memory:", demoShopify }, new Store(":memory:", encryptionKey))
  .listen(3000, "localhost", () => {
    console.log(`Open ${appUrl} and type any store name, for example: my-store`);
    console.log(`To remove the app from that store: ${demoShopify}/my-store.myshopify.com/uninstall`);
  });
