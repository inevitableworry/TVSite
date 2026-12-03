import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import worker, { Order } from "../src/worker.js";

const origin = "https://tvsite.orosapp.us";
const sessionId = "cs_test_fixture678901234";
const event = {
  type: "checkout.session.completed",
  livemode: false,
  data: { object: {
    id: sessionId, mode: "payment", payment_status: "paid", amount_total: 500, currency: "usd",
    customer_details: { email: "buyer@example.test" }, metadata: { product: "cut-the-cord-pdf" },
  } },
};
const sample = "%PDF-1.7\nTest fixture\n";

function fixture() {
  const env = {
    SITE_ORIGIN: origin,
    SALES_ENABLED: "true",
    STRIPE_SECRET_KEY: "fixture",
    STRIPE_WEBHOOK_SECRET: "stripe-fixture",
    STRIPE_PRICE_ID: "price_fixture",
    RESEND_API_KEY: "fixture",
    EMAIL_FROM: "Delivery <orders@example.test>",
    DOWNLOAD_SECRET: "download-fixture",
    READER_SECRET: "reader-fixture",
    PDF_PASSWORD: "sample-password",
    GUIDES: {
      get: async (key) => {
        if (key === "reader/v1/manifest") return { pages: 12 };
        if (key === "reader/v1/1.png") return new Blob(["image fixture"]).stream();
        if (key === "reader/v1/1.json") return new Blob(['{"text":"Page text","links":[]}']).stream();
        return new TextEncoder().encode(sample).buffer;
      },
    },
  };
  const db = new Map();
  const order = new Order({ storage: {
    get: async (key) => structuredClone(db.get(key)),
    put: async (key, value) => db.set(key, structuredClone(value)),
  } }, env);
  env.ORDERS = {
    idFromName: (name) => name,
    get: () => ({ fetch: (url, init) => order.fetch(new Request(url, init)) }),
  };
  return env;
}

function receive(env, payload = event, offset = 0, signingKey = env.STRIPE_WEBHOOK_SECRET) {
  const body = JSON.stringify(payload);
  const time = Math.floor(Date.now() / 1000) + offset;
  const signature = createHmac("sha256", signingKey).update(time + "." + body).digest("hex");
  return worker.fetch(new Request(origin + "/api/stripe/webhook", {
    method: "POST", body, headers: { "Stripe-Signature": `t=${time},v1=${signature}` },
  }), env);
}

test("checkout stays closed without the PDF and rejects cross-origin requests", async () => {
  const env = fixture();
  env.GUIDES.get = async () => null;
  const status = await worker.fetch(new Request(origin + "/api/status"), env);
  assert.deepEqual(await status.json(), { available: false });
  for (const [header, expected] of [[origin, 503], ["https://other.example", 403]]) {
    const request = new Request(origin + "/api/checkout", { method: "POST", headers: { Origin: header } });
    assert.equal((await worker.fetch(request, env)).status, expected);
  }
});

test("checkout creates one $5 session and validates Stripe's reported amount", async (context) => {
  let amount = 500;
  context.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.stripe.com/v1/checkout/sessions");
    assert.equal(init.body.get("line_items[0][price]"), "price_fixture");
    assert.equal(init.body.get("line_items[0][quantity]"), "1");
    assert.equal(init.body.get("metadata[delivery]"), "reader");
    assert.equal(init.body.get("success_url"), origin + "/thanks");
    return Response.json({ amount_total: amount, currency: "usd", url: "https://checkout.stripe.com/test" });
  });
  const env = fixture();
  const request = new Request(origin + "/api/checkout", { method: "POST", headers: { Origin: origin } });
  const result = await worker.fetch(request, env);
  assert.deepEqual(await result.json(), { url: "https://checkout.stripe.com/test" });
  amount = 501;
  assert.equal((await worker.fetch(request, env)).status, 503);
});

test("new orders email a password-gated reader that honors expiration", async (context) => {
  const env = fixture();
  const sends = [];
  context.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    sends.push(JSON.parse(init.body));
    return new Response(null, { status: 200 });
  });
  const order = structuredClone(event);
  order.data.object.metadata.delivery = "reader";
  assert.equal((await receive(env, order)).status, 200);
  assert.equal(sends.length, 2);
  const link = sends[0].text.match(/https:\/\/[^\s]+/)[0];
  const token = new URL(link).hash.slice(1);
  assert.equal(new URL(link).pathname, "/read");
  assert.doesNotMatch(sends[0].text, /sample-password/);
  assert.match(sends[1].text, /sample-password/);

  function unlock(linkToken, password) {
    return worker.fetch(new Request(origin + "/api/reader/unlock", {
      method: "POST", body: JSON.stringify({ link: linkToken, password }),
    }), env);
  }
  function page(token, suffix = "") {
    const headers = token ? { Authorization: "Bearer " + token } : {};
    return worker.fetch(new Request(origin + "/api/reader/pages/1" + suffix, { headers }), env);
  }

  assert.equal((await unlock(token, "wrong")).status, 403);
  assert.equal((await page()).status, 403);
  assert.equal((await page(token)).status, 403);
  assert.equal((await worker.fetch(new Request(origin + "/download/" + token), env)).status, 404);
  const opened = await unlock(token, "sample-password");
  assert.equal(opened.status, 200);
  const session = await opened.json();
  assert.equal(session.pages, 12);
  const image = await page(session.token);
  assert.equal(image.headers.get("Content-Type"), "image/png");
  assert.equal(image.headers.get("Cache-Control"), "private, no-store");
  assert.equal(await image.text(), "image fixture");
  assert.deepEqual(await (await page(session.token, "/details")).json(), { text: "Page text", links: [] });

  const expired = sessionId + "." + (Math.floor(Date.now() / 1000) - 1);
  const sign = (scope) => expired + "." + createHmac("sha256", env.READER_SECRET)
    .update(scope + ":" + expired).digest("hex");
  assert.equal((await unlock(sign("reader-link"), "sample-password")).status, 410);
  assert.equal((await page(sign("reader-session"))).status, 410);
});

test("paid webhook retries only the failed email and returns a private signed download", async (context) => {
  const env = fixture();
  const sends = [];
  context.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    const key = init.headers["Idempotency-Key"];
    sends.push({ key, ...JSON.parse(init.body) });
    return new Response(null, { status: sends.length === 2 ? 503 : 200 });
  });
  assert.equal((await receive(env, event, 0, "wrong-key")).status, 400);
  assert.equal((await receive(env, event, -301)).status, 400);
  const unpaid = structuredClone(event);
  unpaid.data.object.payment_status = "unpaid";
  assert.equal((await receive(env, unpaid)).status, 200);
  assert.equal(sends.length, 0);

  assert.equal((await receive(env)).status, 503);
  const retries = await Promise.all([receive(env), receive(env)]);
  assert.deepEqual(retries.map((response) => response.status), [200, 200]);
  assert.deepEqual(sends.map(({ key }) => key), [
    `tvsite/${sessionId}/link`, `tvsite/${sessionId}/password`, `tvsite/${sessionId}/password`,
  ]);
  assert.deepEqual(sends[0].to, ["buyer@example.test"]);
  assert.doesNotMatch(sends[0].text, /sample-password/);
  assert.match(sends[2].text, /sample-password/);
  assert.doesNotMatch(sends[2].text, /https:\/\//);
  const link = sends[0].text.match(/https:\/\/[^\s]+/)[0];
  const file = await worker.fetch(new Request(link), env);
  assert.equal(file.headers.get("Content-Type"), "application/pdf");
  assert.equal(file.headers.get("Cache-Control"), "private, no-store");
  assert.equal(await file.text(), sample);
  assert.equal((await worker.fetch(new Request(link.slice(0, -1) + "z"), env)).status, 404);
  const expired = sessionId + "." + (Math.floor(Date.now() / 1000) - 1);
  const digest = createHmac("sha256", env.DOWNLOAD_SECRET).update(expired).digest("hex");
  assert.equal((await worker.fetch(new Request(origin + "/download/" + expired + "." + digest), env)).status, 410);
});
