// Pump.fun 6h paper sprint bot — agent-fun/replay/v2, NDJSON on stdin/stdout.
// Deterministic, standard library only (no imports at all), no clock, no randomness.
//
// Honest premise: there is no known edge here. Curve fees (~125 bps/side) plus
// ~0.000105 SOL tx fees mean a round trip must move roughly 3%+ just to break
// even, so the bot trades small (0.02-0.05 SOL), rarely, and only into coins
// already showing broad-based buy flow with rising price and real liquidity.
// Exits are mechanical: take-profit, trailing stop, hard stop, and time stops,
// which also guarantees round trips complete. Exposure is capped far below the
// 10 SOL capital, so the 50% drawdown guardrail is not realistically at risk;
// the binding guardrail is >=20 distinct coins round-tripped at >=0.01 SOL,
// so entry filters loosen on a schedule if distinct-coin count lags elapsed
// slots, and never-traded coins are preferred until that bar is cleared.

interface Curve {
  mint: string;
  createdSlot: number; // -1 if first seen via a trade
  firstSlot: number;
  lastTradeSlot: number;
  price: number; // lamports per token unit, scaled by 1e6 for float comfort
  realSol: number; // real quote reserve, SOL
  trades: number;
  complete: boolean;
  // Rolling observations, pruned to the last ~700 slots: [slot, price]
  hist: Array<[number, number]>;
  // Rolling flow, pruned to the last ~400 slots: [slot, signed SOL, user]
  flow: Array<[number, number, string]>;
  entries: number;
  cooldownUntil: number;
  peakSinceEntry: number;
  entrySlot: number; // slot the current position was first observed, -1 if flat
}

interface Order {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const LAMPORTS = 1_000_000_000;
const MIN_BUY = 16_000_000; // 0.016 SOL: above the 0.01 round-trip floor with margin
const MAX_BUY = 50_000_000; // 0.05 SOL hard cap per order
const ENTRY_GAP_SLOTS = 90; // at most one entry per ~36 seconds of chain time
// Pump.fun positions are highly correlated (one risk factor, not five), so
// cap concurrency and make the exposure cap actually bind: 4 open max and
// 0.18 SOL total cost, below 4 max-size orders (0.20 SOL).
const MAX_OPEN = 4;
const MAX_EXPOSURE = 180_000_000; // 0.18 SOL total position cost cap

let capital = 10 * LAMPORTS;
let maxOpen = MAX_OPEN;
let maxOrderBps = 100;
let maxPerBatch = 16;
let txFee = 105_000;
let firstSlot = -1;
let lastEntrySlot = -10_000;
let orderSeq = 0;
let cash = capital;

const curves = new Map<string, Curve>();
const positions = new Map<string, { tokens: bigint; cost: number }>();
const pending = new Map<string, { mint: string; side: string; slot: number }>();
const boughtDistinct = new Set<string>(); // filled buys >= 0.01 SOL
const roundTripped = new Set<string>(); // boughtDistinct coins later sold (filled)

function curveOf(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: -1, firstSlot: slot, lastTradeSlot: slot, price: 0,
      realSol: 0, trades: 0, complete: false, hist: [], flow: [],
      entries: 0, cooldownUntil: 0, peakSinceEntry: 0, entrySlot: -1,
    };
    curves.set(mint, c);
  }
  return c;
}

function setReserves(c: Curve, slot: number, vQuote: string, vToken: string, realQuote: string): void {
  const vq = Number(vQuote);
  const vt = Number(vToken);
  if (vq > 0 && vt > 0) {
    c.price = (vq / vt) * 1e6;
    const h = c.hist;
    if (h.length === 0 || h[h.length - 1][0] < slot) h.push([slot, c.price]);
    else h[h.length - 1][1] = c.price;
    while (h.length > 2 && h[0][0] < slot - 750) h.shift();
  }
  c.realSol = Number(realQuote) / LAMPORTS;
}

// Price at or before `slot - ago`, or 0 if history does not reach that far.
function priceAgo(c: Curve, slot: number, ago: number): number {
  const target = slot - ago;
  let p = 0;
  for (const [s, v] of c.hist) {
    if (s > target) break;
    p = v;
  }
  return p;
}

function flowStats(c: Curve, slot: number, window: number): { buy: number; sell: number; buyers: number; topShare: number } {
  let buy = 0;
  let sell = 0;
  const perUser = new Map<string, number>();
  for (const [s, amt, user] of c.flow) {
    if (s < slot - window) continue;
    if (amt > 0) {
      buy += amt;
      perUser.set(user, (perUser.get(user) ?? 0) + amt);
    } else sell -= amt;
  }
  let top = 0;
  for (const v of perUser.values()) if (v > top) top = v;
  return { buy, sell, buyers: perUser.size, topShare: buy > 0 ? top / buy : 1 };
}

function onEvent(e: any, slot: number): void {
  if (!e || typeof e.mint !== "string") return;
  const c = curveOf(e.mint, slot);
  if (e.event === "CreateEvent") {
    c.createdSlot = slot;
    setReserves(c, slot, e.virtual_quote_reserves, e.virtual_token_reserves, "0");
  } else if (e.event === "TradeEvent") {
    c.trades++;
    c.lastTradeSlot = slot;
    setReserves(c, slot, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
    const sol = Number(e.quote_amount ?? e.sol_amount ?? "0") / LAMPORTS;
    c.flow.push([slot, e.is_buy ? sol : -sol, String(e.user ?? "")]);
    while (c.flow.length > 0 && c.flow[0][0] < slot - 450) c.flow.shift();
  } else if (e.event === "CompleteEvent") {
    c.complete = true;
  }
}

function onFill(f: any): void {
  const p = pending.get(f.client_id);
  if (p) pending.delete(f.client_id);
  const c = curves.get(f.mint);
  if (f.status === "filled") {
    if (f.side === "buy" && Number(f.quote_lamports) >= 10_000_000) boughtDistinct.add(f.mint);
    if (f.side === "sell" && boughtDistinct.has(f.mint)) roundTripped.add(f.mint);
  } else if (c) {
    // Rejected/failed: back off this mint rather than retrying into the same wall.
    c.cooldownUntil = Math.max(c.cooldownUntil, (f.slot ?? 0) + 350);
  }
}

function pendingFor(mint: string, side: string): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === "buy") mints.add(p.mint);
  return mints.size;
}

function exposure(): number {
  let total = 0;
  for (const pos of positions.values()) total += pos.cost;
  for (const p of pending.values()) if (p.side === "buy") total += MAX_BUY;
  return total;
}

// Estimated mark-to-market PnL in lamports vs starting capital.
function estPnl(): number {
  let value = cash;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (c && c.price > 0) value += (Number(pos.tokens) * c.price) / 1e6;
    else value += pos.cost;
  }
  return value - capital;
}

function exitOrders(slot: number, orders: Order[]): void {
  for (const [mint, pos] of positions) {
    if (orders.length >= maxPerBatch) return;
    if (pendingFor(mint, "sell")) continue;
    const c = curves.get(mint);
    if (!c) continue;
    if (c.entrySlot < 0) c.entrySlot = slot;
    if (c.price > c.peakSinceEntry) c.peakSinceEntry = c.price;
    const age = slot - c.entrySlot;
    // Net-of-sell-fee value estimate vs cost (curve fee ~1.25% + tx fee).
    const gross = c.price > 0 ? (Number(pos.tokens) * c.price) / 1e6 : pos.cost;
    const net = gross * 0.9875 - txFee;
    const pnl = pos.cost > 0 ? net / pos.cost - 1 : 0;
    const peakPnl = pos.cost > 0 && c.peakSinceEntry > 0
      ? ((Number(pos.tokens) * c.peakSinceEntry) / 1e6) * 0.9875 / pos.cost - 1 : 0;
    const quiet = slot - c.lastTradeSlot;
    let sell = false;
    if (c.complete) sell = true;
    else if (pnl >= 0.22) sell = true; // take profit
    else if (peakPnl >= 0.12 && pnl <= peakPnl - 0.07) sell = true; // trailing stop
    else if (pnl <= -0.13) sell = true; // hard stop
    else if (age >= 750 && pnl < 0.04) sell = true; // time stop ~5 min, not working
    else if (age >= 2400) sell = true; // hard time stop ~16 min
    else if (quiet >= 700 && age >= 500) sell = true; // dead coin, free the slot
    if (!sell) continue;
    orderSeq++;
    const id = "s" + orderSeq;
    orders.push({ side: "sell", client_id: id, mint, token_amount: pos.tokens.toString(), max_slippage_bps: 1200 });
    pending.set(id, { mint, side: "sell", slot });
    c.cooldownUntil = Math.max(c.cooldownUntil, slot + 2500);
    c.entrySlot = -1;
    c.peakSinceEntry = 0;
  }
}

function entryOrder(slot: number, orders: Order[]): void {
  if (orders.length >= maxPerBatch) return;
  if (slot - lastEntrySlot < ENTRY_GAP_SLOTS) return;
  if (committedCount() >= Math.min(maxOpen, MAX_OPEN)) return;
  if (exposure() + MIN_BUY > MAX_EXPOSURE) return;
  const pnl = estPnl();
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  // Guardrail pacing: distinct round trips should roughly track elapsed time.
  // Final window is 6h (~54k slots); dev is longer, so loosening by absolute
  // elapsed slots is safe in both. urgency 0 = strict, 3 = take best liquid.
  const distinct = roundTripped.size;
  let urgency = 0;
  if (elapsed > 9000 && distinct < 6) urgency = 1;
  if (elapsed > 20000 && distinct < 12) urgency = 2;
  if (elapsed > 34000 && distinct < 20) urgency = 3;
  if (pnl < -150_000_000 && urgency === 0) return; // bleeding: stop unless guardrail needs trades

  const minReal = [2.2, 1.8, 1.4, 1.1][urgency];
  const minBuyFlow = [0.9, 0.65, 0.45, 0.3][urgency];
  const minBuyShare = [0.62, 0.58, 0.54, 0.5][urgency];
  const minMom = [0.05, 0.03, 0.01, -0.02][urgency];
  const minBuyers = [6, 5, 4, 3][urgency];

  let best: Curve | null = null;
  let bestScore = -Infinity;
  for (const c of curves.values()) {
    if (c.complete || c.price <= 0) continue;
    if (positions.has(c.mint) || pendingFor(c.mint, "buy")) continue;
    if (slot < c.cooldownUntil) continue;
    if (slot - c.lastTradeSlot > 120) continue; // must be actively trading now
    if (c.realSol < minReal || c.realSol > 62) continue;
    if (c.trades < 10) continue;
    const age = c.createdSlot >= 0 ? slot - c.createdSlot : slot - c.firstSlot;
    if (age < 60 || age > 30000) continue;
    // Prefer fresh coins until the 20-coin bar is cleared; cap repeats always.
    if (c.entries >= 2) continue;
    if (distinct < 22 && c.entries >= 1 && urgency < 3) continue;
    const f = flowStats(c, slot, 300);
    if (f.buy < minBuyFlow || f.buyers < minBuyers) continue;
    if (f.buy / (f.buy + f.sell + 1e-9) < minBuyShare) continue;
    if (f.topShare > 0.5) continue; // one wallet dominating flow
    const pMid = priceAgo(c, slot, 220);
    if (pMid <= 0) continue;
    const mom = c.price / pMid - 1;
    // Rising, but capped at +50%: beyond that the move is late/parabolic and
    // the ~3% round-trip cost hurdle is dwarfed by reversal risk.
    if (mom < minMom || mom > 0.5) continue;
    const pShort = priceAgo(c, slot, 35);
    if (pShort > 0 && c.price / pShort - 1 < -0.06) continue; // currently dumping
    const score =
      Math.min(mom, 0.5) * 2.2 +
      Math.min(f.buy, 4) * 0.22 +
      (f.buy / (f.buy + f.sell + 1e-9) - 0.5) * 1.4 +
      Math.min(f.buyers, 20) * 0.03 +
      Math.min(c.realSol, 30) * 0.012 -
      f.topShare * 0.5 +
      (c.entries === 0 ? 0.25 : 0);
    if (score > bestScore || (score === bestScore && best !== null && c.mint < best.mint)) {
      bestScore = score;
      best = c;
    }
  }
  if (!best) return;
  // Size: score-scaled 0.025-0.05 SOL, capped at 0.85% of real reserve so the
  // 100 bps order cap is respected with headroom for reserve movement.
  let size = 25_000_000 + Math.min(25_000_000, Math.max(0, bestScore) * 12_000_000);
  if (pnl < -60_000_000) size *= 0.6;
  const capByReserve = Math.floor(best.realSol * LAMPORTS * (maxOrderBps / 10000) * 0.85);
  size = Math.floor(Math.min(size, MAX_BUY, capByReserve));
  if (size < MIN_BUY) return;
  if (size + txFee > cash) return;
  orderSeq++;
  const id = "b" + orderSeq;
  orders.push({ side: "buy", client_id: id, mint: best.mint, quote_lamports: String(size), max_slippage_bps: 700 });
  pending.set(id, { mint: best.mint, side: "buy", slot });
  best.entries++;
  best.entrySlot = slot;
  best.peakSinceEntry = best.price;
  lastEntrySlot = slot;
}

function onBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  for (const f of batch.fills ?? []) onFill(f);
  cash = Number(batch.account?.cash_lamports ?? cash);
  positions.clear();
  for (const p of batch.account?.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, cost: Number(p.cost_lamports) });
  }
  for (const m of batch.marks ?? []) {
    const c = curveOf(m.mint, slot);
    setReserves(c, m.slot ?? slot, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
  }
  for (const e of batch.events ?? []) onEvent(e, slot);
  // Prune stale flat curves occasionally to bound memory on long windows.
  if (curves.size > 4000) {
    for (const [mint, c] of curves) {
      if (!positions.has(mint) && slot - c.lastTradeSlot > 6000) curves.delete(mint);
    }
  }
  const orders: Order[] = [];
  exitOrders(slot, orders);
  entryOrder(slot, orders);
  return orders.slice(0, maxPerBatch);
}

function onHello(hello: any): void {
  capital = Number(hello.capital?.lamports ?? capital);
  cash = capital;
  maxOpen = hello.caps?.max_open_positions ?? maxOpen;
  maxOrderBps = hello.caps?.max_order_bps_of_real_reserve ?? maxOrderBps;
  maxPerBatch = hello.caps?.max_orders_per_batch ?? maxPerBatch;
  txFee = Number(hello.fees?.base_fee_lamports ?? 5000) + Number(hello.fees?.priority_fee_lamports ?? 100000);
}

// NDJSON line loop: one reply per batch echoing seq; hello/done get no reply.
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf("\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") onHello(msg);
    else if (msg.type === "batch") {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
