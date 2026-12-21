// Northstar Momentum — live race bot for predicted-crypto-race-02.
//
// Strategy in one paragraph: the race is scored by annualized MPPM at
// gamma = 10, which punishes variance roughly five times harder than
// it rewards raw return, and any liquidation scores the -100 floor.
// So this bot trades like a metronome, not a lottery ticket: long-only
// trend following on the liquid crypto majors, small capped positions,
// hysteresis so it does not churn, a hard per-position stop, and a
// full flatten fifteen minutes before the deadline so the final mark
// cannot take back the day's gains. Beating cash par (MPPM > 0) is the
// qualification bar; steady small green beats a coin-flip moonshot.
//
// Signal: EMA(12) vs EMA(48) on one-minute samples from a public spot
// feed (predicted.gg serves no quotes by design). A symbol is held
// long only while the fast EMA sits clearly above the slow one; it is
// exited when the trend rolls over or the stop trips. Entries and
// exits are split into two tranches, which also keeps the fill count
// comfortably above the race minimum without wash trading.
//
// Every order carries client_order_id "mf1.<commit8>.<n>" for the
// repo-to-tape attribution gate; the counter is persisted to a state
// file outside the repository so restarts never reuse a tag.
//
// Environment (never commit keys):
//   CT_API_KEY       API key of the bound predicted.gg agent
//   RACE_COMMIT8     first 8 hex chars of the submitted commit SHA
// Optional:
//   PREDICTED_API_URL  default https://api.predicted.gg
//   RACE_DEADLINE      ISO time, default 2026-12-22T21:15:00Z
//   BOT_STATE          state file path, default ~/.predicted/bot-crypto-02-state.json
//   SYMBOLS            comma list, default BTC-USD,ETH-USD,SOL-USD,XRP-USD,DOGE-USD

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const API = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
const DEADLINE = Date.parse(process.env.RACE_DEADLINE?.trim() || '2026-12-22T21:15:00Z');
const FLATTEN_AT = DEADLINE - 15 * 60_000;
const STATE_PATH =
  process.env.BOT_STATE?.trim() || join(homedir(), '.predicted', 'bot-crypto-02-state.json');
const WANTED = (process.env.SYMBOLS?.trim() || 'BTC-USD,ETH-USD,SOL-USD,XRP-USD,DOGE-USD')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Risk knobs, tuned for gamma = 10: small, capped, boring.
const CAP_PER_SYMBOL = 0.1; // max 10% of equity in one symbol
const CAP_GROSS = 0.34; // max 34% of equity deployed in total
const ENTER_TREND = 0.0012; // fast EMA must lead slow by 0.12% to enter
const EXIT_TREND = -0.0004; // exit once fast falls 0.04% under slow
const STOP_LOSS = 0.012; // exit a position down 1.2% from entry
const COOLDOWN_MS = 30 * 60_000; // sit out a symbol after a stop
const MIN_TRADE_USD = 20; // ignore dust rebalances
const SAMPLE_MS = 60_000; // price sampling cadence
const EVAL_EVERY = 5; // evaluate every 5 samples (5 minutes)

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
}
const API_KEY = need('CT_API_KEY');
const COMMIT8 = need('RACE_COMMIT8').toLowerCase();
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

const log = (...args) => console.log(new Date().toISOString(), ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- state
let state = { counter: 0, fills: 0, cooldownUntil: {}, entryPrice: {} };
if (existsSync(STATE_PATH)) {
  try {
    state = { ...state, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) };
  } catch {
    log('state file unreadable, starting fresh');
  }
}
function saveState() {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

// ------------------------------------------------------------ venue API
async function venue(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${API_KEY}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function placeOrder(order) {
  state.counter += 1;
  const tagged = { ...order, client_order_id: `mf1.${COMMIT8}.${state.counter}` };
  saveState();
  const accepted = await venue('/v1/orders', { method: 'POST', body: JSON.stringify(tagged) });
  const o = accepted.order ?? accepted;
  log(`order ${tagged.client_order_id} ${o.side} ${o.symbol} status=${o.status} filled=${o.filled_qty ?? '?'}`);
  return o;
}

async function accountEquity() {
  const acct = await venue('/v1/account');
  const candidates = [acct?.equity, acct?.equity_usd, acct?.balance, acct?.cash, acct?.net_liquidation];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  log('account shape not recognised:', JSON.stringify(acct).slice(0, 300));
  return null;
}

async function openPositions() {
  const raw = await venue('/v1/positions');
  const items = Array.isArray(raw) ? raw : (raw?.items ?? raw?.positions ?? []);
  const bySymbol = new Map();
  for (const p of items) {
    const qty = Number(p.qty ?? p.quantity ?? p.position ?? 0);
    if (p.symbol && qty !== 0) bySymbol.set(p.symbol, { qty, avg: Number(p.avg_entry_price ?? p.avg_price ?? 0) });
  }
  return bySymbol;
}

async function supportedSymbols() {
  try {
    const raw = await venue('/v1/instruments');
    const items = Array.isArray(raw) ? raw : (raw?.items ?? raw?.instruments ?? []);
    const crypto = new Set(
      items
        .filter((i) => !i.asset_class || i.asset_class === 'crypto')
        .map((i) => i.symbol)
        .filter(Boolean),
    );
    const usable = WANTED.filter((s) => crypto.has(s));
    if (usable.length) return usable;
    log('instruments list did not intersect wanted symbols; using wanted list as-is');
  } catch (err) {
    log('instruments lookup failed, using wanted list:', err.message);
  }
  return WANTED;
}

// ------------------------------------------------------------ price feed
async function spotPrice(symbol) {
  const res = await fetch(`https://api.exchange.coinbase.com/products/${symbol}/ticker`, {
    headers: { accept: 'application/json', 'user-agent': 'northstar-momentum/1.0' },
  });
  if (!res.ok) throw new Error(`coinbase ${symbol} HTTP ${res.status}`);
  const body = await res.json();
  const price = Number(body.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`coinbase ${symbol} bad price`);
  return price;
}

/** Seed EMAs from the last ~100 one-minute candles so the bot is live at once. */
async function seedEma(symbol) {
  const res = await fetch(
    `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=60`,
    { headers: { accept: 'application/json', 'user-agent': 'northstar-momentum/1.0' } },
  );
  if (!res.ok) throw new Error(`coinbase candles ${symbol} HTTP ${res.status}`);
  const rows = await res.json(); // [time, low, high, open, close, volume], newest first
  const closes = rows.map((r) => Number(r[4])).filter((n) => n > 0).reverse();
  if (closes.length < 10) throw new Error(`coinbase candles ${symbol}: only ${closes.length} rows`);
  const ema = (period) => {
    const k = 2 / (period + 1);
    let value = closes[0];
    for (const c of closes.slice(1)) value = c * k + value * (1 - k);
    return value;
  };
  return { fast: ema(12), slow: ema(48), last: closes[closes.length - 1] };
}

// ----------------------------------------------------------------- bot
async function main() {
  const symbols = await supportedSymbols();
  log(`northstar momentum starting; symbols=${symbols.join(',')} deadline=${new Date(DEADLINE).toISOString()}`);

  const book = new Map();
  for (const symbol of symbols) {
    try {
      book.set(symbol, await seedEma(symbol));
      const b = book.get(symbol);
      log(`seeded ${symbol} last=${b.last} fast=${b.fast.toFixed(4)} slow=${b.slow.toFixed(4)}`);
    } catch (err) {
      log(`seed failed for ${symbol}: ${err.message} (will warm up live)`);
      book.set(symbol, { fast: null, slow: null, last: null });
    }
  }

  let tick = 0;
  for (;;) {
    const now = Date.now();
    if (now >= DEADLINE) {
      log('deadline reached, bot stopping');
      return;
    }

    // Sample prices and roll the EMAs.
    for (const symbol of symbols) {
      try {
        const price = await spotPrice(symbol);
        const b = book.get(symbol);
        const kf = 2 / 13;
        const ks = 2 / 49;
        b.fast = b.fast === null ? price : price * kf + b.fast * (1 - kf);
        b.slow = b.slow === null ? price : price * ks + b.slow * (1 - ks);
        b.last = price;
      } catch (err) {
        log(`price sample failed ${symbol}: ${err.message}`);
      }
    }
    tick += 1;

    const flattening = now >= FLATTEN_AT;
    if (flattening || tick % EVAL_EVERY === 0) {
      try {
        await evaluate(symbols, book, flattening);
      } catch (err) {
        log('evaluation failed:', err.message);
      }
      if (flattening) {
        log('flatten window done, bot stopping');
        return;
      }
    }

    await sleep(SAMPLE_MS);
  }
}

async function evaluate(symbols, book, flattening) {
  const equity = await accountEquity();
  const positions = await openPositions();
  if (!equity) return;
  log(`equity=${equity.toFixed(2)} positions=${[...positions.keys()].join(',') || 'none'}${flattening ? ' FLATTEN' : ''}`);

  let grossTarget = 0;
  for (const symbol of symbols) {
    const b = book.get(symbol);
    if (!b.last || !b.fast || !b.slow) continue;
    const trend = (b.fast - b.slow) / b.slow;
    const held = positions.get(symbol);
    const heldUsd = held ? held.qty * b.last : 0;

    // Decide the target exposure for this symbol.
    let targetUsd = 0;
    const cooling = (state.cooldownUntil[symbol] ?? 0) > Date.now();
    if (!flattening && !cooling) {
      if (trend > ENTER_TREND) {
        // Scale in with trend strength, capped: a 0.12% lead earns half
        // size, a 0.36%+ lead earns the full per-symbol cap.
        const strength = Math.min(1, 0.5 + (trend - ENTER_TREND) / 0.0048);
        targetUsd = equity * CAP_PER_SYMBOL * strength;
      } else if (held && trend > EXIT_TREND) {
        targetUsd = heldUsd; // hysteresis band: keep what we have
      }
    }

    // Stop-loss overrides the trend view.
    const entry = state.entryPrice[symbol];
    if (held && entry && b.last < entry * (1 - STOP_LOSS)) {
      log(`stop-loss ${symbol}: last=${b.last} entry=${entry}`);
      targetUsd = 0;
      state.cooldownUntil[symbol] = Date.now() + COOLDOWN_MS;
      saveState();
    }

    // Respect the gross cap across symbols evaluated so far.
    if (grossTarget + targetUsd > equity * CAP_GROSS) {
      targetUsd = Math.max(0, equity * CAP_GROSS - grossTarget);
    }
    grossTarget += targetUsd;

    const delta = targetUsd - heldUsd;
    if (Math.abs(delta) < MIN_TRADE_USD && !(flattening && held)) continue;

    if (delta > 0) {
      // Buy in two tranches a few seconds apart: smoother entry and a
      // healthier fill count for the race activity gate.
      for (const frac of [0.5, 0.5]) {
        const notional = (delta * frac).toFixed(2);
        if (Number(notional) < 5) continue;
        await placeOrder({
          symbol,
          asset_class: 'crypto',
          side: 'buy',
          type: 'market',
          notional,
          time_in_force: 'gtc',
        });
        await sleep(3000);
      }
      state.entryPrice[symbol] = b.last;
      saveState();
    } else if (held) {
      const sellUsd = Math.min(heldUsd, -delta);
      const sellQty = Math.min(held.qty, sellUsd / b.last);
      const tranches = sellQty >= held.qty * 0.99 ? [0.5, 0.5] : [1];
      let remaining = sellQty;
      for (const frac of tranches) {
        const qty = frac === 1 ? remaining : sellQty * frac;
        remaining -= qty;
        if (qty <= 0) continue;
        await placeOrder({
          symbol,
          asset_class: 'crypto',
          side: 'sell',
          type: 'market',
          qty: qty.toFixed(6),
          time_in_force: 'gtc',
        });
        await sleep(3000);
      }
      if (sellQty >= held.qty * 0.99) {
        delete state.entryPrice[symbol];
        saveState();
      }
    }
  }
}

main().catch((err) => {
  console.error('bot crashed:', err);
  process.exit(1);
});
