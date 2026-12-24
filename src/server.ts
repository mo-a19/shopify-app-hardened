import { createApp } from "./app.ts";
import { readConfig } from "./config.ts";
import { Store } from "./store.ts";

const config = readConfig(process.env);
const store = new Store(config.database, config.encryptionKey);
const port = Number(process.env["PORT"] ?? 3000);
const server = createApp(config, store).listen(port, () => {
  console.log(`Listening on port ${port} for ${config.appUrl}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(() => {
      store.close();
    });
  });
}
