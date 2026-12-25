// Hourly SOL/USDC paper bot: SOL regime switch with a dip-buying ladder.
//
// The universe is the make.fun solana-bars-1h set, but the strategy is
// organised around SOL. When SOL is in an uptrend (price above its 36h
// exponential average, 12h average above the 36h), the bot runs risk-on:
// SOL and JITOSOL at the weight cap, a WETH leg, and the strongest
// remaining alt by 12h/24h momentum when that alt is actually rising.
// When SOL is not in an uptrend, the bot does not chase; it buys dips in
// size only when SOL looks washed out (low 14h RSI or a deep drawdown
// from its 24h high), smaller dips in smaller size, and otherwise keeps
// just a small WETH/SOL toehold. Decisions are revisited every three
// scored hourly bars, with a no-trade band so fees do not eat the edge.
// A per-position stop sits underneath both regimes.
//
// Protocol: agent-fun/bars-replay/v1, newline-delimited JSON on stdin
// (hello, batch per bar, done) and one reply per batch on stdout.
// Orders decided on a bar fill at the next bar's open. No clock, no
// environment, no randomness: identical bars give identical replies.

import { createInterface } from 'node:readline';

type U64 = string;

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Position {
  symbol: string;
  qty: U64;
  cost_quote_units: U64;
}

interface Account {
  cash_quote_units: U64;
  positions: Position[];
  equity_quote_units: U64;
}

interface Bar {
  symbol: string;
  t: number;
  o: U64;
  h: U64;
  l: U64;
  c: U64;
  v: U64 | null;
  o_depth: U64[];
  c_depth: U64[];
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  latency_bars: number;
  warmup_bars?: number;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}

type Order =
  | {
      side: 'buy';
      client_id: string;
      symbol: string;
      notional_quote_units: U64;
      max_slippage_bps: number;
    }
  | {
      side: 'sell';
      client_id: string;
      symbol: string;
      qty: U64;
      max_slippage_bps: number;
    };

// ---- strategy constants -------------------------------------------------
const REBALANCE_EVERY = 3; // scored bars between regime checks
const CORE_WEIGHT = 0.245; // SOL / JITOSOL / alt leg when risk-on
const WETH_RISK_ON = 0.2;
const DIP_DEEP_WEIGHT = 0.18; // per leg on a washed-out dip
const DIP_SHALLOW_WEIGHT = 0.1;
const DIP_SHALLOW_WETH = 0.12;
const TOEHOLD_WETH = 0.08;
const TOEHOLD_SOL = 0.05;
const BAND_FRACTION = 0.02; // ignore target gaps under 2% of equity
const FINE_BAND_FRACTION = 0.005; // tighter band late, to keep trading
const STOP_LOSS = 0.07; // sell a position down 7% from its cost
const MAX_SLIPPAGE_BPS = 250; // refuse fills moved more than 2.5%

// ---- state ---------------------------------------------------------------
let hello: Hello | null = null;
const symbolInfo = new Map<string, HelloSymbol>();
const closes = new Map<string, number[]>();
const latestClose = new Map<string, bigint>();
let account: Account | null = null;
let ordersSent = 0;
let orderCounter = 0;

function priceOf(bar: Bar): number {
  const info = symbolInfo.get(bar.symbol);
  const scale = info === undefined ? 0 : info.price_scale;
  return Number(bar.c) / 10 ** scale;
}

function positionValue(symbol: string, qty: bigint): bigint {
  const info = symbolInfo.get(symbol);
  const close = latestClose.get(symbol);
  if (info === undefined || close === undefined || hello === null) return 0n;
  const numerator = qty * close * 10n ** BigInt(hello.capital.quote_scale);
  const denominator = 10n ** BigInt(info.qty_scale + info.price_scale);
  return numerator / denominator;
}

function heldPositions(): Map<string, Position> {
  const held = new Map<string, Position>();
  if (account !== null) {
    for (const position of account.positions) held.set(position.symbol, position);
  }
  return held;
}

// ---- indicators ----------------------------------------------------------
function ema(values: number[], span: number): number {
  const usable = values.slice(-Math.max(span * 4, span));
  const k = 2 / (Math.min(span, usable.length) + 1);
  let average = usable[0];
  for (const value of usable) average = value * k + average * (1 - k);
  return average;
}

function trailingReturn(values: number[], hours: number): number {
  const back = Math.min(hours, values.length - 1);
  if (back <= 0) return 0;
  const past = values[values.length - 1 - back];
  if (past <= 0) return 0;
  return values[values.length - 1] / past - 1;
}

// Simple (Cutler) RSI over the last `hours` hourly closes.
function rsi(values: number[], hours: number): number {
  if (values.length <= hours) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = values.length - hours; i < values.length; i += 1) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return 100;
  if (gains === 0) return 0;
  return 100 - 100 / (1 + gains / losses);
}

function drawdownFromHigh(values: number[], hours: number): number {
  const window = values.slice(-hours);
  if (window.length === 0) return 0;
  const high = Math.max(...window);
  const last = window[window.length - 1];
  if (high <= 0) return 0;
  return 1 - last / high;
}

function solIsRiskOn(sol: number[]): boolean {
  // The 36h average needs its 37 closes (warm-up bars count) before a
  // risk-on reading means anything; until then the dip ladder governs.
  if (sol.length < 37) return false;
  const fast = ema(sol, 12);
  const slow = ema(sol, 36);
  const last = sol[sol.length - 1];
  return last > slow && fast > slow;
}

// Strongest alt outside the core legs, by blended 12h/24h momentum.
// Ties break on symbol name so the choice is deterministic.
function strongestAlt(): string | null {
  let best: string | null = null;
  let bestScore = 0;
  for (const symbol of [...symbolInfo.keys()].sort()) {
    if (symbol === 'SOL' || symbol === 'JITOSOL' || symbol === 'WETH') continue;
    const values = closes.get(symbol) ?? [];
    if (values.length < 13) continue;
    const score = 0.6 * trailingReturn(values, 12) + 0.4 * trailingReturn(values, 24);
    if (score > bestScore) {
      bestScore = score;
      best = symbol;
    }
  }
  return best;
}

// Target weights as fractions of equity for the current regime. Only
// symbols the hello actually listed are ever targeted.
function targetWeights(): Map<string, number> {
  const targets = new Map<string, number>();
  const put = (symbol: string, weight: number): void => {
    if (symbolInfo.has(symbol)) targets.set(symbol, weight);
  };
  const sol = closes.get('SOL') ?? [];

  if (solIsRiskOn(sol)) {
    put('SOL', CORE_WEIGHT);
    put('JITOSOL', CORE_WEIGHT);
    put('WETH', WETH_RISK_ON);
    const alt = strongestAlt();
    if (alt !== null) {
      const altValues = closes.get(alt) ?? [];
      if (trailingReturn(altValues, 12) > 0) put(alt, CORE_WEIGHT);
    }
    return targets;
  }

  const solRsi = rsi(sol, 14);
  const solDrawdown = drawdownFromHigh(sol, 24);
  if (solRsi < 38 || solDrawdown > 0.05) {
    // Washed out: buy the dip in real size across the liquid legs.
    put('SOL', DIP_DEEP_WEIGHT);
    put('JITOSOL', DIP_DEEP_WEIGHT);
    put('WETH', DIP_DEEP_WEIGHT);
  } else if (solRsi < 45 || solDrawdown > 0.03) {
    put('SOL', DIP_SHALLOW_WEIGHT);
    put('JITOSOL', DIP_SHALLOW_WEIGHT);
    put('WETH', DIP_SHALLOW_WETH);
  } else {
    // No trend, no dip: keep a toehold and mostly cash.
    put('WETH', TOEHOLD_WETH);
    put('SOL', TOEHOLD_SOL);
  }
  return targets;
}

// ---- order construction --------------------------------------------------
function nextClientId(): string {
  orderCounter += 1;
  return `l${orderCounter}`;
}

function ordersForTargets(
  targets: Map<string, number>,
  bandFraction: number,
): Order[] {
  if (hello === null || account === null) return [];
  const equity = BigInt(account.equity_quote_units);
  const cash = BigInt(account.cash_quote_units);
  if (equity <= 0n) return [];
  const band = (equity * BigInt(Math.round(bandFraction * 10000))) / 10000n;
  const minNotional = BigInt(hello.fees.min_notional_quote_units);
  const held = heldPositions();
  const orders: Order[] = [];
  const symbols = new Set<string>([...targets.keys(), ...held.keys()]);

  // Sells first. Sale proceeds cannot fund buys in the same reply, so
  // buys are sized against the cash already in the account.
  for (const symbol of [...symbols].sort()) {
    const position = held.get(symbol);
    if (position === undefined) continue;
    const qty = BigInt(position.qty);
    if (qty <= 0n) continue;
    const value = positionValue(symbol, qty);
    const targetValue =
      (equity * BigInt(Math.round((targets.get(symbol) ?? 0) * 10000))) / 10000n;
    if (value <= targetValue + band) continue;
    let sellQty: bigint;
    if (targetValue === 0n || value === 0n) {
      sellQty = qty;
    } else {
      sellQty = (qty * (value - targetValue)) / value;
      if (sellQty <= 0n) sellQty = 1n;
      if (sellQty > qty) sellQty = qty;
    }
    orders.push({
      side: 'sell',
      client_id: nextClientId(),
      symbol,
      qty: sellQty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  let cashLeft = (cash * 995n) / 1000n;
  for (const symbol of [...symbols].sort()) {
    const targetWeight = targets.get(symbol) ?? 0;
    if (targetWeight <= 0) continue;
    const position = held.get(symbol);
    const value =
      position === undefined ? 0n : positionValue(symbol, BigInt(position.qty));
    const targetValue =
      (equity * BigInt(Math.round(targetWeight * 10000))) / 10000n;
    if (targetValue <= value + band) continue;
    let spend = targetValue - value;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional || spend <= band / 2n) continue;
    orders.push({
      side: 'buy',
      client_id: nextClientId(),
      symbol,
      notional_quote_units: spend.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
  }

  const trimmed = orders.slice(0, hello.caps.max_orders_per_bar);
  ordersSent += trimmed.length;
  return trimmed;
}

function stopLossOrders(): Order[] {
  if (account === null) return [];
  const orders: Order[] = [];
  for (const position of account.positions) {
    const qty = BigInt(position.qty);
    const cost = BigInt(position.cost_quote_units);
    if (qty <= 0n || cost <= 0n) continue;
    const value = positionValue(position.symbol, qty);
    const floor = (cost * BigInt(Math.round((1 - STOP_LOSS) * 10000))) / 10000n;
    if (value < floor) {
      orders.push({
        side: 'sell',
        client_id: nextClientId(),
        symbol: position.symbol,
        qty: qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  ordersSent += orders.length;
  return orders;
}

function decide(batch: Batch): Order[] {
  if (hello === null || account === null) return [];
  const warmup = hello.warmup_bars ?? 0;
  const scoredBar = batch.seq - warmup;
  if (scoredBar < 0) return []; // warm-up bars only build history

  const stops = stopLossOrders();
  if (stops.length > 0) return stops;
  if (scoredBar % REBALANCE_EVERY !== 0) return [];

  const targets = targetWeights();
  if (targets.size === 0) return []; // universe missing core legs: stay in cash
  // Late in the window with few orders sent, use a finer band so the
  // bot keeps participating instead of drifting untouched.
  const band =
    scoredBar >= 40 && ordersSent < 10 ? FINE_BAND_FRACTION : BAND_FRACTION;
  return ordersForTargets(targets, band);
}

// ---- wire loop -------------------------------------------------------------
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on('line', (line: string) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  const message = JSON.parse(trimmed) as { type?: string };
  if (message.type === 'hello') {
    hello = message as unknown as Hello;
    for (const symbol of hello.symbols) {
      symbolInfo.set(symbol.symbol, symbol);
      closes.set(symbol.symbol, []);
    }
    return;
  }
  if (message.type === 'batch') {
    const batch = message as unknown as Batch;
    for (const bar of batch.bars) {
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      closes.get(bar.symbol)?.push(priceOf(bar));
      latestClose.set(bar.symbol, BigInt(bar.c));
    }
    account = batch.account;
    const orders = decide(batch);
    process.stdout.write(
      `${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`,
    );
    return;
  }
  // 'done' needs no reply; remaining positions are flattened by the house.
});
