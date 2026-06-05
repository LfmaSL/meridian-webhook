# meridian-webhook

Cloudflare Worker that handles Paddle payment webhooks for Meridian, issues RS256 JWT license keys, and emails them to customers via Resend.

## How it works

1. Customer pays via Paddle
2. Paddle POSTs `transaction.completed` or `subscription.renewed` to this worker
3. Worker verifies HMAC-SHA256 signature, fetches customer email from Paddle API
4. Worker maps price ID → license tier, signs an RS256 JWT with the private key
5. Worker sends the JWT to the customer via Resend

Customer pastes the JWT in **Meridian → Settings → Account → License → Activate**.

## Setup

### 1. Generate RSA keypair

In the Meridian app repo:

```
npm run license:keygen
```

- `license-public.pem` is written to the repo root (safe to commit — it's the verification key)
- The private key is printed to stdout **only** — copy it immediately to your password manager

### 2. Create Resend account

- Sign up at [resend.com](https://resend.com)
- Verify your sending domain
- Create an API key

### 3. Create Paddle products

In [Paddle](https://vendors.paddle.com) → Catalog, create 4 products/prices:

| Product | Type | Price |
|---------|------|-------|
| Meridian Base | one-time | €29 |
| Meridian Full | one-time | €49 |
| Meridian Full + 1yr Updates | one-time | €59 |
| Meridian Annual Updates | subscription | €15/yr |

Note the **price ID** for each (starts with `pri_`).

### 4. Register webhook endpoint

In Paddle → Developer → Webhooks, add:

- URL: `https://meridian-webhook.<your-subdomain>.workers.dev/webhook/paddle`
- Events: `transaction.completed`, `subscription.renewed`

Copy the webhook signing secret.

### 5. Install and configure

```bash
npm install
cp .dev.vars.example .dev.vars
# fill in .dev.vars
```

Set production secrets:

```bash
wrangler secret put PADDLE_WEBHOOK_SECRET
wrangler secret put PADDLE_API_KEY
wrangler secret put BASE_PRICE_ID
wrangler secret put FULL_PRICE_ID
wrangler secret put FULL_UPDATES_BUNDLE_PRICE_ID
wrangler secret put UPDATES_SUB_PRICE_ID
wrangler secret put LICENSE_PRIVATE_KEY   # paste full PEM block
wrangler secret put RESEND_API_KEY
wrangler secret put FROM_EMAIL
```

### 6. Deploy

```bash
npm run deploy
```

### Local development

```bash
npm run dev
# in another terminal, use ngrok or Cloudflare Quick Tunnels to expose localhost
# point your Paddle test webhook to the tunnel URL
```

## JWT structure

```json
{
  "sub": "customer@email.com",
  "tier": "base" | "full",
  "updateSubExp": "2027-06-05",
  "iat": 1749123456
}
```

`updateSubExp` is only present for Full + Updates purchases and annual renewals.
