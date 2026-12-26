// Hourly Solana rotation bot.
//
// The scored window is short (72 hourly bars) and may start with no warm-up,
// so the bot cannot wait for a long indicator history. It opens a diversified
// book on the first tradable bar, then rotates toward the assets whose recent
// momentum is strongest after adjusting for their own volatility. Cash is a
// position too: when breadth turns poor the target exposure falls, which is
// how the bot can finish ahead of an always invested equal weight book in a
// falling window, while concentration in the leaders is how it can finish
// ahead in a rising one.
//
// Determinism: no clock, no environment, no randomness. Every decision is a
// pure function of the bars and account state received so far.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

interface Track {
  closes: number[];
  peakSinceEntry: number;
  entryPrice: number;
  lastTradeSeq: number;
}

const tracks = new Map<string, Track>();
let peakEquity = 0;
let started = false;
let pendingBuys = false;
let lastRebalanceSeq = -100;
let tradeCount = 0;

// Riwayat dibatasi jauh di atas kebutuhan indikator terpanjang (24 bar)
// supaya sesi yang lebih panjang dari jendela skor tidak menumbuhkan memori
// atau biaya hitung tanpa batas. Pemangkasan hanya membuang bar tertua.
const MAX_CLOSES = 240;

function isUsablePrice(p: number): boolean {
  return Number.isFinite(p) && p > 0;
}

// Cap bobot dari venue bisa saja lebih kecil dari margin keamanan di bawah
// ini. Tanpa lantai nol, bobot target menjadi negatif dan berubah menjadi
// order beli bernilai negatif. Fungsi ini memastikan cap selalu masuk akal.
function safeWeightCap(desired: number, venueCapBps: number, margin: number): number {
  if (!Number.isFinite(venueCapBps) || venueCapBps <= 0) return 0;
  return Math.max(0, Math.min(desired, venueCapBps / 10000 - margin));
}

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], peakSinceEntry: 0, entryPrice: 0, lastTradeSeq: -100 };
    tracks.set(symbol, t);
  }
  return t;
}

function priceOf(state: BarsState, symbol: string): number {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return 0;
  const p = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
  return isUsablePrice(p) ? p : 0;
}

function ret(closes: number[], bars: number): number {
  if (closes.length < 2) return 0;
  const now = closes[closes.length - 1]!;
  const then = closes[Math.max(0, closes.length - 1 - bars)]!;
  return then > 0 ? now / then - 1 : 0;
}

function volatility(closes: number[], bars: number): number {
  const n = Math.min(bars, closes.length - 1);
  if (n < 2) return 0.01;
  const rs: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rs.push(Math.log(b / a));
  }
  if (rs.length < 2) return 0.01;
  const mean = rs.reduce((s, x) => s + x, 0) / rs.length;
  const varSum = rs.reduce((s, x) => s + (x - mean) ** 2, 0) / rs.length;
  return Math.max(0.002, Math.sqrt(varSum));
}

function ema(closes: number[], span: number): number {
  if (closes.length === 0) return 0;
  const k = 2 / (span + 1);
  let e = closes[0]!;
  for (let i = 1; i < closes.length; i++) e += k * (closes[i]! - e);
  return e;
}

// Momentum score: several horizons so one noisy hour cannot dominate, scaled
// by hourly volatility so a calm steady riser outranks a wild coin flip, with
// a trend term from the fast and slow EMA gap.
function score(closes: number[]): number {
  if (closes.length < 3) return 0;
  const vol = volatility(closes, 24);
  // Slow momentum won the local replay grid: a 24 hour return scaled by
  // hourly volatility, with a small 12 hour term so a fresh turn is not
  // invisible for a full day. Fast horizons mostly bought noise and fees.
  return (0.75 * ret(closes, 24) + 0.25 * ret(closes, 12)) / vol;
}

interface Target {
  symbol: string;
  weight: number;
  score: number;
  vol: number;
}

function computeTargets(state: BarsState, symbols: string[]): { targets: Target[]; exposure: number } {
  const scored = symbols.map((symbol) => {
    const closes = track(symbol).closes;
    return { symbol, score: score(closes), vol: volatility(closes, 24), r12: ret(closes, 12) };
  });
  // Only clearly positive momentum is held. Each qualifying leader gets a
  // near cap weight, so exposure rises naturally with breadth: four leaders
  // means almost fully invested, one leader means mostly cash, none means
  // all cash until the next rotation check. That asymmetry is the edge
  // against an always invested equal weight book in both directions.
  const ranked = [...scored].filter((s) => s.score > 0.35 && Number.isFinite(s.score)).sort((a, b) => b.score - a.score).slice(0, 4);
  if (ranked.length === 0) return { targets: [], exposure: 0 };
  const cap = safeWeightCap(0.235, state.hello.caps.max_weight_bps, 0.015);
  if (cap <= 0) return { targets: [], exposure: 0 };
  let scale = 1;
  const equity = Number(state.equity);
  if (peakEquity > 0 && Number.isFinite(equity) && equity > 0) {
    const dd = Math.min(1, Math.max(0, 1 - equity / peakEquity));
    if (dd > 0.16) scale = 0.25;
    else if (dd > 0.10) scale = 0.55;
  } else if (!Number.isFinite(equity) || equity <= 0) {
    // Tanpa ekuitas yang bisa dipercaya, jangan membuka eksposur baru.
    return { targets: [], exposure: 0 };
  }
  const targets = ranked.map((s) => {
    // Weaker qualifiers get a smaller slice, strong leaders the full cap.
    const strength = Math.max(0.6, Math.min(1, s.score / 2.5));
    return { symbol: s.symbol, weight: cap * strength * scale, score: s.score, vol: s.vol };
  });
  return { targets, exposure: targets.reduce((a, x) => a + x.weight, 0) };
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const p = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (isUsablePrice(p)) {
        const closes = track(bar.symbol).closes;
        closes.push(p);
        if (closes.length > MAX_CLOSES) closes.splice(0, closes.length - MAX_CLOSES);
      }
    }
    const equity = Number(state.equity);
    if (Number.isFinite(equity) && equity > peakEquity) peakEquity = equity;
    if (state.warmingUp || symbols.length === 0) return [];

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const feeBps = state.hello.fees.fee_bps + state.hello.fees.slippage_bps;
    const slippageCap = 400;
    const maxOrdersPerBar = Math.max(0, state.hello.caps.max_orders_per_bar);

    const heldValue = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      return pos ? Number(state.value(symbol, pos.qty)) : 0;
    };

    const sellQtyFor = (symbol: string, fraction: number): bigint => {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) return 0n;
      if (fraction >= 0.999) return pos.qty;
      return (pos.qty * BigInt(Math.round(fraction * 10000))) / 10000n;
    };

    // First tradable bar: diversified opening book, slightly under fully
    // invested so rotation buys are not blocked waiting for sell proceeds.
    if (!started) {
      started = true;
      const each = safeWeightCap(0.138, state.hello.caps.max_weight_bps, 0.01);
      const maxOrders = Math.max(0, state.hello.caps.max_orders_per_bar);
      let budget = state.cash > 0n ? state.cash : 0n;
      if (each > 0 && Number.isFinite(equity) && equity > 0) {
        for (const symbol of symbols) {
          if (orders.length >= maxOrders) break;
          let amount = BigInt(Math.floor(equity * each));
          if (amount > budget) amount = budget;
          if (amount < minNotional) continue;
          const impact = state.impactBps(symbol, amount);
          // Impact di atas 3 persen berarti likuiditas terlalu tipis untuk
          // ukuran ini. Mengecilkan separuh tidak cukup, jadi lewati asetnya.
          if (impact !== null && impact > 300n) continue;
          if (impact !== null && impact > 120n) amount = amount / 2n;
          if (amount < minNotional) continue;
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: slippageCap });
          budget -= amount;
          const t = track(symbol);
          t.entryPrice = priceOf(state, symbol);
          t.peakSinceEntry = t.entryPrice;
          t.lastTradeSeq = state.seq;
          tradeCount++;
        }
      }
      lastRebalanceSeq = state.seq;
      return orders;
    }

    // Track peaks for trailing stops.
    for (const symbol of symbols) {
      const t = track(symbol);
      const p = priceOf(state, symbol);
      if (state.positions.has(symbol) && p > t.peakSinceEntry) t.peakSinceEntry = p;
      if (!state.positions.has(symbol)) { t.peakSinceEntry = p; t.entryPrice = 0; }
    }

    const history = Math.max(...symbols.map((s) => track(s).closes.length));
    const dueRebalance = state.seq - lastRebalanceSeq >= 12 && history >= 13;

    // Risk exits run every bar, independent of the rotation clock: a sharp
    // fall from the peak, or a deep loss with momentum still negative.
    let soldThisBar = false;
    // Simbol yang sudah dijual habis oleh stop pada bar ini. State posisi
    // belum mencerminkan order yang baru dibuat, jadi tanpa catatan ini
    // fase rebalance di bawah bisa menjual simbol yang sama untuk kedua
    // kalinya, atau bahkan membelinya kembali pada bar yang sama.
    const exitedThisBar = new Set<string>();
    for (const symbol of symbols) {
      if (orders.length >= maxOrdersPerBar) break;
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const t = track(symbol);
      const p = priceOf(state, symbol);
      if (p <= 0) continue;
      const fromPeak = t.peakSinceEntry > 0 ? p / t.peakSinceEntry - 1 : 0;
      const fromEntry = t.entryPrice > 0 ? p / t.entryPrice - 1 : 0;
      const s = score(t.closes);
      const stop = (fromPeak < -0.12 && s < 0) || (fromEntry < -0.10 && s < -0.5);
      if (stop && state.seq - t.lastTradeSeq >= 2) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: slippageCap });
        t.lastTradeSeq = state.seq;
        t.entryPrice = 0;
        exitedThisBar.add(symbol);
        soldThisBar = true;
        tradeCount++;
      }
    }
    if (soldThisBar && !dueRebalance && !pendingBuys) {
      pendingBuys = true;
      return orders;
    }

    if (!dueRebalance && !pendingBuys) return orders;

    const { targets } = computeTargets(state, symbols);
    const targetWeight = new Map(targets.map((t) => [t.symbol, t.weight]));
    const minTrade = equity * (tradeCount < 8 && state.seq >= 36 ? 0.008 : 0.025);

    if (!pendingBuys) {
      // Sell phase: trim or exit anything above target by more than the
      // churn threshold. Buys happen next bar once proceeds land, unless
      // cash already covers them.
      let needCash = 0;
      for (const t of targets) needCash += Math.max(0, t.weight * equity - heldValue(t.symbol));
      for (const symbol of symbols) {
        if (orders.length >= maxOrdersPerBar) break;
        if (exitedThisBar.has(symbol)) continue;
        const value = heldValue(symbol);
        if (value <= 0) continue;
        const target = (targetWeight.get(symbol) ?? 0) * equity;
        const excess = value - target;
        // Hysteresis: a small overweight in a still positive name is kept,
        // because round trip fees eat more than the drift costs.
        const keepBand = target > 0 ? equity * 0.04 : minTrade;
        if (excess > Math.max(minTrade, keepBand)) {
          const fraction = Math.min(1, excess / value);
          const qty = sellQtyFor(symbol, fraction);
          if (qty > 0n && Number(state.value(symbol, qty)) >= Number(minNotional)) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: slippageCap });
            track(symbol).lastTradeSeq = state.seq;
            soldThisBar = true;
            tradeCount++;
          }
        }
      }
      lastRebalanceSeq = state.seq;
      if (soldThisBar && Number(state.cash) < needCash * 0.9) {
        pendingBuys = true;
        return orders;
      }
    }

    // Buy phase: fill underweight targets from available cash, strongest
    // score first, skipping trades whose impact cost swamps the fee budget.
    pendingBuys = false;
    let cash = state.cash > 0n ? state.cash : 0n;
    const sorted = [...targets].sort((a, b) => b.score - a.score);
    for (const t of sorted) {
      if (orders.length >= maxOrdersPerBar) break;
      if (exitedThisBar.has(t.symbol)) continue;
      const target = t.weight * equity;
      const held = heldValue(t.symbol);
      const gap = target - held;
      if (!Number.isFinite(gap) || gap < minTrade) continue;
      let amount = BigInt(Math.floor(gap));
      const room = state.weightRoom(t.symbol);
      if (room <= 0n) continue;
      if (amount > room) amount = room;
      if (amount > cash) amount = cash;
      if (amount < minNotional) continue;
      const impact = state.impactBps(t.symbol, amount);
      if (impact !== null && impact > 300n) continue;
      if (impact !== null && impact > BigInt(feeBps * 6)) {
        amount = amount / 2n;
        if (amount < minNotional) continue;
      }
      orders.push({ side: 'buy', symbol: t.symbol, notional_quote_units: amount, max_slippage_bps: slippageCap });
      cash -= amount;
      const tr = track(t.symbol);
      const p = priceOf(state, t.symbol);
      if (!state.positions.has(t.symbol) || tr.entryPrice <= 0 || held <= 0) {
        tr.entryPrice = p;
        tr.peakSinceEntry = tr.entryPrice;
      } else if (p > 0) {
        // Menambah posisi menggeser harga masuk rata rata. Tanpa ini stop
        // dari harga masuk memakai harga lama yang lebih murah dan
        // meremehkan kerugian posisi gabungan.
        const oldQty = held / p;
        const addQty = Number(amount) / p;
        if (oldQty + addQty > 0) {
          tr.entryPrice = (oldQty * tr.entryPrice + Number(amount)) / (oldQty + addQty);
        }
        if (p > tr.peakSinceEntry) tr.peakSinceEntry = p;
      }
      tr.lastTradeSeq = state.seq;
      tradeCount++;
    }
    if (dueRebalance) lastRebalanceSeq = state.seq;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
