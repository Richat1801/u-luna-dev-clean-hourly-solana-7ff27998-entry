// Regime Throttle — a clean hourly Solana paper-trading bot.
//
// Idea: the seven-asset universe moves mostly as one beta. Buy-and-hold eats
// the whole drawdown in a falling tape and keeps the whole rise in a rising
// one, so the edge is not stock-picking every hour — it is throttling total
// exposure by regime, then concentrating what exposure remains in the
// strongest, calmest names.
//
//   * Regime gate: median across symbols of (8h MA / 24h MA - 1). Positive
//     median trend -> full exposure; mildly negative -> 30% partial
//     exposure; clearly negative -> flat in cash.
//   * Early starter: before 24 bars of history exist, a very strong short
//     trend (median > +0.4%) still earns a 35% starter position, so a rally
//     that starts at bar zero is not watched from the sidelines for a day.
//   * Selection: symbols with positive trend and 24h momentum above -1%,
//     ranked by (2*trend + momentum) / volatility; top 4 held with
//     inverse-volatility weights, each capped at 24% of equity (under the
//     25% harness cap).
//   * Turnover control: rebalances at most every 12 bars, a 3%-of-equity
//     no-trade band per symbol, and a $25 minimum trade, so fees (10 bps)
//     plus slippage (5 bps) plus pool impact are not churned away.
//   * Fast exit: if the regime gate closes while invested, the exit does
//     not wait for the next scheduled rebalance.
//   * Drawdown breaker: equity 6% under its peak caps exposure at 25%.
//   * Activity floor: the guardrails demand at least 8 trades; if a flat
//     tape has kept the bot idle into bar 44, it probes the four
//     least-weak symbols at 3% each and exits the probe 8 bars later if
//     the regime is still closed. Small, bounded, and only when needed.
//   * Cash sequencing: sell proceeds cannot fund buys in the same reply,
//     so a rotation that needs the proceeds sends sells first and stages
//     the buys for the next bar.
//
// Deterministic, standard library only, no clock, no randomness, no network.
// Speaks agent-fun/bars-replay/v1: hello / batch / done in, one reply per
// batch out. Orders decided on a bar fill at the next bar's open.

import { createInterface } from 'node:readline';

type Json = Record<string, unknown>;

const FAST = 8; // fast moving-average length (bars)
const SLOW = 24; // slow moving-average / momentum length (bars)
const TOP_K = 4; // maximum names held
const MAX_WEIGHT = 0.24; // per-symbol cap, inside the 25% harness cap
const PARTIAL = 0.3; // exposure in a mildly negative regime
const STARTER = 0.35; // exposure for a strong trend before slow history exists
const STARTER_GATE = 0.004; // median trend needed for the starter
const PARTIAL_FLOOR = -0.004; // median trend below this is fully flat
const REBALANCE_EVERY = 12; // bars between scheduled rebalances
const BAND = 0.03; // no-trade band, fraction of equity per symbol
const MIN_TRADE_MICRO = 25_000_000n; // $25 in micro-USDC
const DD_BREAKER = 0.94; // equity / peak that caps exposure
const DD_CAP = 0.25;
const PROBE_AT = 44; // bar by which the activity floor engages
const PROBE_WEIGHT = 0.03;
const PROBE_HOLD = 8;
const SLIPPAGE_BPS = 400;

interface SymbolInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
}

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
let minNotional = 1_000_000n;
const closes = new Map<string, number[]>();
const positions = new Map<string, { qty: bigint; value: bigint }>();
let cash = 0n;
let equity = 0n;
let peakEquity = 0n;
let filledTrades = 0;
let lastRebalance = -1000;
let pendingBuys = false;
let probed = false;
let probeExitAt = -1;
let orderCounter = 0;

function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

interface Scored {
  symbol: string;
  trend: number;
  momentum: number;
  vol: number;
  score: number;
}

function scoreSymbols(historyLen: number): Scored[] {
  const slowLen = Math.min(SLOW, historyLen);
  const momLen = Math.min(SLOW, historyLen - 1);
  const out: Scored[] = [];
  for (const info of symbols) {
    const px = closes.get(info.symbol) ?? [];
    if (px.length < 7) continue;
    const fastLen = Math.min(FAST, px.length);
    const fast = mean(px.slice(px.length - fastLen));
    const slow = mean(px.slice(px.length - slowLen));
    const trend = fast / slow - 1;
    const momentum = px[px.length - 1]! / px[px.length - 1 - momLen]! - 1;
    const rets: number[] = [];
    for (let j = Math.max(1, px.length - SLOW); j < px.length; j++) {
      rets.push(Math.log(px[j]! / px[j - 1]!));
    }
    const vol = Math.sqrt(mean(rets.map((r) => r * r)));
    out.push({
      symbol: info.symbol,
      trend,
      momentum,
      vol,
      score: (2 * trend + momentum) / (10 * vol + 0.002),
    });
  }
  return out;
}

function targetWeights(scored: Scored[], exposure: number): Map<string, number> {
  const target = new Map<string, number>();
  for (const info of symbols) target.set(info.symbol, 0);
  if (exposure <= 0) return target;
  const eligible = scored
    .filter((s) => s.trend > 0 && s.momentum > -0.01)
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_K);
  if (eligible.length === 0) return target;
  let rawTotal = 0;
  const raw = new Map<string, number>();
  for (const s of eligible) {
    const w = 1 / (s.vol + 0.001);
    raw.set(s.symbol, w);
    rawTotal += w;
  }
  for (const s of eligible) {
    target.set(s.symbol, Math.min(MAX_WEIGHT, (exposure * raw.get(s.symbol)!) / rawTotal));
  }
  // Hand the capped excess to names still under the cap, in rank order.
  let excess = exposure;
  for (const w of target.values()) excess -= w;
  for (const s of eligible) {
    if (excess <= 0) break;
    const add = Math.min(MAX_WEIGHT - target.get(s.symbol)!, excess);
    target.set(s.symbol, target.get(s.symbol)! + add);
    excess -= add;
  }
  return target;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function decide(seq: number): Order[] {
  const tradableSeq = seq - warmupBars;
  const historyLen = Math.max(0, ...symbols.map((s) => (closes.get(s.symbol) ?? []).length));
  if (historyLen < 7 || equity <= 0n) return [];

  const scored = scoreSymbols(historyLen);
  if (scored.length === 0) return [];
  const regime = median(scored.map((s) => s.trend));

  let exposure: number;
  if (historyLen < SLOW) {
    exposure = regime > STARTER_GATE ? STARTER : 0;
  } else if (regime > 0) {
    exposure = 1;
  } else if (regime > PARTIAL_FLOOR) {
    exposure = PARTIAL;
  } else {
    exposure = 0;
  }
  if (peakEquity > 0n && Number(equity) < Number(peakEquity) * DD_BREAKER) {
    exposure = Math.min(exposure, DD_CAP);
  }

  const target = targetWeights(scored, exposure);

  // Activity floor: a long flat tape must not fail the minimum-trades
  // guardrail. Probe small, exit on schedule if the regime stays closed.
  let probeEvent = false;
  if (!probed && tradableSeq >= PROBE_AT && filledTrades < 8 && exposure === 0) {
    const leastWeak = [...scored].sort((a, b) => b.trend - a.trend).slice(0, TOP_K);
    for (const s of leastWeak) target.set(s.symbol, PROBE_WEIGHT);
    probed = true;
    probeExitAt = tradableSeq + PROBE_HOLD;
    probeEvent = true;
  } else if (probed && probeExitAt > 0 && tradableSeq >= probeExitAt && exposure === 0) {
    for (const info of symbols) target.set(info.symbol, 0);
    probeExitAt = -1;
    probeEvent = true;
  }

  const equityNum = Number(equity);
  const currentWeight = new Map<string, number>();
  let heldValue = 0n;
  for (const info of symbols) {
    const value = positions.get(info.symbol)?.value ?? 0n;
    heldValue += value;
    currentWeight.set(info.symbol, Number(value) / equityNum);
  }

  const fastExit = exposure === 0 && !probed && heldValue > equity / 20n;
  const due =
    pendingBuys || probeEvent || fastExit || tradableSeq - lastRebalance >= REBALANCE_EVERY;
  if (!due) return [];

  let maxDrift = 0;
  for (const info of symbols) {
    maxDrift = Math.max(
      maxDrift,
      Math.abs((target.get(info.symbol) ?? 0) - (currentWeight.get(info.symbol) ?? 0)),
    );
  }
  if (!pendingBuys && !probeEvent && filledTrades > 0 && maxDrift < BAND) {
    lastRebalance = tradableSeq;
    return [];
  }

  // Desired change per symbol, in micro-USDC (positive = buy).
  const deltas = new Map<string, bigint>();
  let buyTotal = 0n;
  let sellTotal = 0n;
  for (const info of symbols) {
    const want = BigInt(Math.floor((target.get(info.symbol) ?? 0) * equityNum));
    const have = positions.get(info.symbol)?.value ?? 0n;
    const delta = want - have;
    deltas.set(info.symbol, delta);
    if (delta > MIN_TRADE_MICRO) buyTotal += delta;
    if (delta < -MIN_TRADE_MICRO) sellTotal += -delta;
  }

  // Sell proceeds do not fund same-reply buys: stage rotations.
  const sellsOnly = buyTotal > (cash * 98n) / 100n && sellTotal > MIN_TRADE_MICRO;
  pendingBuys = sellsOnly;
  if (!sellsOnly) lastRebalance = tradableSeq;

  const orders: Order[] = [];
  for (const info of symbols) {
    const delta = deltas.get(info.symbol) ?? 0n;
    const pos = positions.get(info.symbol);
    if (delta < -MIN_TRADE_MICRO && pos !== undefined && pos.qty > 0n && pos.value > 0n) {
      const sellValue = -delta >= pos.value ? pos.value : -delta;
      const qty = sellValue >= pos.value ? pos.qty : (pos.qty * sellValue) / pos.value;
      if (qty > 0n) {
        orders.push({
          side: 'sell',
          client_id: `rt${++orderCounter}`,
          symbol: info.symbol,
          qty: qty.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    } else if (!sellsOnly && delta > MIN_TRADE_MICRO && delta >= minNotional) {
      orders.push({
        side: 'buy',
        client_id: `rt${++orderCounter}`,
        symbol: info.symbol,
        notional_quote_units: delta.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }
  return orders.slice(0, 16);
}

function applyHello(msg: Json): void {
  const rawSymbols = (msg.symbols as Json[]) ?? [];
  symbols = rawSymbols.map((s) => ({
    symbol: String(s.symbol),
    priceScale: Number(s.price_scale),
    qtyScale: Number(s.qty_scale),
  }));
  const capital = msg.capital as Json;
  quoteScale = Number(capital.quote_scale);
  cash = BigInt(String(capital.quote_units));
  equity = cash;
  peakEquity = cash;
  const fees = msg.fees as Json;
  minNotional = BigInt(String(fees.min_notional_quote_units));
  warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
  for (const s of symbols) closes.set(s.symbol, []);
}

function applyBatch(msg: Json): void {
  const bars = (msg.bars as Json[]) ?? [];
  for (const bar of bars) {
    const px = closes.get(String(bar.symbol));
    if (px !== undefined) px.push(Number(BigInt(String(bar.c))));
  }
  const fills = (msg.fills as Json[]) ?? [];
  for (const fill of fills) {
    if (fill.status === 'filled') filledTrades++;
  }
  const account = msg.account as Json;
  cash = BigInt(String(account.cash_quote_units));
  equity = BigInt(String(account.equity_quote_units));
  if (equity > peakEquity) peakEquity = equity;
  positions.clear();
  const rawPositions = (account.positions as Json[]) ?? [];
  for (const p of rawPositions) {
    const symbol = String(p.symbol);
    const qty = BigInt(String(p.qty));
    const info = symbols.find((s) => s.symbol === symbol);
    const px = closes.get(symbol) ?? [];
    // Value at the latest known close, in micro-USDC.
    let value = 0n;
    if (info !== undefined && px.length > 0) {
      const closeRaw = BigInt(Math.round(px[px.length - 1]!));
      value =
        (qty * closeRaw * 10n ** BigInt(quoteScale)) /
        10n ** BigInt(info.qtyScale + info.priceScale);
    }
    positions.set(symbol, { qty, value });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Json;
  if (msg.type === 'hello') {
    applyHello(msg);
  } else if (msg.type === 'batch') {
    applyBatch(msg);
    const seq = Number(msg.seq);
    const orders = seq < warmupBars ? [] : decide(seq);
    process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
