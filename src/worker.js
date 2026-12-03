const PDF_KEY = "cut-the-cord.pdf";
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
      || !env.RESEND_API_KEY || !env.EMAIL_FROM || !env.DOWNLOAD_SECRET
      || !env.PDF_PASSWORD || !env.STRIPE_PRICE_ID) return false;
  return Boolean(await env.GUIDES.get(PDF_KEY, "arrayBuffer"));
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
    body: JSON.stringify({ id: session.id, email }),
  });
}

async function download(url, env) {
  const token = url.pathname.slice("/download/".length);
  const [session, validUntil, digest, extra] = token.split(".");
  if (extra !== undefined || !SESSION_ID.test(session) || !/^\d{10}$/.test(validUntil ?? "")
      || !env.DOWNLOAD_SECRET || !await matches(await macKey(env.DOWNLOAD_SECRET),
        session + "." + validUntil, digest)) {
    return new Response("Invalid download link.", { status: 404, headers: protectedHeaders });
  }
  if (Number(validUntil) <= seconds()) {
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/status" && request.method === "GET") {
        return json({ available: await available(env) });
      }
      if (url.pathname === "/api/checkout" && request.method === "POST") return await checkout(request, env);
      if (url.pathname === "/api/stripe/webhook" && request.method === "POST") return await webhook(request, env);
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

  async fulfill({ id, email }) {
    const state = await this.storage.get("delivery") ?? {};
    if (state.linkSent && state.passwordSent) return;
    const env = this.env;
    if (!env.RESEND_API_KEY || !env.EMAIL_FROM || !env.DOWNLOAD_SECRET || !env.PDF_PASSWORD
        || !await env.GUIDES.get(PDF_KEY, "arrayBuffer")) throw new Error("Missing delivery configuration");

    if (!state.expires) {
      state.expires = seconds() + LINK_LIFETIME;
      await this.storage.put("delivery", state);
    }
    if (!state.linkSent) {
      const token = id + "." + state.expires;
      const url = env.SITE_ORIGIN + "/download/" + token + "." + await signature(env.DOWNLOAD_SECRET, token);
      await this.send(id, "link", email, "Your Cut the Cord download",
        "Download your Cut the Cord PDF here:\n\n" + url
        + "\n\nThe link is valid for 30 days. Look for a separate email with the PDF password.");
      state.linkSent = true;
      await this.storage.put("delivery", state);
    }
    if (!state.passwordSent) {
      await this.send(id, "password", email, "Your Cut the Cord PDF password",
        "Use this password to open the PDF:\n\n" + env.PDF_PASSWORD
        + "\n\nLook for a separate email with the download link.");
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
