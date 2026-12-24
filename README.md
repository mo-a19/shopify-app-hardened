# Stock watch: a Shopify app

Connect a Shopify store and see which products run low or are sold out. The main part is the safe install: sign-in with Shopify, locked access tokens that renew themselves, and checked webhooks.

**Stack:** Node.js, TypeScript, Express 5, Shopify GraphQL Admin API (2026-10), SQLite. Express is the only package it needs to run.

## Try it in one minute

You need Node.js 22.18 or newer. You do not need a Shopify account: the demo has a small pretend Shopify.

```bash
npm install
npm run demo
```

Open http://localhost:3000 and type any store name.

## What was fixed

This started as an open-source example from 2020. Reading the code showed these problems. It was then rewritten in TypeScript. Each fix has a test, unless it says otherwise.

| Problem | Now |
| --- | --- |
| The store name was never checked, so visitors could be sent to any site | Only real `*.myshopify.com` names |
| Opening the callback address without a cookie caused an error | A clear page that asks to connect again |
| The "state" value, which stops forged sign-ins, was made from the time, and scripts could read it | Random, signed, hidden from scripts, works once and for ten minutes |
| The access token was used once and then lost, so the app could do nothing later | Kept in SQLite, locked with AES-256-GCM |
| Tokens that never end. Shopify requires tokens that expire for apps made since December 2026 | One-hour tokens that renew themselves, once at a time |
| No webhooks: the app never knew that a store had removed it | Removal and the three privacy webhooks are handled, with signature check. Late and double ones do no harm |
| Granted permissions were not checked | The install stops if one is missing |
| An error without details from Shopify crashed the error handler | One place for errors, with a plain page |
| It used the API version of January 2020 and packages that are no longer maintained | API version 2026-10 and Node's own `fetch` (not tested against the real API) |
| The app address was written in the code | In the settings, and the app does not start without them |
| There were no tests | 21 tests against a pretend Shopify |

## Use it with a real store

1. Make an app in the Shopify Dev Dashboard. Fill in `shopify.app.toml` with its client ID and your address, and send it with `shopify app deploy`.
2. Copy `.env.example` to `.env.local` and fill it in. `APP_URL` must be a public https address that reaches this app.
3. Run `npm run dev`. On a server, set the same values there and run `npm start`.

Keep the `data` folder: it holds the connected stores.

## Checks

```bash
npm run typecheck && npm run lint && npm test
```

GitHub runs the same checks on every push, with Node.js 22 and 24.

## Limits

- **Not tested with a real Shopify store.** The pretend Shopify follows the public documentation, but it is not Shopify.
- The settings in `shopify.app.toml` were written from the documentation and not sent to Shopify.
- It opens in its own tab, not inside the Shopify admin.
- It runs as one program with one SQLite file. For more than one server, the token renewal needs a shared lock.
- It has not been through Shopify's app review.

## License

MIT, see [LICENSE](LICENSE). Based on [shopify-node-express-app](https://github.com/jaayperez/shopify-node-express-app).
