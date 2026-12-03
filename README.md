# Cut the Cord

The storefront lives on a Cloudflare Worker at [tvsite.orosapp.us](https://tvsite.orosapp.us). The GitHub repository holds the code. Production requires no process on the seller's PC.

## Local checks

```sh
npm ci
npm run check
npm test
npx wrangler deploy --dry-run
```

The tests use simulated Stripe and Resend responses. They cover the $5 checkout amount, invalid webhook signatures, unpaid sessions, duplicate delivery, separate emails, password checks, reader expiration, and legacy download links.

## Publish the reader pages

Install PyMuPDF locally and render the encrypted source PDF to a private staging directory outside the repository. The script prompts for the PDF password.

```sh
python scripts/build_reader.py /path/to/source.pdf /path/to/private-staging
npx wrangler kv bulk put /path/to/private-staging/reader-pages.json --binding GUIDES --remote
npx wrangler kv key put reader/v1/manifest --binding GUIDES --path /path/to/private-staging/reader-manifest.json --remote
```

The upload contains the page images, text and embedded links. Keep the generated files outside the repository and delete them from staging after upload. When replacing the guide, use a fresh prefix in the rendering script and Worker so the new page set can be uploaded before it becomes active.

## Cloudflare setup

1. Use the `tvsite-private` Workers KV namespace in the Cloudflare account that owns `orosapp.us`. Publish the reader pages as described above. The namespace has no public file endpoint. For older orders, keep the encrypted PDF at the key `cut-the-cord.pdf` until their original links expire.
2. In **Workers & Pages**, use **Import a repository** to connect `inevitableworry/TVSite`. Use `main` as the production branch, leave the build command blank, and use `npx wrangler deploy` as the deploy command. The repository config assigns the custom domain and creates the order Durable Object. Keep checkout closed on this first deployment.
3. Add these production Worker variables and secrets in **Settings → Variables and Secrets**. The live, one-time $5 USD Stripe price is already set in the repository's Wrangler config.

   | Setting | Value |
   | --- | --- |
   | `STRIPE_SECRET_KEY` | Stripe server key from the seller's credentials |
   | `STRIPE_WEBHOOK_SECRET` | Signing secret for this site's Stripe webhook endpoint |
   | `RESEND_API_KEY` | Resend sending API key |
   | `EMAIL_FROM` | Verified Resend sender address, optionally with a display name |
   | `READER_SECRET` | Random 32-byte signing secret for reader links and sessions |
   | `DOWNLOAD_SECRET` | Existing signing secret for legacy download links |
   | `PDF_PASSWORD` | Password emailed to buyers for the reader |

4. Register `https://tvsite.orosapp.us/api/stripe/webhook` in Stripe for `checkout.session.completed` and `checkout.session.async_payment_succeeded`. The signing secret is specific to that endpoint. Store credentials and the PDF password in Cloudflare secrets.
5. Verify the sender in Resend and test the complete flow in a separate Stripe sandbox using sandbox secrets, a matching $5 USD test Price, and a separate deployment origin. Keep the live checkout closed during testing. Once delivery is verified, set `SALES_ENABLED` to `"true"` in the production Wrangler config and deploy. `GET /api/status` will return `{"available":true}` when all required settings and the private PDF are present.

## Delivery

Stripe collects the email and confirms payment through its signed webhook. An order object keeps delivery state so Stripe retries can resume after a failed email. New orders receive a signed link for 30 days of browser access and a separate password email. The Worker checks the expiration when the reader opens and when it serves each page. Keep each signing secret stable while its issued links are in use.

See [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/), [Stripe fulfillment](https://docs.stripe.com/checkout/fulfillment), and [Resend sender verification](https://resend.com/docs/dashboard/domains/introduction).
