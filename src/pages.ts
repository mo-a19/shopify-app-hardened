import type { Product } from "./shopify.ts";

const LOW = 5;

export function escape(text: string): string {
  return text.replace(/[&<>"']/g, (sign) => `&#${sign.charCodeAt(0)};`);
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escape(title)}</title>
    <link rel="icon" href="/icon.svg" type="image/svg+xml">
    <link rel="stylesheet" href="/style.css">
  </head>
  <body><main>${body}</main></body>
</html>`;
}

export const connectPage = (problem = "") =>
  page(
    "Stock watch",
    `<form class="card connect" action="/auth">
      <h1>Stock watch</h1>
      <p>See which products in your Shopify store run low.</p>
      <label for="shop">Your store</label>
      <input id="shop" name="shop" placeholder="my-store.myshopify.com" required autocapitalize="none" spellcheck="false">
      <button>Connect store</button>
      <p class="problem" role="alert">${escape(problem)}</p>
    </form>`,
  );

export const messagePage = (title: string, text: string) =>
  page(title, `<div class="card connect"><h1>${escape(title)}</h1><p>${escape(text)}</p><a href="/">Go to the start</a></div>`);

export function productsPage(shop: string, products: Product[], next: string | undefined): string {
  const rows = products.map(({ title, status, stock }) => {
    const label = stock <= 0 ? "Sold out" : stock <= LOW ? "Low" : "Enough";
    return `<tr><td>${escape(title)}</td><td>${escape(status.toLowerCase())}</td><td class="number">${stock}</td>
      <td><span class="tag ${label === "Enough" ? "" : "warn"}">${label}</span></td></tr>`;
  });
  return page(
    `Stock of ${shop}`,
    `<header><div><h1>Stock watch</h1><p>${escape(shop)}</p></div>
      <form method="post" action="/sign-out"><button class="plain">Sign out</button></form></header>
    <div class="card">
      ${rows.length ? `<table><thead><tr><th>Product</th><th>Status</th><th class="number">In stock</th><th>Level</th></tr></thead><tbody>${rows.join("")}</tbody></table>` : "<p>There are no products here.</p>"}
      ${next ? `<a href="/?after=${encodeURIComponent(next)}">Next page</a>` : ""}
    </div>`,
  );
}
