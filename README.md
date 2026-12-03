# Cut the Cord

The storefront lives on a Cloudflare Worker at [tvsite.orosapp.us](https://tvsite.orosapp.us). The GitHub repository holds the code. Production requires no process on the seller's PC.

## Local checks

```sh
npm ci
npm run check
npm test
npx wrangler deploy --dry-run
```

The tests use simulated Stripe and Resend responses. They cover the $5 checkout amount, invalid webhook signatures, unpaid sessions, duplicate delivery, separate emails, and invalid or expired download links.

## Cloudflare setup

1. Use the `tvsite-private` Workers KV namespace in the Cloudflare account that owns `orosapp.us`. Upload the encrypted PDF to the key `cut-the-cord.pdf` with `npx wrangler kv key put cut-the-cord.pdf --binding GUIDES --path <path-to-encrypted-pdf> --remote`. The namespace has no public file endpoint. GitHub and the static asset directory contain only storefront files.
2. In **Workers & Pages**, use **Import a repository** to connect `inevitableworry/TVSite`. Use `main` as the production branch, leave the build command blank, and use `npx wrangler deploy` as the deploy command. The repository config assigns the custom domain and creates the order Durable Object. Keep checkout closed on this first deployment.
3. Add these production Worker variables and secrets in **Settings → Variables and Secrets**. The live, one-time $5 USD Stripe price is already set in the repository's Wrangler config.

   | Setting | Value |
   | --- | --- |
   | `STRIPE_SECRET_KEY` | Stripe server key from the seller's credentials |
   | `STRIPE_WEBHOOK_SECRET` | Signing secret for this site's Stripe webhook endpoint |
   | `RESEND_API_KEY` | Resend sending API key |
   | `EMAIL_FROM` | Verified Resend sender address, optionally with a display name |
   | `DOWNLOAD_SECRET` | Random 32-byte signing secret, encoded as text |
   | `PDF_PASSWORD` | The password that opens the seller's encrypted PDF |

4. Register `https://tvsite.orosapp.us/api/stripe/webhook` in Stripe for `checkout.session.completed` and `checkout.session.async_payment_succeeded`. The signing secret is specific to that endpoint. Store credentials and the PDF password in Cloudflare secrets.
5. Verify the sender in Resend and test the complete flow in a separate Stripe sandbox using sandbox secrets, a matching $5 USD test Price, and a separate deployment origin. Keep the live checkout closed during testing. Once delivery is verified, set `SALES_ENABLED` to `"true"` in the production Wrangler config and deploy. `GET /api/status` will return `{"available":true}` when all required settings and the private PDF are present.

## Delivery

Stripe collects the email and confirms payment through its signed webhook. An order object keeps delivery state so Stripe retries can resume after a failed email. A signed download link is valid for 30 days. The password is sent in a second email, and the download still requires the encrypted PDF's password. Keep `DOWNLOAD_SECRET` stable while issued links are in use.

See [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/), [Stripe fulfillment](https://docs.stripe.com/checkout/fulfillment), and [Resend sender verification](https://resend.com/docs/dashboard/domains/introduction).
