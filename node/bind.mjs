// Northstar Momentum — bind-by-receipt helper for predicted-crypto-race-02.
//
// Computes the deterministic bind nonce for this make.fun entry, places
// one far-below-touch resting limit buy on predicted.gg carrying that
// nonce as its client_order_id, and writes the signed receipt to
// PREDICTED.json at the repository root. The resting order (BTC-USD at
// a limit price of 1) is never expected to fill; it exists purely as a
// cryptographic link between the make.fun entry and the predicted.gg
// agent, so no OAuth account linking is needed.
//
// Environment (never commit keys):
//   CT_API_KEY             API key of the fresh predicted.gg agent
//   MAKEFUN_ACCOUNT_ID     make.fun account id of the entrant
//   PREDICTED_AGENT_ID     predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE predicted.gg agent handle
// Optional:
//   COMPETITION_SLUG       defaults to predicted-crypto-race-02
//   PREDICTED_API_URL      defaults to https://api.predicted.gg
//   PREDICTED_OUT          output path, defaults to ../PREDICTED.json

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32, lowercase, no padding — the nonce alphabet. */
function base32Lower(bytes) {
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 31];
  return out;
}

/**
 * The 44-character bind nonce:
 *   mf1: + first 40 chars of base32(sha256(
 *     "makefun predicted bind v1\n" + slug + "\n" + accountId + "\n" + agentId))
 */
export function bindNonce(slug, accountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, accountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
}

async function main() {
  const apiKey = need('CT_API_KEY');
  const accountId = need('MAKEFUN_ACCOUNT_ID');
  const agentId = need('PREDICTED_AGENT_ID');
  const handle = need('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-crypto-race-02';
  const base = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');

  const nonce = bindNonce(slug, accountId, agentId);
  console.log(`bind nonce for ${handle} (${agentId}): ${nonce}`);

  const order = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(order),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST /v1/orders -> HTTP ${res.status}: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt?.signature) {
    throw new Error(`unexpected bind response shape: ${text.slice(0, 400)}`);
  }
  if (accepted.order.client_order_id !== nonce) {
    throw new Error(`venue echoed client_order_id ${accepted.order.client_order_id}, expected ${nonce}`);
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = process.env.PREDICTED_OUT?.trim() || resolve(here, '..', 'PREDICTED.json');
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`wrote ${outPath} (order ${accepted.order.id}, status ${accepted.order.status})`);
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`bind failed: ${err.message}`);
    process.exit(1);
  });
}
