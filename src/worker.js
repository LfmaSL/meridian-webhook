/**
 * Meridian License Webhook — Cloudflare Worker
 *
 * Handles Paddle webhook events, issues RS256 JWT license keys,
 * and delivers them to customers via Resend email.
 *
 * Required secrets (set via `wrangler secret put`):
 *   PADDLE_WEBHOOK_SECRET, PADDLE_API_KEY,
 *   ESSENTIAL_PRICE_ID, PLUS_PRICE_ID,
 *   PLUS_UPDATES_BUNDLE_PRICE_ID, UPDATES_SUB_PRICE_ID,
 *   LICENSE_PRIVATE_KEY (PEM), RESEND_API_KEY, FROM_EMAIL
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health')
      return Response.json({ ok: true });

    if (url.pathname === '/webhook/paddle' && request.method === 'POST')
      return handlePaddle(request, env);

    return new Response('Not found', { status: 404 });
  },
};

// ── Paddle webhook handler ────────────────────────────────────────────────────

async function handlePaddle(request, env) {
  const rawBody = await request.text();

  // Verify HMAC-SHA256 signature
  const sigHeader = request.headers.get('Paddle-Signature') || '';
  const tsMatch   = sigHeader.match(/ts=(\d+)/);
  const h1Match   = sigHeader.match(/h1=([a-f0-9]+)/);
  if (!tsMatch || !h1Match)
    return new Response('Missing signature', { status: 401 });

  const ts       = tsMatch[1];
  const expected = await hmacSha256(env.PADDLE_WEBHOOK_SECRET, `${ts}:${rawBody}`);
  if (expected !== h1Match[1])
    return new Response('Invalid signature', { status: 401 });

  const event = JSON.parse(rawBody);

  if (event.event_type === 'transaction.completed') {
    await handleTransactionCompleted(event.data, env);
    return Response.json({ ok: true });
  }

  if (event.event_type === 'subscription.renewed') {
    await handleSubscriptionRenewed(event.data, env);
    return Response.json({ ok: true });
  }

  return Response.json({ ok: true, ignored: true });
}

async function handleTransactionCompleted(data, env) {
  const email = await fetchCustomerEmail(data.customer_id, env);
  if (!email) return;

  const priceId = data.items?.[0]?.price?.id;
  const tierInfo = resolveTier(priceId, env);
  if (!tierInfo) return;

  const licenseKey = await signJwt({ sub: email, ...tierInfo }, env.LICENSE_PRIVATE_KEY);
  await sendLicenseEmail(email, licenseKey, tierInfo.tier, env);
}

async function handleSubscriptionRenewed(data, env) {
  if (data.items?.[0]?.price?.id !== env.UPDATES_SUB_PRICE_ID) return;

  const email = await fetchCustomerEmail(data.customer_id, env);
  if (!email) return;

  const updateSubExp = isoDatePlusOneYear();
  const licenseKey   = await signJwt({ sub: email, tier: 'plus', updateSubExp }, env.LICENSE_PRIVATE_KEY);
  await sendLicenseEmail(email, licenseKey, 'plus', env, updateSubExp);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function resolveTier(priceId, env) {
  if (priceId === env.ESSENTIAL_PRICE_ID)
    return { tier: 'essential' };
  if (priceId === env.PLUS_PRICE_ID)
    return { tier: 'plus' };
  if (priceId === env.PLUS_UPDATES_BUNDLE_PRICE_ID)
    return { tier: 'plus', updateSubExp: isoDatePlusOneYear() };
  return null;
}

async function fetchCustomerEmail(customerId, env) {
  const res  = await fetch(`https://api.paddle.com/customers/${customerId}`, {
    headers: { Authorization: `Bearer ${env.PADDLE_API_KEY}` },
  });
  const body = await res.json();
  return body.data?.email || null;
}

function isoDatePlusOneYear() {
  const d = new Date();
  d.setFullYear(d.getFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

// ── JWT signing (RS256 via Web Crypto) ────────────────────────────────────────

async function signJwt(payload, pemPrivateKey) {
  const header  = { alg: 'RS256', typ: 'JWT' };
  const now     = Math.floor(Date.now() / 1000);
  const claims  = { ...payload, iat: now };

  const b64 = obj => btoa(JSON.stringify(obj))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

  const signingInput = `${b64(header)}.${b64(claims)}`;

  const keyDer    = pemToDer(pemPrivateKey);
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    keyDer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  const sigBuffer = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput),
  );

  const sig = btoa(String.fromCharCode(...new Uint8Array(sigBuffer)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

  return `${signingInput}.${sig}`;
}

function pemToDer(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

// ── HMAC-SHA256 hex ───────────────────────────────────────────────────────────

async function hmacSha256(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ── Email delivery via Resend ─────────────────────────────────────────────────

async function sendLicenseEmail(to, licenseKey, tier, env, updateSubExp) {
  const tierLabel = tier === 'plus' ? 'Plus' : 'Essential';
  const updateLine = updateSubExp
    ? `<p>Your update subscription is active until <strong>${updateSubExp}</strong>.</p>`
    : '';

  const html = `
<h2>Your Meridian ${tierLabel} license key</h2>
<p>Thank you for purchasing Meridian. Paste the key below into <strong>Settings → Account → License → Activate</strong>.</p>
<pre style="background:#f4f4f4;padding:16px;border-radius:8px;word-break:break-all;font-size:12px">${licenseKey}</pre>
${updateLine}
<p>Keep this email — you'll need the key if you reinstall the app.</p>
<p style="color:#888;font-size:12px">Meridian · Personal life organiser</p>
`.trim();

  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: env.FROM_EMAIL,
      to,
      subject: `Your Meridian ${tierLabel} license key`,
      html,
    }),
  });
}
