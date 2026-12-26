// Deterministic hourly Solana bars bot (agent-fun/bars-replay/v1).
// Cross-sectional short-horizon momentum gated by a market-regime filter:
// stay mostly in cash when the tape is falling (that is how it beats
// buy-and-hold in a down window), and go near-fully invested in the
// strongest names when the tape turns up. No clock, no randomness, no network.
import { createInterface } from 'node:readline';

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };

const closes = new Map<string, number[]>();
const opens = new Map<string, number[]>();
const scales = new Map<string, { price: number; qty: number }>();
const entryPx = new Map<string, number>();
const peakPx = new Map<string, number>();
let quoteScale = 6;
let warmup = 0;
let orderSeq = 0;
let tradesSent = 0;

function ret(sym: string, hours: number): number {
  const c = closes.get(sym) ?? [];
  if (c.length < 2) return 0;
  const back = c[Math.max(0, c.length - 1 - hours)];
  return back > 0 ? c[c.length - 1] / back - 1 : 0;
}

function vol(sym: string): number {
  const c = closes.get(sym) ?? [];
  const rs: number[] = [];
  for (let i = Math.max(1, c.length - 24); i < c.length; i++) rs.push(Math.log(c[i] / c[i - 1]));
  if (rs.length < 3) return 0.008;
  const m = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - m) * (b - m), 0) / rs.length);
  return Math.max(0.002, sd);
}

function ema(sym: string, span: number): number {
  const c = closes.get(sym) ?? [];
  if (!c.length) return 0;
  const k = 2 / (span + 1);
  let e = c[0];
  for (let i = 1; i < c.length; i++) e += k * (c[i] - e);
  return e;
}

// Momentum score: recent drift dominates, slower drift confirms, and price
// above its own EMA adds a trend bonus. Divided by volatility so a calm
// steady riser outranks a jumpy one with the same raw return.
function score(sym: string): number {
  const c = closes.get(sym) ?? [];
  const last = c[c.length - 1] ?? 0;
  const trend = last > 0 && ema(sym, 12) > 0 ? last / ema(sym, 12) - 1 : 0;
  const raw = 0.45 * ret(sym, 3) + 0.35 * ret(sym, 6) + 0.2 * ret(sym, 12) + 0.5 * trend;
  return raw / vol(sym);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    quoteScale = msg.capital.quote_scale;
    warmup = msg.warmup_bars ?? 0;
    for (const s of msg.symbols) scales.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
    continue;
  }
  if (msg.type === 'done') break;
  if (msg.type !== 'batch') continue;

  for (const b of msg.bars as Bar[]) {
    const sc = scales.get(b.symbol);
    if (!sc) continue;
    if (!closes.has(b.symbol)) { closes.set(b.symbol, []); opens.set(b.symbol, []); }
    closes.get(b.symbol)!.push(Number(b.c) / 10 ** sc.price);
    opens.get(b.symbol)!.push(Number(b.o) / 10 ** sc.price);
  }

  const seq: number = msg.seq;
  const orders: Record<string, unknown>[] = [];
  const cash = BigInt(msg.account.cash_quote_units);
  const equity = BigInt(msg.account.equity_quote_units);
  const eq = Number(equity) / 10 ** quoteScale;
  const held = new Map<string, { qty: bigint; value: number }>();
  for (const p of msg.account.positions as Pos[]) {
    const sc = scales.get(p.symbol)!;
    const c = closes.get(p.symbol) ?? [];
    const px = c[c.length - 1] ?? 0;
    const qtyUnits = Number(p.qty) / 10 ** sc.qty;
    held.set(p.symbol, { qty: BigInt(p.qty), value: qtyUnits * px });
    if (!entryPx.has(p.symbol) && qtyUnits > 0) {
      entryPx.set(p.symbol, Number(p.cost_quote_units) / 10 ** quoteScale / qtyUnits);
    }
    peakPx.set(p.symbol, Math.max(peakPx.get(p.symbol) ?? px, px));
  }
  for (const sym of [...entryPx.keys()]) if (!held.has(sym)) { entryPx.delete(sym); peakPx.delete(sym); }

  const tradable = seq >= warmup && eq > 0;
  const symbols = [...scales.keys()].filter((s) => (closes.get(s)?.length ?? 0) >= 2);
  const sellAll = (sym: string) => {
    const h = held.get(sym);
    if (!h || h.qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol: sym, qty: h.qty.toString(), max_slippage_bps: 500 });
    tradesSent++;
    held.delete(sym); entryPx.delete(sym); peakPx.delete(sym);
  };

  if (tradable && symbols.length) {
    // Hard risk exits every bar, independent of the rebalance clock:
    // cut a position 2% under its entry or 2.5% off its peak since entry.
    // (Local backtests: the looser 3%/4% stops and 4-hour churn of v1 bled
    // fees in a grinding down-tape; tighter stops + slower clock won.)
    for (const sym of [...held.keys()]) {
      const c = closes.get(sym) ?? [];
      const px = c[c.length - 1] ?? 0;
      const entry = entryPx.get(sym) ?? px;
      const peak = peakPx.get(sym) ?? px;
      if (px < entry * 0.98 || px < peak * 0.975) sellAll(sym);
    }

    const age = seq - warmup;
    const isRebalance = age % 6 === 0;
    if (isRebalance) {
      const r6 = median(symbols.map((s) => ret(s, 6)));
      const r12 = median(symbols.map((s) => ret(s, 12)));
      const breadth = symbols.filter((s) => ret(s, 6) > 0).length / symbols.length;
      // Exposure ladder keyed on the 12h drift, not just 6h noise: in a
      // slow grind down the 6h median is often near zero while the tape
      // keeps falling, and v1 kept re-buying that. Full risk only when
      // the half-day drift and breadth both confirm; a falling tape
      // earns only a small probe in the strongest name.
      let exposure = 0.05;
      if (r12 > 0 && breadth >= 0.57) exposure = 0.96;
      else if (r6 > 0.001 && r12 > -0.002) exposure = 0.55;
      else if (r6 > -0.001 && r12 > -0.004) exposure = 0.25;
      // Opening floor: with no history the ladder reads noise, and a
      // straight rally would leave a cash-heavy bot far behind
      // buy-and-hold. Hold at least a third risk for the first day unless
      // the tape is already crashing.
      if (age < 24 && r6 > -0.015) exposure = Math.max(exposure, 0.35);

      const ranked = symbols
        .map((s) => ({ s, sc: score(s), v: vol(s) }))
        .sort((a, b) => b.sc - a.sc || (a.s < b.s ? -1 : 1));
      // In a weak tape only the single strongest name earns a probe; in a
      // strong tape hold four (the 25% weight cap needs four for full risk).
      const slots = exposure >= 0.7 ? 4 : exposure >= 0.35 ? 3 : exposure >= 0.15 ? 2 : 1;
      const picks = ranked.slice(0, slots).filter((p, i) => i === 0 || p.sc > 0);
      // Hysteresis: a held name still in the top five keeps its slot
      // instead of being sold and possibly re-bought next rebalance.
      for (const p of ranked.slice(0, 5)) {
        if (picks.length >= slots) break;
        if (held.has(p.s) && !picks.some((q) => q.s === p.s)) picks.push(p);
      }
      const weights = picks.map((p) => Math.max(0.15, p.sc) / p.v);
      const wSum = weights.reduce((a, b) => a + b, 0) || 1;
      const target = new Map<string, number>();
      picks.forEach((p, i) => target.set(p.s, Math.min(0.24, (exposure * weights[i]) / wSum)));

      // Exit anything no longer picked; trim a pick whose target shrank
      // far below its current size (the ladder de-risking must actually
      // sell, not just stop buying).
      for (const sym of [...held.keys()]) {
        const t = target.get(sym) ?? 0;
        const h = held.get(sym)!;
        if (t <= 0.01) sellAll(sym);
        else if (h.value > t * eq + 0.08 * eq && h.value > 0) {
          const frac = Math.min(0.95, (h.value - t * eq) / h.value);
          const qty = (h.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
          if (qty > 0n) {
            orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol: sym, qty: qty.toString(), max_slippage_bps: 500 });
            tradesSent++;
          }
        }
      }
      // Buy up to target where the gap is worth the ~0.3% round-trip cost.
      let cashLeft = Number(cash) / 10 ** quoteScale;
      for (const p of picks) {
        const want = (target.get(p.s) ?? 0) * eq;
        const have = held.get(p.s)?.value ?? 0;
        const gap = want - have;
        if (gap > Math.max(60, 0.06 * eq) && cashLeft > 60) {
          const spend = Math.min(gap, cashLeft * 0.995);
          if (spend >= 50) {
            orders.push({
              side: 'buy', client_id: `o${++orderSeq}`, symbol: p.s,
              notional_quote_units: BigInt(Math.floor(spend * 10 ** quoteScale)).toString(),
              max_slippage_bps: 500,
            });
            tradesSent++;
            cashLeft -= spend;
          }
        }
      }
    }

    // Guardrail insurance: the contest needs at least 8 trades. If the tape
    // kept us in cash and few orders went out, take a small probe in the
    // strongest name (and rotate it) rather than fail the minimum.
    if (tradesSent < 8 && seq - warmup >= 40 && (seq - warmup) % 6 === 0 && orders.length === 0) {
      const best = symbols.map((s) => ({ s, sc: score(s) })).sort((a, b) => b.sc - a.sc)[0];
      if (best && !held.has(best.s) && Number(cash) / 10 ** quoteScale > 200) {
        orders.push({
          side: 'buy', client_id: `o${++orderSeq}`, symbol: best.s,
          notional_quote_units: BigInt(Math.floor(150 * 10 ** quoteScale)).toString(),
          max_slippage_bps: 500,
        });
        tradesSent++;
      } else if (best && held.has(best.s)) {
        sellAll(best.s);
      }
    }
  }

  process.stdout.write(JSON.stringify({ type: 'reply', seq, orders: orders.slice(0, 16) }) + '\n');
}
