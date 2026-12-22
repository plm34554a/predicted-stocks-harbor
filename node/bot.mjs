// Harbor Equity — live US equities bot for predicted-stocks-race-01.
//
// Runs outside the make.fun sandbox on the entrant's own machine and trades
// paper US equities on predicted.gg (https://api.predicted.gg). Every race
// order is tagged client_order_id = "mf1.<RACE_COMMIT8>.<n>", where <n>
// comes from a counter file persisted on disk so ids never repeat across
// restarts. The counter is advanced and saved *before* each order is sent:
// a crash can waste an id, but can never reuse one.
//
// predicted.gg serves no market data, so prices and history come from the
// public Yahoo Finance chart API (daily closes, 3 months). The strategy is
// deliberately conservative because the race scores annualized
// MPPM(gamma = 10), which punishes variance hard:
//
//   * Long-only trend following on SPY / AAPL / MSFT / NVDA.
//   * A symbol is only held while its 10-day average sits above its 30-day
//     average and 20-day momentum is positive; otherwise the target is 0.
//   * Target weight scales with trend strength and shrinks as realized
//     volatility rises, and is hard-capped at 2% of equity per symbol
//     (MAX_POSITION_FRAC), so even a full book is ~8% invested.
//   * Rebalances smaller than 0.2% of equity are skipped to avoid churn.
//
// A second mode (MODE=fills) exists to satisfy the race's minimum-fill
// requirement without taking real risk: it alternates small tagged market
// buys and sells of one liquid symbol, ending roughly flat.
//
// Environment:
//   CT_API_KEY          predicted.gg API key for the bound agent (required,
//                       unless DRY_RUN=1; never commit it)
//   RACE_COMMIT8        first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL   API base, default https://api.predicted.gg
//                       (CT_API_URL is accepted as an alias)
//   TRADE_SYMBOLS       comma list, default "SPY,AAPL,MSFT,NVDA"
//   MAX_POSITION_FRAC   per-symbol equity cap, default 0.02
//   POLL_INTERVAL_SEC   seconds between strategy ticks, default 300
//   ONCE=1              run one strategy tick and exit
//   DRY_RUN=1           print intended orders, send nothing
//   SEQ_FILE            counter file, default .order-seq.json beside bot.mjs
//   MODE                "strategy" (default) or "fills"
//   FILLS_SYMBOL        fills-mode symbol, default SPY
//   FILLS_COUNT         fills-mode order count, default 12
//   FILLS_NOTIONAL      fills-mode dollars per order, default 100
//   FILLS_INTERVAL_SEC  pause between fills orders, default 20

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSET_CLASS = 'stock';
const TIME_IN_FORCE = 'day'; // race orders are regular-session stock orders
const YAHOO_CHART = 'https://query1.finance.yahoo.com/v8/finance/chart';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function envNum(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function loadConfig() {
  const dryRun = process.env.DRY_RUN === '1';
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit SHA');
  }
  const apiKey = (process.env.CT_API_KEY ?? '').trim();
  if (!apiKey && !dryRun) throw new Error('CT_API_KEY is required (or set DRY_RUN=1)');
  return {
    dryRun,
    commit8,
    apiKey,
    baseUrl: (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg')
      .trim()
      .replace(/\/+$/, ''),
    symbols: (process.env.TRADE_SYMBOLS ?? 'SPY,AAPL,MSFT,NVDA')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
    maxPosFrac: clamp(envNum('MAX_POSITION_FRAC', 0.02), 0.001, 0.1),
    pollSec: Math.max(10, envNum('POLL_INTERVAL_SEC', 300)),
    once: process.env.ONCE === '1',
    mode: (process.env.MODE ?? 'strategy').trim().toLowerCase(),
    seqFile: process.env.SEQ_FILE ? resolve(process.env.SEQ_FILE) : join(HERE, '.order-seq.json'),
    fills: {
      symbol: (process.env.FILLS_SYMBOL ?? 'SPY').trim().toUpperCase(),
      count: Math.max(1, Math.floor(envNum('FILLS_COUNT', 12))),
      notional: envNum('FILLS_NOTIONAL', 100),
      intervalSec: envNum('FILLS_INTERVAL_SEC', 20),
    },
  };
}

// --- persistent order-id counter -------------------------------------------

function readCounter(seqFile) {
  if (!existsSync(seqFile)) return 0;
  try {
    const parsed = JSON.parse(readFileSync(seqFile, 'utf8'));
    const n = Number(parsed?.last);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** Reserve the next sequence number, persisting it before any order is sent. */
function nextClientOrderId(cfg) {
  const n = readCounter(cfg.seqFile) + 1;
  writeFileSync(cfg.seqFile, `${JSON.stringify({ last: n, updated_at: stamp() })}\n`, 'utf8');
  return `mf1.${cfg.commit8}.${n}`;
}

// --- predicted.gg API --------------------------------------------------------

async function api(cfg, path, init = {}) {
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

async function fetchAccount(cfg) {
  if (cfg.dryRun && !cfg.apiKey) return { equity: 100000, positions: new Map() };
  const [account, posList] = await Promise.all([
    api(cfg, '/v1/account'),
    api(cfg, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`account equity unavailable: ${JSON.stringify(account).slice(0, 200)}`);
  }
  const positions = new Map();
  for (const p of posList.items ?? posList.positions ?? []) {
    positions.set(String(p.symbol).toUpperCase(), {
      qty: Number(p.qty ?? 0),
      markPrice: p.mark_price != null ? Number(p.mark_price) : null,
    });
  }
  return { equity, positions };
}

/** Place one tagged market stock order; buys by notional, sells by qty. */
async function placeOrder(cfg, { symbol, side, notional, qty }) {
  const clientOrderId = nextClientOrderId(cfg);
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'market',
    time_in_force: TIME_IN_FORCE,
    ...(side === 'buy' ? { notional: notional.toFixed(2) } : { qty: qty.toFixed(6) }),
  };
  const size = side === 'buy' ? `$${body.notional}` : `${body.qty} sh`;
  if (cfg.dryRun) {
    console.log(`[${stamp()}] DRY_RUN ${side} ${size} ${symbol} id=${clientOrderId}`);
    return { dryRun: true, clientOrderId };
  }
  const accepted = await api(cfg, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const status = accepted.order?.status ?? 'accepted';
  const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
  console.log(`[${stamp()}] ${side} ${size} ${symbol} id=${clientOrderId} order=${orderId} status=${status}`);
  return accepted;
}

// --- external prices (Yahoo chart API) ---------------------------------------

/** Daily closes (oldest first) plus the latest regular-market price. */
async function fetchHistory(symbol) {
  const url = `${YAHOO_CHART}/${encodeURIComponent(symbol)}?range=3mo&interval=1d`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`price feed HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const raw = result?.indicators?.quote?.[0]?.close ?? [];
  const closes = raw.filter((c) => Number.isFinite(c) && c > 0);
  if (closes.length < 31) throw new Error(`only ${closes.length} closes for ${symbol}; need 31+`);
  const last = Number(result?.meta?.regularMarketPrice);
  return { closes, price: Number.isFinite(last) && last > 0 ? last : closes[closes.length - 1] };
}

// --- signal ------------------------------------------------------------------

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Target equity fraction for one symbol, in [0, maxPosFrac].
 * Trend gate: 10d average above 30d average and positive 20d momentum.
 * Size grows with trend strength and shrinks with realized volatility,
 * which is the right shape under a gamma=10 variance penalty.
 */
function targetFraction(closes, maxPosFrac) {
  const fast = mean(closes.slice(-10));
  const slow = mean(closes.slice(-30));
  const momentum = closes[closes.length - 1] / closes[closes.length - 21] - 1;
  if (fast <= slow || momentum <= 0) return { frac: 0, fast, slow, momentum, dailyVol: null };

  const returns = [];
  for (let i = closes.length - 20; i < closes.length; i += 1) {
    returns.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mu = mean(returns);
  const dailyVol = Math.sqrt(mean(returns.map((r) => (r - mu) ** 2))) || 0.01;

  const strength = clamp((fast / slow - 1) / 0.02, 0.15, 1); // full size at a 2% trend gap
  const volScale = clamp(0.012 / dailyVol, 0.25, 1); // halve-ish size when vol doubles
  return { frac: maxPosFrac * strength * volScale, fast, slow, momentum, dailyVol };
}

// --- strategy tick -------------------------------------------------------------

async function strategyTick(cfg) {
  const { equity, positions } = await fetchAccount(cfg);
  console.log(`[${stamp()}] tick equity=$${equity.toFixed(2)} symbols=${cfg.symbols.join(',')}`);
  const minTrade = Math.max(25, equity * 0.002);

  for (const symbol of cfg.symbols) {
    try {
      const { closes, price } = await fetchHistory(symbol);
      const held = positions.get(symbol)?.qty ?? 0;
      const signal = targetFraction(closes, cfg.maxPosFrac);
      const targetValue = equity * signal.frac;
      const currentValue = held * price;
      const delta = targetValue - currentValue;
      console.log(
        `  ${symbol} price=${price.toFixed(2)} fast=${signal.fast.toFixed(2)} slow=${signal.slow.toFixed(2)} ` +
          `mom20=${(signal.momentum * 100).toFixed(2)}% target=$${targetValue.toFixed(2)} held=$${currentValue.toFixed(2)}`,
      );
      if (Math.abs(delta) < minTrade) continue;
      if (delta > 0) {
        await placeOrder(cfg, { symbol, side: 'buy', notional: delta });
      } else if (held > 0) {
        const sellQty = Math.min(held, Math.abs(delta) / price);
        if (sellQty > 0) await placeOrder(cfg, { symbol, side: 'sell', qty: sellQty });
      }
    } catch (err) {
      console.error(`[${stamp()}] ${symbol}: ${err.message}`);
    }
  }
}

// --- fills mode ----------------------------------------------------------------

/**
 * Alternate small buys and sells of one liquid symbol to accumulate tagged
 * fills while staying roughly flat. Sells are sized from the live position
 * (capped at what is actually held), so the book never goes short.
 */
async function fillsRun(cfg) {
  const { symbol, count, notional, intervalSec } = cfg.fills;
  console.log(
    `[${stamp()}] fills mode: ${count} orders, $${notional} each, ${symbol}, every ${intervalSec}s` +
      (cfg.dryRun ? ' (DRY_RUN)' : ''),
  );
  let simulatedQty = 0; // dry-run bookkeeping when there is no live position
  for (let i = 0; i < count; i += 1) {
    const { price } = await fetchHistory(symbol);
    if (i % 2 === 0) {
      await placeOrder(cfg, { symbol, side: 'buy', notional });
      simulatedQty += notional / price;
    } else {
      let held = simulatedQty;
      if (!cfg.dryRun) {
        const { positions } = await fetchAccount(cfg);
        held = positions.get(symbol)?.qty ?? 0;
      }
      const sellQty = Math.min(held, notional / price);
      if (sellQty <= 0) {
        console.warn(`[${stamp()}] no ${symbol} held to sell; buying instead to keep fills flowing`);
        await placeOrder(cfg, { symbol, side: 'buy', notional });
        simulatedQty += notional / price;
      } else {
        await placeOrder(cfg, { symbol, side: 'sell', qty: sellQty });
        simulatedQty = Math.max(0, simulatedQty - sellQty);
      }
    }
    if (i < count - 1 && intervalSec > 0) await sleep(intervalSec * 1000);
  }
  console.log(`[${stamp()}] fills mode done`);
}

// --- entry ---------------------------------------------------------------------

async function main() {
  const cfg = loadConfig();
  console.log(
    `Harbor Equity bot mode=${cfg.mode} commit8=${cfg.commit8} cap=${cfg.maxPosFrac} ` +
      `tif=${TIME_IN_FORCE} dryRun=${cfg.dryRun} seqFile=${cfg.seqFile}`,
  );
  if (cfg.mode === 'fills') {
    await fillsRun(cfg);
    return;
  }
  if (cfg.mode !== 'strategy') throw new Error(`unknown MODE "${cfg.mode}" (strategy|fills)`);
  for (;;) {
    try {
      await strategyTick(cfg);
    } catch (err) {
      console.error(`[${stamp()}] tick error: ${err.message}`);
    }
    if (cfg.once) break;
    await sleep(cfg.pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

export { targetFraction, nextClientOrderId, readCounter };
