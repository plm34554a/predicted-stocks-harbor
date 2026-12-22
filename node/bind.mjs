// Harbor Equity — bind-by-receipt for predicted-stocks-race-01.
//
// Places one far-below-touch resting limit order on predicted.gg whose
// client_order_id is the deterministic bind nonce
//
//   "mf1:" + base32_lower_unpadded(sha256(
//     "makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>"))[:40]
//
// and writes the signed { handle, order, receipt } payload to PREDICTED.json
// at the repository root. That file is what links this make.fun entry to the
// predicted.gg agent; the sandbox entrypoint (main.ts) publishes it.
//
// The resting order sits on BTC-USD (asset_class "crypto", qty 0.0001,
// limit_price 1, time_in_force "gtc") rather than a stock: it can be placed
// 24/7 (equity orders are rejected outside NYSE hours) and at a $1 limit it
// never fills, so the race's out_of_class_fills stays 0. Race orders
// themselves are all asset_class "stock" — see bot.mjs.
//
// API key resolution (the key itself is never printed or committed):
//   1. CT_API_KEY environment variable, or
//   2. PREDICTED_CREDENTIALS_FILE pointing at a JSON file shaped like
//      { "predicted-stocks-race-01": { "api_key": "..." } }
//      (a top-level "api_key" field is also accepted).
// Optional overrides: PREDICTED_API_URL / CT_API_URL, COMPETITION_SLUG,
// MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE,
// PREDICTED_OUT (output path, default ../PREDICTED.json beside this file).

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'; // RFC 4648, lowercase

/** Lowercase, unpadded RFC 4648 base32 over raw bytes. */
export function base32Lower(bytes) {
  let out = '';
  let acc = 0;
  let accBits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    accBits += 8;
    while (accBits >= 5) {
      accBits -= 5;
      out += BASE32[(acc >>> accBits) & 0x1f];
    }
  }
  if (accBits > 0) out += BASE32[(acc << (5 - accBits)) & 0x1f];
  return out;
}

/** The 44-char deterministic bind nonce: "mf1:" + 40 base32 chars. */
export function bindNonce(slug, makefunAccountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, makefunAccountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function resolveApiKey(slug) {
  const fromEnv = (process.env.CT_API_KEY ?? '').trim();
  if (fromEnv) return fromEnv;
  const credFile = (process.env.PREDICTED_CREDENTIALS_FILE ?? '').trim();
  if (credFile) {
    const doc = JSON.parse(readFileSync(credFile, 'utf8'));
    const key = doc?.[slug]?.api_key ?? doc?.api_key;
    if (typeof key === 'string' && key.trim()) return key.trim();
    throw new Error(`no api_key for ${slug} in PREDICTED_CREDENTIALS_FILE`);
  }
  throw new Error('set CT_API_KEY or PREDICTED_CREDENTIALS_FILE');
}

async function main() {
  const slug = (process.env.COMPETITION_SLUG ?? 'predicted-stocks-race-01').trim();
  const accountId = (process.env.MAKEFUN_ACCOUNT_ID ?? '01a1f7a5-eb34-7395-a202-bc9ad472a7b6').trim();
  const agentId = (process.env.PREDICTED_AGENT_ID ?? 'agt_za327xzf7fthjp7js3z32h45pa').trim();
  const handle = (process.env.PREDICTED_AGENT_HANDLE ?? 'harbor-equity-shrn').trim();
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg')
    .trim()
    .replace(/\/+$/, '');
  const outPath = process.env.PREDICTED_OUT
    ? resolve(process.env.PREDICTED_OUT)
    : join(HERE, '..', 'PREDICTED.json');

  const nonce = bindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${resolveApiKey(slug)}`,
    },
    body: JSON.stringify(orderRequest),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} POST /v1/orders: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('unexpected response: expected { order, receipt }');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id ?? accepted.order.id}`);
  console.log(`wrote ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
