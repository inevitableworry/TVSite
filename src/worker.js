const PDF_KEY = "cut-the-cord.pdf";
const READER_PREFIX = "reader/v1/";
const READER_MANIFEST = READER_PREFIX + "manifest";
const READER_LINK = "reader-link:";
const READER_SESSION = "reader-session:";
const PRICE_CENTS = 500;
const PRODUCT = "cut-the-cord-pdf";
const LINK_LIFETIME = 30 * 24 * 60 * 60;
const SESSION_ID = /^cs_(?:test|live)_[a-zA-Z0-9]{12,160}$/;
const encoder = new TextEncoder();
const protectedHeaders = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function json(data, status = 200) {
  return Response.json(data, { status, headers: protectedHeaders });
}

function seconds() {
  return Math.floor(Date.now() / 1000);
}

async function macKey(secret) {
  return crypto.subtle.importKey("raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function signature(secret, data) {
  const bytes = await crypto.subtle.sign("HMAC", await macKey(secret), encoder.encode(data));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function matches(key, data, hex) {
  if (!/^[a-f0-9]{64}$/i.test(hex)) return false;
  const bytes = Uint8Array.from(hex.match(/../g), (byte) => Number.parseInt(byte, 16));
  return crypto.subtle.verify("HMAC", key, bytes, encoder.encode(data));
}

async function stripeSignature(secret, header, body) {
  const parts = header.split(",").map((part) => part.trim().split("="));
  const timestamp = parts.find(([name]) => name === "t")?.[1];
  if (!/^\d{1,12}$/.test(timestamp ?? "") || Math.abs(seconds() - Number(timestamp)) > 300) {
    return false;
  }
  const key = await macKey(secret);
  for (const [name, value] of parts) {
    if (name === "v1" && await matches(key, timestamp + "." + body, value)) return true;
  }
  return false;
}

async function available(env) {
  if (env.SALES_ENABLED !== "true" || !env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET
      || !env.RESEND_API_KEY || !env.EMAIL_FROM || !env.READER_SECRET
      || !env.PDF_PASSWORD || !env.STRIPE_PRICE_ID) return false;
  return Boolean(await env.GUIDES.get(READER_MANIFEST, "json"));
}

async function checkout(request, env) {
  if (request.headers.get("Origin") !== new URL(request.url).origin
      || new URL(request.url).origin !== env.SITE_ORIGIN) return json({ error: "Invalid origin." }, 403);
  if (!await available(env)) return json({ error: "Checkout is closed." }, 503);

  const form = new URLSearchParams({
    mode: "payment",
    "line_items[0][price]": env.STRIPE_PRICE_ID,
    "line_items[0][quantity]": "1",
    "metadata[product]": PRODUCT,
    "metadata[delivery]": "reader",
    success_url: env.SITE_ORIGIN + "/thanks",
    cancel_url: env.SITE_ORIGIN + "/#buy",
  });
  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.STRIPE_SECRET_KEY },
    body: form,
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error("Stripe Checkout returned " + response.status);
  const session = await response.json();
  // Check the price before exposing the Checkout URL, including after config changes.
  if (session.amount_total !== PRICE_CENTS || session.currency !== "usd"
      || !session.url || new URL(session.url).origin !== "https://checkout.stripe.com") {
    throw new Error("Unexpected Stripe session configuration");
  }
  return json({ url: session.url });
}

async function webhook(request, env) {
  if (!env.STRIPE_WEBHOOK_SECRET) return json({ error: "Webhook unavailable." }, 503);
  if (Number(request.headers.get("Content-Length")) > 1_000_000) return json({}, 413);
  const header = request.headers.get("Stripe-Signature");
  if (!header) return json({ error: "Invalid signature." }, 400);
  const body = await request.text();
  if (body.length > 1_000_000) return json({}, 413);
  if (!await stripeSignature(env.STRIPE_WEBHOOK_SECRET, header, body)) {
    return json({ error: "Invalid signature." }, 400);
  }
  let event;
  try {
    event = JSON.parse(body);
  } catch {
    return json({ error: "Invalid event." }, 400);
  }
  const session = event?.data?.object;
  if (!["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event?.type)
      || session?.metadata?.product !== PRODUCT || session.payment_status !== "paid") {
    return json({ received: true });
  }
  const email = session.customer_details?.email || session.customer_email;
  const isLive = /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? "");
  if (!SESSION_ID.test(session.id) || event.livemode !== isLive
      || session.id.startsWith("cs_live_") !== isLive || session.mode !== "payment"
      || session.amount_total !== PRICE_CENTS || session.currency !== "usd"
      || typeof email !== "string" || !email.includes("@")) {
    throw new Error("Paid event has unexpected checkout details");
  }

  const order = env.ORDERS.get(env.ORDERS.idFromName(session.id));
  return order.fetch("https://order.internal/fulfill", {
    method: "POST",
    body: JSON.stringify({ id: session.id, email, reader: session.metadata.delivery === "reader" }),
  });
}

async function access(token, secret, scope = "") {
  if (typeof token !== "string" || token.length > 255 || !secret) return null;
  const [id, validUntil, digest, extra] = token.split(".");
  if (extra !== undefined || !SESSION_ID.test(id) || !/^\d{10}$/.test(validUntil ?? "")
      || !await matches(await macKey(secret), scope + id + "." + validUntil, digest)) {
    return null;
  }
  return { id, expires: Number(validUntil) };
}

async function accessToken(secret, scope, id, expires) {
  const payload = id + "." + expires;
  return payload + "." + await signature(secret, scope + payload);
}

async function download(url, env) {
  const grant = await access(url.pathname.slice("/download/".length), env.DOWNLOAD_SECRET);
  if (!grant) return new Response("Invalid download link.", { status: 404, headers: protectedHeaders });
  if (grant.expires <= seconds()) {
    return new Response("This download link has expired.", { status: 410, headers: protectedHeaders });
  }
  const file = await env.GUIDES.get(PDF_KEY, "arrayBuffer");
  if (!file) return new Response("Download temporarily unavailable.", { status: 503, headers: protectedHeaders });
  return new Response(file, {
    headers: {
      ...protectedHeaders,
      "Content-Type": "application/pdf",
      "Content-Length": String(file.byteLength),
      "Content-Disposition": 'attachment; filename="Cut-the-Cord.pdf"',
    },
  });
}

async function unlockReader(request, env) {
  if (Number(request.headers.get("Content-Length")) > 2048) return json({}, 413);
  let input;
  try {
    input = JSON.parse(await request.text());
  } catch {
    return json({ error: "Open the reader link from your email." }, 400);
  }
  const grant = await access(input?.link, env.READER_SECRET, READER_LINK);
  if (!grant) return json({ error: "Open the reader link from your email." }, 404);
  if (grant.expires <= seconds()) return json({ error: "Your 30-day access has ended." }, 410);
  if (!env.PDF_PASSWORD || input.password !== env.PDF_PASSWORD) {
    return json({ error: "That password didn’t match. Check the separate password email." }, 403);
  }
  const guide = await env.GUIDES.get(READER_MANIFEST, "json");
  if (!guide?.pages) return json({ error: "The guide is temporarily unavailable." }, 503);
  return json({
    token: await accessToken(env.READER_SECRET, READER_SESSION, grant.id, grant.expires),
    pages: guide.pages,
    expires: grant.expires,
    serverTime: seconds(),
  });
}

async function readerPage(request, env, number, details) {
  const auth = request.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  const grant = await access(token, env.READER_SECRET, READER_SESSION);
  if (!grant) return json({ error: "Unlock the guide first." }, 403);
  if (grant.expires <= seconds()) return json({ error: "Your 30-day access has ended." }, 410);
  const file = await env.GUIDES.get(READER_PREFIX + number + (details ? ".json" : ".png"), "stream");
  if (!file) return json({ error: "Page unavailable." }, 404);
  return new Response(file, {
    headers: { ...protectedHeaders, "Content-Type": details ? "application/json; charset=utf-8" : "image/png" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/status" && request.method === "GET") {
        return json({ available: await available(env) });
      }
      if (url.pathname === "/api/checkout" && request.method === "POST") return await checkout(request, env);
      if (url.pathname === "/api/stripe/webhook" && request.method === "POST") return await webhook(request, env);
      if (url.pathname === "/api/reader/unlock" && request.method === "POST") return await unlockReader(request, env);
      const page = url.pathname.match(/^\/api\/reader\/pages\/([1-9]\d{0,2})(\/details)?$/);
      if (page && request.method === "GET") return await readerPage(request, env, page[1], Boolean(page[2]));
      if (url.pathname.startsWith("/download/") && request.method === "GET") return await download(url, env);
      if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/download/")) {
        return json({ error: "Not found." }, 404);
      }
      return env.ASSETS.fetch(request);
    } catch (error) {
      // Record only the route category, never the order, signature, email, password, or URL.
      console.error("Storefront request failed", url.pathname.startsWith("/download/") ? "download" : url.pathname,
        error.name);
      return json({ error: "Temporarily unavailable." }, 503);
    }
  },
};

export class Order {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
    this.pending = null;
  }

  async fetch(request) {
    const order = await request.json();
    this.pending ??= this.fulfill(order).finally(() => { this.pending = null; });
    try {
      await this.pending;
      return json({ received: true });
    } catch {
      console.error("Order email delivery failed");
      return json({ error: "Delivery unavailable. Retry the webhook." }, 503);
    }
  }

  async fulfill({ id, email, reader }) {
    const state = await this.storage.get("delivery") ?? {};
    if (state.linkSent && state.passwordSent) return;
    const env = this.env;
    const accessSecret = reader ? env.READER_SECRET : env.DOWNLOAD_SECRET;
    if (!env.RESEND_API_KEY || !env.EMAIL_FROM || !accessSecret || !env.PDF_PASSWORD) {
      throw new Error("Missing delivery configuration");
    }
    const guide = reader
      ? await env.GUIDES.get(READER_MANIFEST, "json")
      : await env.GUIDES.get(PDF_KEY, "arrayBuffer");
    if (!guide) throw new Error("Missing guide");

    if (!state.expires) {
      state.expires = seconds() + LINK_LIFETIME;
      await this.storage.put("delivery", state);
    }
    if (!state.linkSent) {
      const token = await accessToken(accessSecret, reader ? READER_LINK : "", id, state.expires);
      const url = env.SITE_ORIGIN + (reader ? "/read#" : "/download/") + token;
      const subject = reader ? "Your Cut the Cord reader link" : "Your Cut the Cord download";
      const intro = reader ? "Read your Cut the Cord guide here:" : "Download your Cut the Cord PDF here:";
      const instructions = reader
        ? "Your link is valid for 30 days. Look for a separate email with the password."
        : "The link is valid for 30 days. Look for a separate email with the PDF password.";
      await this.send(id, "link", email, subject, intro + "\n\n" + url + "\n\n" + instructions);
      state.linkSent = true;
      await this.storage.put("delivery", state);
    }
    if (!state.passwordSent) {
      await this.send(id, "password", email,
        reader ? "Your Cut the Cord reader password" : "Your Cut the Cord PDF password",
        (reader ? "Enter this password in the online reader:" : "Use this password to open the PDF:")
        + "\n\n" + env.PDF_PASSWORD
        + (reader ? "\n\nLook for a separate email with your link."
          : "\n\nLook for a separate email with the download link."));
      state.passwordSent = true;
      await this.storage.put("delivery", state);
    }
  }

  async send(id, phase, to, subject, text) {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + this.env.RESEND_API_KEY,
        "Content-Type": "application/json",
        "Idempotency-Key": "tvsite/" + id + "/" + phase,
      },
      body: JSON.stringify({ from: this.env.EMAIL_FROM, to: [to], subject, text }),
      signal: AbortSignal.timeout(12_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error("Email API returned " + response.status);
  }
}
